import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { configure } from '../src/server.mjs';
import { loadSource } from '../src/source.mjs';

test('CLI help is available without an encoder or listener',()=>{
  const result=spawnSync(process.execPath,['src/cli.mjs','--help'],{encoding:'utf8'});
  assert.equal(result.status,0);assert.match(result.stdout,/--origin/);assert.match(result.stdout,/--input/);
});
test('synthetic H.264 has expected frames and IDR (requires installed FFmpeg)',{
  skip:spawnSync('ffmpeg',['-version'],{stdio:'ignore'}).status!==0
},()=>{
  const options=configure({origin:['http://127.0.0.1:8000'],size:'320x180',fps:'10','clip-seconds':'1'});
  const frames=loadSource(options);
  assert.equal(frames.length,10);
  assert.ok(frames[0].key);
  assert.ok(frames.slice(1).some(f=>!f.key));
});
