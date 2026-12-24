import { createServer } from 'node:http';
import { isIPv4 } from 'node:net';
import { performance } from 'node:perf_hooks';
import { WebSocketServer, WebSocket } from 'ws';

function number(value,fallback,min,max,label) {
  if(value===undefined) return fallback;
  if(!/^\d+$/.test(String(value)) || Number(value)<min || Number(value)>max) throw Error(label+' must be '+min+'–'+max+'.');
  return Number(value);
}
const privateIp=value=>isIPv4(value)&&/^(10\.|192\.168\.|172\.(?:1[6-9]|2[0-9]|3[01])\.)/.test(value);
export function configure(args) {
  const bind=args.bind??'127.0.0.1';
  if(bind!=='127.0.0.1'&&!privateIp(bind)) throw Error('Bind must be 127.0.0.1 or an explicit private IPv4 address (never wildcard).');
  const peers=new Set(args.peer??[]);
  if(bind!=='127.0.0.1'&&(!peers.size||[...peers].some(ip=>!privateIp(ip))))
    throw Error('Non-loopback bind requires explicit private IPv4 --peer allowlist entries.');
  if(bind==='127.0.0.1'&&peers.size) throw Error('--peer is for private LAN binding only.');
  if(bind==='127.0.0.1') peers.add('127.0.0.1');
  const origins=new Set(args.origin??[]);
  for(const origin of origins) {
    let url;try{url=new URL(origin);}catch{throw Error('Invalid origin.');}
    if(!['http:','https:'].includes(url.protocol)||url.origin!==origin) throw Error('Each origin must exactly equal an HTTP(S) origin (no path, wildcard or trailing slash).');
  }
  if(!origins.size) throw Error('Specify at least one exact --origin. Nothing is allowed by default.');
  if(origins.size>16||peers.size>16) throw Error('At most 16 origins and 16 peers.');
  const hostAliases=new Set(args['host-alias']??[]);
  if(hostAliases.size>16 || [...hostAliases].some(name=>!(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.local$/.test(name))))
    throw Error('Each host alias must be an explicit lower-case, single-label .local hostname (at most 16).');
  const mode=args.mode??'raw';
  if(!['raw','tinkerglass'].includes(mode)) throw Error('Mode must be raw or tinkerglass.');
  const m=/^(\d+)x(\d+)$/.exec(args.size??'1280x720');
  if(!m) throw Error('Size must be WIDTHxHEIGHT.');
  const width=number(m[1],0,16,1920,'Width'),height=number(m[2],0,16,1080,'Height');
  if(width%2||height%2) throw Error('Even dimensions are required for YUV420.');
  return {bind,peers,origins,hostAliases,mode,width,height,port:number(args.port,47803,0,65535,'Port'),
    fps:number(args.fps,30,1,60,'FPS'),clients:number(args.clients,1,1,4,'Clients'),
    duration:number(args.duration,120,1,300,'Session seconds'),
    clipSeconds:number(args['clip-seconds'],4,1,8,'Clip seconds'),
    bitrate:number(args.bitrate,6000,100,20000,'Bitrate (kb/s)'),input:args.input};
}

const PACKET_LIMIT=2*1024*1024+64;
function packet(tag,body=Buffer.alloc(0)) {
  const p=Buffer.allocUnsafe(8+body.length);
  p.writeUInt32BE(body.length+4);p.write(tag,4,'ascii');body.copy(p,8);
  return p;
}
function ints(...values) {
  const b=Buffer.allocUnsafe(values.length*4);
  values.forEach((v,i)=>b.writeUInt32BE(v>>>0,i*4));return b;
}
const stamp=()=>process.hrtime.bigint()/1000n;
const timeBody=()=>{const p=Buffer.alloc(8);p.writeBigUInt64BE(stamp());return p;};

export async function openSimulator(options,frames,{log=console.log}={}) {
  if(!Array.isArray(frames)||!frames.length||frames.length>600||!frames[0].key||
    frames.some(f=>!Buffer.isBuffer(f.bytes)||!f.bytes.length||f.bytes.length>2*1024*1024)) throw Error('Invalid source frames.');
  const protocol=options.mode==='raw'?'h264-annexb.v1':'tg-screencast.v5';
  const path=options.mode==='raw'?'/video':'/v1/cast';
  const http=createServer({maxHeaderSize:4096,headersTimeout:3000,requestTimeout:3000},(_req,res)=>{res.writeHead(404,{'Connection':'close'});res.end();});
  const wss=new WebSocketServer({noServer:true,clientTracking:true,maxPayload:28,perMessageDeflate:false,
    handleProtocols:choices=>choices.has(protocol)?protocol:false});
  const sockets=new Map();
  const stats={accepted:0,frames:0,bytes:0,quits:0,slowClients:0};
  let host='';
  const allowedHosts=new Set();
  http.maxConnections=options.clients+8;
  http.on('connection',s=>{
    const timeout=setTimeout(()=>s.destroy(),3000);
    sockets.set(s,timeout);
    s.on('close',()=>{clearTimeout(sockets.get(s));sockets.delete(s);});
  });
  http.on('upgrade',(req,socket,head)=>{
    const reject=status=>socket.end('HTTP/1.1 '+status+'\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    if(req.method!=='GET'||req.url!==path||!allowedHosts.has(req.headers.host)||!options.peers.has(req.socket.remoteAddress)||
       !options.origins.has(req.headers.origin)||req.headers['sec-websocket-protocol']!==protocol) {
      reject('403 Forbidden'); return;
    }
    if(wss.clients.size>=options.clients){reject('503 Service Unavailable');return;}
    clearTimeout(sockets.get(socket));
    wss.handleUpgrade(req,socket,head,ws=>wss.emit('connection',ws));
  });
  wss.on('connection',ws=>{
    stats.accepted++;
    let interval,closeTimer,started=0,seq=0,totalBytes=0,periodFrames=0,periodBytes=0,keys=0,min=Infinity,max=0,lastStat=0,stopping=false;
    const opened=performance.now();
    const hardDeadline=setTimeout(()=>{if(!stopping) finish('session time limit');},options.duration*1000);
    const heloDeadline=setTimeout(()=>{if(!started) ws.terminate();},3000);
    function stopTimers(){clearInterval(interval);clearTimeout(heloDeadline);clearTimeout(hardDeadline);}
    function send(data){
      if(stopping||ws.readyState!==WebSocket.OPEN) return false;
      if(data.length>PACKET_LIMIT || ws.bufferedAmount+data.length>PACKET_LIMIT){
        stats.slowClients++;ws.terminate();return false;
      }
      ws.send(data,{binary:true,compress:false},e=>{if(e)ws.terminate();});return true;
    }
    function closeSession(code,reason){
      if(stopping)return;
      stopping=true;stopTimers();ws.close(code,reason);
      closeTimer=setTimeout(()=>ws.terminate(),1000);
    }
    function finish(reason){
      if(stopping)return;
      if(options.mode==='tinkerglass'&&started)send(packet('DONE',Buffer.from(reason)));
      closeSession(1000);
    }
    function begin(nonce){
      if(started)return;
      started=performance.now()||Number.EPSILON;lastStat=started;clearTimeout(heloDeadline);
      if(options.mode==='tinkerglass'&&!send(packet('INFO',ints(5,nonce,options.width,options.height,options.fps,1))))return;
      interval=setInterval(()=>{
        const frame=frames[seq%frames.length];
        let payload=frame.bytes;
        if(options.mode==='tinkerglass'){
          const body=Buffer.allocUnsafe(12+frame.bytes.length);
          body.writeBigUInt64BE(stamp());body.writeUInt32BE(seq>>>0,8);frame.bytes.copy(body,12);
          payload=packet('FRAM',body);
        }
        if(!send(payload))return;
        seq++;stats.frames++;totalBytes+=frame.bytes.length;stats.bytes+=frame.bytes.length;
        periodFrames++;periodBytes+=frame.bytes.length;keys+=Number(frame.key);min=Math.min(min,frame.bytes.length);max=Math.max(max,frame.bytes.length);
        const now=performance.now();
        if(options.mode==='tinkerglass' && now-lastStat>=1000){
          send(packet('STAT',Buffer.concat([timeBody(),ints(Math.round(now-lastStat),periodFrames,periodFrames,0,0,periodBytes,min,max,keys,0,0)])));
          periodFrames=periodBytes=keys=max=0;min=Infinity;lastStat=now;
        }
      },1000/options.fps);
    }
    ws.on('error',()=>{stopTimers();clearTimeout(closeTimer);closeTimer=setTimeout(()=>ws.terminate(),1000);});
    ws.on('close',()=>{stopTimers();clearTimeout(closeTimer);log(JSON.stringify({event:'session-ended',frames:seq,payloadBytes:totalBytes,elapsedMs:Math.round(performance.now()-opened)}));});
    ws.on('message',(data,binary)=>{
      if(options.mode==='raw'){closeSession(1008,'raw transport is receive-only');return;}
      if(!binary){closeSession(1003,'binary only');return;}
      if(data.length<8 || data.readUInt32BE(0)!==data.length-4){closeSession(1008,'bad record');return;}
      const tag=data.toString('ascii',4,8);
      if(!started&&tag==='HELO'&&data.length===28&&data.readUInt32BE(8)===5&&
         [0,1].includes(data.readUInt32BE(16))&&data.readUInt32BE(20)===0&&data.readUInt32BE(24)===0){
        begin(data.readUInt32BE(12));
      }else if(started&&tag==='PING'&&data.length===16){
        send(packet('PONG',Buffer.concat([data.subarray(8),timeBody()])));
      }else if(started&&tag==='QUIT'&&data.length===8){stats.quits++;finish('client quit');}
      else {closeSession(1008,'unsupported command');}
    });
    if(options.mode==='raw')begin(0);
  });
  await new Promise((ok,fail)=>{http.once('error',fail);http.listen(options.port,options.bind,ok);});
  host=options.bind+':'+http.address().port;
  allowedHosts.add(host);
  for(const name of options.hostAliases) allowedHosts.add(name+':'+http.address().port);
  return {url:'ws://'+host+path,protocol,stats,async close(){
    for(const ws of wss.clients)ws.terminate();
    for(const [s,timer] of sockets){clearTimeout(timer);s.destroy();}
    await Promise.all([new Promise(ok=>wss.close(ok)),new Promise(ok=>http.close(ok))]);
  }};
}
