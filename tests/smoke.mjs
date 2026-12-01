import fs from 'node:fs';
import { compressPDF, scanObjects, VERSION } from '../js/cascade.js';
for (const f of ['text.pdf','images.pdf','mixed.pdf']) {
  const input = new Uint8Array(fs.readFileSync('tests/'+f));
  const objs = scanObjects(input);
  console.log(f, 'objects:', objs.length, objs.slice(0,8).map(o=>`${o.num}${o.streamDataStart>=0?'(s)':''}`).join(' '));
  try {
    const {bytes, report} = await compressPDF(input);
    console.log('  ', JSON.stringify(report));
    fs.writeFileSync('/tmp/out_'+f, bytes);
  } catch(e){ console.log('  ERROR', e.message); }
}
