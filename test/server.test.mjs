import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import WebSocket from 'ws';
import { configure, openSimulator } from '../src/server.mjs';
import { splitAccessUnits } from '../src/source.mjs';

const origin='https://viewer.example';
const nal=(type,...data)=>Buffer.from([0,0,1,type,...data]);
const aud=nal(9,0xf0);
const first=Buffer.concat([aud,nal(7,100,0,31),nal(8,0x80),nal(5,0x89)]);
const delta=Buffer.concat([aud,nal(1,0x88)]);
const clip=Buffer.concat([first,delta]);
const fixtures=splitAccessUnits(clip);
const setup=async(t,mode='tinkerglass')=>{
  const options=configure({origin:[origin],mode,port:'0',fps:'10',clients:'1',duration:'5',size:'320x180'});
  const server=await openSimulator(options,fixtures,{log:()=>{}});
  t.after(()=>server.close());
  return server;
};
function connect(f,originValue=origin,protocol=f.protocol,headers) {
  return new WebSocket(f.url,protocol,{origin:originValue,headers});
}
function rec(tag,...nums) {
  const b=Buffer.alloc(8+nums.length*4);
  b.writeUInt32BE(b.length-4); b.write(tag,4,'ascii');
  nums.forEach((v,i)=>b.writeUInt32BE(v,8+4*i));
  return b;
}
test('configuration is explicit and bounded',()=>{
  assert.throws(()=>configure({}),/origin/i);
  assert.throws(()=>configure({origin:[origin],bind:'0.0.0.0'}),/bind/i);
  assert.throws(()=>configure({origin:[origin],bind:'192.168.1.10'}),/peer/i);
  for(const [key,val] of [['fps','999'],['clients','10'],['size','9999x9999'],['duration','-1'],['origin',['*']],['origin',['https://viewer.example/path']]])
    assert.throws(()=>configure({origin:[origin],[key]:val}));
  assert.equal(configure({origin:[origin]}).bind,'127.0.0.1');
});
test('Annex B fixtures must have AUD units and an initial SPS/PPS/IDR',()=>{
  assert.equal(fixtures.length,2);
  assert.equal(fixtures[0].key,true);assert.equal(fixtures[1].key,false);
  assert.deepEqual(fixtures[0].bytes,first);assert.deepEqual(fixtures[1].bytes,delta);
  assert.throws(()=>splitAccessUnits(Buffer.concat([delta,first])),/IDR/i);
  assert.throws(()=>splitAccessUnits(nal(5,0x80)),/AUD/i);
});
test('exact origin, path, host and subprotocol; no arbitrary callers',async t=>{
  const f=await setup(t);
  for(const makeClient of [
    ()=>connect(f,'https://evil.example'),()=>new WebSocket(f.url,f.protocol),
    ()=>connect(f,origin,'unknown'),()=>connect(f,origin,f.protocol,{Host:'other.example'}),
    ()=>new WebSocket(f.url+'/wrong',f.protocol,{origin})
  ]) {
    const [error]=await once(makeClient(),'error');assert.match(error.message,/403/);
  }
  assert.equal(f.stats.accepted,0);
});
test('TinkerGlass-compatible HELO/INFO, FRAM and QUIT/DONE, second client rejected',async t=>{
  const f=await setup(t);
  const a=connect(f);await once(a,'open');
  const [busy]=await once(connect(f),'error');assert.match(busy.message,/503/);
  const info=once(a,'message');a.send(rec('HELO',5,12345,1,0,0));
  const [i]=await info;
  assert.equal(i.toString('ascii',4,8),'INFO');assert.equal(i.readUInt32BE(12),12345);assert.equal(i.readUInt32BE(16),320);
  const [video]=await once(a,'message');assert.equal(video.toString('ascii',4,8),'FRAM');assert.deepEqual(video.subarray(20),first);
  const done=once(a,'message'),close=once(a,'close');a.send(rec('QUIT'));assert.equal((await done)[0].toString('ascii',4,8),'DONE');assert.equal((await close)[0],1000);
  assert.equal(f.stats.frames,1);assert.equal(f.stats.quits,1);
});
test('raw transport sends byte-identical H.264 access units',async t=>{
  const f=await setup(t,'raw');
  const a=connect(f);const received=[];a.on('message',data=>received.push(data));
  await once(a,'open');
  while(received.length<3) await once(a,'message');
  assert.deepEqual(received.slice(0,3),[first,delta,first]);
  a.close();await once(a,'close');
});
test('oversized inbound request and invalid source format are rejected',async t=>{
  const f=await setup(t);let a=connect(f);await once(a,'open');a.send(Buffer.alloc(29));assert.equal((await once(a,'close'))[0],1009);
  a=connect(f);await once(a,'open');a.send(rec('HELO',5,1,2,0,0));assert.equal((await once(a,'close'))[0],1008);
});

test('TinkerGlass-compatible PING/PONG and interval STAT have expected fields',async t=>{
  const f=await setup(t);const a=connect(f);
  const records=[];
  a.on('message',data=>records.push(data));
  await once(a,'open');
  a.send(rec('HELO',5,42,1,0,0));a.send(rec('PING',0,123456));
  while(!records.some(r=>r.toString('ascii',4,8)==='STAT'))await once(a,'message');
  const pong=records.find(r=>r.toString('ascii',4,8)==='PONG');
  assert.equal(pong.readBigUInt64BE(8),123456n);
  assert.equal(pong.length,24);
  const stat=records.find(r=>r.toString('ascii',4,8)==='STAT');
  assert.equal(stat.length,60);
  assert.ok(stat.readUInt32BE(16)>=1000);
  assert.equal(stat.readUInt32BE(20),stat.readUInt32BE(24));
  assert.equal(stat.readUInt32BE(28),0);
  a.send(rec('QUIT'));await once(a,'close');
});

test('hostname Host alias must be explicitly configured and match a single .local name',async t=>{
  assert.throws(()=>configure({origin:[origin],'host-alias':['example.com']}),/host alias/i);
  assert.throws(()=>configure({origin:[origin],'host-alias':['synthetic-peer.local:1234']}),/host alias/i);
  const options=configure({origin:[origin],mode:'raw',port:'0','host-alias':['synthetic-peer.local']});
  const f=await openSimulator(options,fixtures,{log:()=>{}});
  t.after(()=>f.close());
  const port=new URL(f.url).port;
  const [err]=await once(connect(f,origin,f.protocol,{Host:'other-peer.local:'+port}),'error');
  assert.match(err.message,/403/);
  const client=connect(f,origin,f.protocol,{Host:'synthetic-peer.local:'+port});
  await once(client,'open');
  const [frame]=await once(client,'message');
  assert.deepEqual(frame,first);
  client.close();await once(client,'close');
});
