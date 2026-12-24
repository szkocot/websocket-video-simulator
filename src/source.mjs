import { openSync, fstatSync, readSync, closeSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const MAX_CLIP = 32 * 1024 * 1024;
const MAX_FRAME = 2 * 1024 * 1024;

// This simulator deliberately supports AUD-delimited Annex B only. Detect both legal
// start-code sizes without counting the suffix of a four-byte prefix a second time.
export function splitAccessUnits(input) {
  if (!Buffer.isBuffer(input) || !input.length || input.length > MAX_CLIP) throw Error('Clip must contain Annex B H.264 data (maximum 32 MiB).');
  const units=[];
  let start=-1, types=[];
  const flush=end=>{
    if(start<0) return;
    if(end-start>MAX_FRAME) throw Error('An access unit exceeds the 2 MiB limit.');
    if(!types.some(t=>t===1||t===5)) throw Error('AUD-delimited unit contains no coded picture.');
    units.push({bytes:input.subarray(start,end), key:types.includes(5)});
    if(units.length===1 && !(types.includes(7)&&types.includes(8)&&types.includes(5)))
      throw Error('Clip must start with an AUD, SPS, PPS and IDR.');
    if(units.length>600) throw Error('Clip contains more than 600 pictures.');
  };
  for(let i=0;i+3<input.length;i++){
    if(input[i]!==0||input[i+1]!==0) continue;
    const prefix=input[i+2]===1?3:(input[i+2]===0&&input[i+3]===1?4:0);
    if(!prefix||i+prefix>=input.length) continue;
    const type=input[i+prefix]&31;
    if(type===9){if(start<0&&input.subarray(0,i).some(b=>b!==0))throw Error('Unexpected bytes before the first AUD.');flush(i); start=i;types=[];}
    if(start<0) throw Error('Each clip must begin with an AUD.');
    types.push(type);i+=prefix-1;
  }
  flush(input.length);
  if(!units.length || start<0) throw Error('No AUD-delimited H.264 pictures.');
  return units;
}

export function loadSource(options) {
  if(options.input) {
    const fd=openSync(options.input,'r');
    try {
      const stat=fstatSync(fd);
      if(!stat.isFile() || stat.size<1 || stat.size>MAX_CLIP) throw Error('Input must be a nonempty regular local H.264 file up to 32 MiB.');
      const data=Buffer.alloc(stat.size);
      let offset=0;
      while(offset<data.length){
        const n=readSync(fd,data,offset,data.length-offset,null);
        if(n===0) throw Error('Input changed while being read.');
        offset+=n;
      }
      return splitAccessUnits(data);
    } finally { closeSync(fd); }
  }
  const encoder=spawnSync('ffmpeg',[
    '-nostdin','-hide_banner','-loglevel','error','-f','lavfi','-i',
    'testsrc2=size='+options.width+'x'+options.height+':rate='+options.fps,
    '-frames:v',String(options.clipSeconds*options.fps),'-an','-sn','-dn',
    '-c:v','libx264','-threads','2','-preset','ultrafast','-tune','zerolatency','-pix_fmt','yuv420p',
    '-b:v',options.bitrate+'k','-maxrate',options.bitrate+'k','-bufsize',String(options.bitrate)+'k',
    '-x264-params','aud=1:repeat-headers=1:bframes=0:scenecut=0:keyint='+options.fps+':min-keyint='+options.fps,
    '-f','h264','pipe:1'
  ],{timeout:30000,maxBuffer:MAX_CLIP});
  if(encoder.error) throw Error('FFmpeg unavailable or exceeded its time/output budget: '+encoder.error.message);
  if(encoder.status!==0) throw Error('FFmpeg could not generate synthetic video: '+encoder.stderr.toString().slice(0,512));
  return splitAccessUnits(encoder.stdout);
}
