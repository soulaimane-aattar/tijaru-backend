// Build an ESC/POS job with the APP's encoder, exactly as usePrinter.printReceipt does.
// usage: node build_payload.mjs <abs path to mobile/src/services/printer/escpos.ts> <in.bin> <out.payload> [esc|gs]
import { readFileSync, writeFileSync } from 'node:fs';
const [, , encoder, input, output, mode = 'esc'] = process.argv;
const { escpos } = await import(encoder);
const b = readFileSync(input);
const bitmap = { widthBytes: b[0] | (b[1] << 8), height: b[2] | (b[3] << 8), data: new Uint8Array(b.subarray(4)) };
const out = escpos.concat(escpos.reset(), escpos.buildImage(bitmap, mode), escpos.feedLines(4), escpos.cut());
writeFileSync(output, out);
console.log('payload bytes', out.length);
