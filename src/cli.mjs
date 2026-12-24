#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { configure, openSimulator } from './server.mjs';
import { loadSource } from './source.mjs';

const help=`
WebSocket Video Simulator
Streams looped, silent H.264 Annex B access units from FFmpeg-generated patterns or a local H.264 clip.

Usage: node src/cli.mjs --origin <exact-origin> [options]

  --origin <URL>       Allowed HTTP(S) page origin, repeatable; required
  --bind <IPv4>        Local bind address (default 127.0.0.1); private IPv4 only
  --host-alias <name.local>  Accept this exact Host alias, repeatable; no DNS advertisement
  --peer <IPv4>        Allowed LAN peer, repeatable; required for a LAN bind
  --port <number>      Listening port (default 47803; 0 chooses a free port)
  --mode raw|tinkerglass  Raw H.264 (default) or experimental Screen Cast v5 records
  --size WIDTHxHEIGHT  Even frame size, up to 1920x1080 (default 1280x720)
  --fps <number>       Frames per second, 1–60 (default 30)
  --bitrate <kb/s>     Synthetic encoder target, 100–20000 (default 6000)
  --clip-seconds <n>   Synthetic clip duration, 1–8 (default 4)
  --input <file.h264>  Local AUD-delimited Annex B file instead of FFmpeg generation
                      Must start with SPS/PPS/IDR. Supply matching --size and --fps.
  --clients <n>       Concurrent clients, 1–4 (default 1)
  --duration <n>      Maximum seconds per client, 1–300 (default 120)
  --help              Show this help
`;
try {
  const values=parseArgs({options:{
    origin:{type:'string',multiple:true},'host-alias':{type:'string',multiple:true},peer:{type:'string',multiple:true},help:{type:'boolean',short:'h'},
    ...Object.fromEntries(['bind','port','mode','size','fps','bitrate','clip-seconds','input','clients','duration'].map(k=>[k,{type:'string'}]))
  }}).values;
  if(values.help){console.log(help.trim());}
  else {
    const options=configure(values), frames=loadSource(options);
    const server=await openSimulator(options,frames);
    const clipBytes=frames.reduce((n,f)=>n+f.bytes.length,0);
    console.log(JSON.stringify({event:'listening',url:server.url,protocol:server.protocol,width:options.width,height:options.height,
      fps:options.fps,clipFrames:frames.length,clipBytes,approxPayloadMbps:Number((clipBytes*8*options.fps/frames.length/1e6).toFixed(3))}));
    let shutdown=false;
    const stop=async()=>{
      if(shutdown)return;shutdown=true;
      await server.close();console.log(JSON.stringify({event:'stopped',...server.stats}));
    };
    process.on('SIGINT',stop);process.on('SIGTERM',stop);
  }
}catch(e){console.error('Error: '+e.message);process.exitCode=1;}
