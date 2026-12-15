// Test harness: starts the real server (or the legacy prototype), launches Chromium with fake
// media devices, and collects logs. No secrets: host codes and token secrets are generated per run.
'use strict';
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..', '..');
const SCRATCH = process.env.WTG_SCRATCH || path.join(os.tmpdir(), 'wtg-e2e');
fs.mkdirSync(SCRATCH, { recursive: true });

function freePort() {
  return new Promise((res, rej) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
    s.on('error', rej);
  });
}
async function freeUdpPort() {
  const dgram = require('node:dgram');
  return new Promise((res, rej) => {
    const s = dgram.createSocket('udp4');
    s.bind(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
    s.on('error', rej);
  });
}

function serverBinary() {
  const feat = path.join(ROOT, 'target', 'debug', 'wtg-live-server');
  const rel = path.join(ROOT, 'target', 'release', 'wtg-live-server');
  if (process.env.WTG_SERVER_BIN) return process.env.WTG_SERVER_BIN;
  if (fs.existsSync(rel) && (!fs.existsSync(feat) || fs.statSync(rel).mtimeMs > fs.statSync(feat).mtimeMs)) return rel;
  return feat;
}

/** A fake host access code and its salted hash, generated per run. */
function fakeHostCode() {
  const code = 'test-' + crypto.randomBytes(6).toString('hex');
  const salt = crypto.randomBytes(4).toString('hex');
  const hash = salt + '$' + crypto.createHash('sha256').update(salt + code).digest('hex');
  return { code, hash };
}

async function waitHttp(url, ms = 15000) {
  const t0 = Date.now();
  for (;;) {
    try {
      await new Promise((res, rej) => http.get(url, r => { r.resume(); r.statusCode === 200 ? res() : rej(new Error('status ' + r.statusCode)); }).on('error', rej));
      return;
    } catch (e) {
      if (Date.now() - t0 > ms) throw new Error('server did not come up: ' + url + ' ' + e.message);
      await new Promise(r => setTimeout(r, 100));
    }
  }
}

/**
 * Starts wtg-live-server. Options: env overrides, keep (reuse dir/ports for restart tests).
 * Returns { url, port, udpPort, code, stop(), restart(), logs() }.
 */
async function startServer(opts = {}) {
  const port = opts.port || await freePort();
  const udpPort = opts.udpPort || await freeUdpPort();
  const dir = opts.dir || fs.mkdtempSync(path.join(SCRATCH, 'srv-'));
  const host = opts.host || fakeHostCode();
  let out = '';
  let child;
  const env = {
    ...process.env,
    WTG_HTTP_LISTEN: '127.0.0.1:' + port,
    WTG_PUBLIC_URL: 'http://localhost:' + port,
    WTG_UDP_PORT: String(udpPort),
    WTG_UDP_BIND: '127.0.0.1',
    WTG_PUBLIC_IPS: '127.0.0.1',
    WTG_HOST_CODES: host.hash,
    WTG_SECRET_FILE: path.join(dir, 'token.secret'),
    WTG_DECK_DIR: path.join(dir, 'deck'),
    WTG_SUMMARY_DIR: dir,
    WTG_WEB_ROOT: path.join(ROOT, 'web', 'dist'),
    WTG_LOG_LEVEL: process.env.WTG_LOG_LEVEL || 'info,str0m=warn',
    WTG_LOG_JSON: '1',
    WTG_HD: '1', // automatic 1080p is off by default in production; the suite tests it
    ...(opts.env || {}),
  };
  const launch = async () => {
    child = spawn(serverBinary(), [], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    await waitHttp(`http://127.0.0.1:${port}/healthz`);
  };
  await launch();
  const api = {
    url: `http://localhost:${port}`, port, udpPort, dir, code: host.code, host,
    logs: () => out,
    pid: () => child.pid,
    async stop(signal = 'SIGTERM') {
      if (!child || child.exitCode !== null) return;
      const done = new Promise(r => child.once('exit', r));
      child.kill(signal);
      await Promise.race([done, new Promise(r => setTimeout(r, 5000))]);
      if (child.exitCode === null) { child.kill('SIGKILL'); await done; }
    },
    async restart(signal = 'SIGTERM') { await api.stop(signal); await launch(); },
  };
  return api;
}

/** Serves the prototype: legacy/ first, then web/public/ for the moved assets. */
async function startLegacy() {
  const port = await freePort();
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.webp': 'image/webp', '.woff2': 'font/woff2', '.jpg': 'image/jpeg', '.mp4': 'video/mp4', '.webm': 'video/webm', '.txt': 'text/plain' };
  const srv = http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p === '/') p = '/index.html';
    for (const base of ['legacy', path.join('web', 'public')]) {
      const f = path.join(ROOT, base, p);
      if (f.startsWith(path.join(ROOT, base)) && fs.existsSync(f) && fs.statSync(f).isFile()) {
        res.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream' });
        fs.createReadStream(f).pipe(res);
        return;
      }
    }
    res.writeHead(404); res.end();
  });
  await new Promise(r => srv.listen(port, '127.0.0.1', r));
  return { url: `http://localhost:${port}`, stop: () => new Promise(r => srv.close(r)) };
}

const FAKE_MEDIA = ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'];

async function launch(extraArgs = []) {
  return chromium.launch({ args: [...FAKE_MEDIA, ...extraArgs] });
}

/** Seeded Math.random and the manual timeline hook, installed before any page script. */
const MANUAL_INIT = `
  window.__wtgManual = true;
  (() => { let s = 12345; Math.random = () => ((s = (s * 16807) % 2147483647) / 2147483647); })();
`;

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function waitFor(fn, { timeout = 10000, interval = 100, what = 'condition' } = {}) {
  const t0 = Date.now();
  let last;
  for (;;) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    if (Date.now() - t0 > timeout) throw new Error(`timeout waiting for ${what}: ${last && last.message ? last.message : JSON.stringify(last)}`);
    await sleep(interval);
  }
}

module.exports = { ROOT, SCRATCH, startServer, startLegacy, launch, freePort, fakeHostCode, MANUAL_INIT, sleep, waitFor, FAKE_MEDIA };
