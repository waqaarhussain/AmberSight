import{createHash}from'node:crypto';import{mkdir,readFile,writeFile}from'node:fs/promises';
const target='public/vendor/mpegts.js';const expected='e998f7a6cec5fcab56ac14e8c22d61a42565c1ebf7174b3fda078343eda6cab0';
let bytes;try{bytes=await readFile(target)}catch{const r=await fetch('https://cdn.jsdelivr.net/npm/mpegts.js@1.8.0/dist/mpegts.js');if(!r.ok)throw Error('Player download failed');bytes=Buffer.from(await r.arrayBuffer());}
if(createHash('sha256').update(bytes).digest('hex')!==expected)throw Error('Player checksum mismatch');await mkdir('public/vendor',{recursive:true});await writeFile(target,bytes);console.log('Verified mpegts.js 1.8.0');
