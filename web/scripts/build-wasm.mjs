// Builds the engine (crates/core) to WASM and generates the JS bindings into src/wasm/pkg.
// Needs: rustup target wasm32-unknown-unknown, wasm-bindgen-cli 0.2.130 (same as the crate),
// binaryen (devDependency) for wasm-opt.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const web = join(dirname(fileURLToPath(import.meta.url)), '..');
const root = join(web, '..');
const out = join(web, 'src', 'wasm', 'pkg');
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', cwd: root, ...opts });

run('cargo', ['build', '-p', 'wtg-core', '--features', 'wasm', '--target', 'wasm32-unknown-unknown', '--profile', 'wasm']);
const wasm = join(root, 'target', 'wasm32-unknown-unknown', 'wasm', 'wtg_core.wasm');
run('wasm-bindgen', ['--target', 'web', '--out-dir', out, wasm]);
const bg = join(out, 'wtg_core_bg.wasm');
const opt = join(web, 'node_modules', '.bin', 'wasm-opt');
if (existsSync(opt)) {
  run(opt, ['-Oz', '--strip-debug', '--strip-producers', '--enable-bulk-memory', '--enable-nontrapping-float-to-int', '--enable-sign-ext', '--enable-mutable-globals', bg, '-o', bg]);
} else {
  console.warn('wasm-opt not found (npm install in web/): skipping size optimisation');
}
console.log(`engine wasm: ${statSync(bg).size} bytes`);

// The noise filter (crates/dsp): loaded lazily by the microphone worklet (spec 10.4). Numbers-only exports,
// so only the optimised module is shipped (public/wasm/wtg_dsp.wasm), without the JS glue.
run('cargo', ['build', '-p', 'wtg-dsp', '--features', 'wasm', '--target', 'wasm32-unknown-unknown', '--profile', 'wasm']);
const dspOut = join(root, 'target', 'wasm-dsp');
run('wasm-bindgen', ['--target', 'web', '--out-dir', dspOut, join(root, 'target', 'wasm32-unknown-unknown', 'wasm', 'wtg_dsp.wasm')]);
const pub = join(web, 'public', 'wasm');
mkdirSync(pub, { recursive: true });
const dsp = join(pub, 'wtg_dsp.wasm');
copyFileSync(join(dspOut, 'wtg_dsp_bg.wasm'), dsp);
if (existsSync(opt)) {
  run(opt, ['-O3', '--strip-debug', '--strip-producers', '--enable-bulk-memory', '--enable-nontrapping-float-to-int', '--enable-sign-ext', '--enable-mutable-globals', dsp, '-o', dsp]);
}
console.log(`noise filter wasm: ${statSync(dsp).size} bytes`);
