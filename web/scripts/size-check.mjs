// Enforces the payload budget of spec 3.3: JS loaded before the call <= 120 kB gzip,
// WASM core <= 150 kB gzip. The DSP module is lazy and reported only.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';

const dir = new URL('../dist/assets/', import.meta.url).pathname;
let js = 0, wasmCore = 0;
const rows = [];
for (const f of readdirSync(dir)) {
  const p = join(dir, f);
  if (!statSync(p).isFile()) continue;
  const gz = gzipSync(readFileSync(p), { level: 9 }).length;
  rows.push([f, gz]);
  if (f.endsWith('.js') && !/denoise|dsp|worklet/.test(f)) js += gz;
  if (f.endsWith('.wasm') && /core/.test(f)) wasmCore += gz;
}
for (const [f, gz] of rows) console.log(`${(gz / 1024).toFixed(1).padStart(8)} kB gz  ${f}`);
console.log(`JS before call: ${(js / 1024).toFixed(1)} kB gz (budget 120)`);
console.log(`WASM core:      ${(wasmCore / 1024).toFixed(1)} kB gz (budget 150)`);
// Lazy, loaded only when "Geräusche stärker filtern" is switched on.
const dspPath = new URL('../dist/wasm/wtg_dsp.wasm', import.meta.url).pathname;
try {
  const dsp = gzipSync(readFileSync(dspPath), { level: 9 }).length;
  console.log(`Noise filter:   ${(dsp / 1024).toFixed(1)} kB gz (lazy, worker ${gzipSync(readFileSync(new URL('../dist/worklets/ns-worker.js', import.meta.url).pathname)).length} B gz)`);
} catch { console.log('Noise filter:   not built'); }
if (js > 120 * 1024 || wasmCore > 150 * 1024) { console.error('payload budget exceeded'); process.exit(1); }
