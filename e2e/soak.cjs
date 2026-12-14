// Soak test (spec 18, M4): a three-party call through the real server for WTG_SOAK_MIN minutes (default 30).
// Every 30 s: server RSS and CPU time from /proc, and per pair of participants whether audio packets and
// video frames still grow. Passes when media flows in every interval and the server's memory and CPU stay
// flat (last quarter against the first quarter after a 2-minute warm-up).
//
//   cd e2e && NODE_PATH=/usr/local/lib/node_modules_global node soak.cjs
//
// Not part of `npm test` (it takes half an hour). Results: $WTG_SCRATCH/soak.json.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { startServer, launch, sleep, SCRATCH } = require('./lib/harness.cjs');
const C = require('./lib/call.cjs');
const Mx = require('./lib/media.cjs');

const MINUTES = Number(process.env.WTG_SOAK_MIN || 30);
const EVERY_MS = 30_000;
const WARMUP_MS = Math.min(120_000, MINUTES * 60_000 / 4);
const TICK = 100; // USER_HZ on Linux

function proc(pid) {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const cpuSecs = (Number(f[11]) + Number(f[12])) / TICK; // utime + stime
  const rssKb = Number(/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'))[1]);
  return { cpuSecs, rssKb };
}

async function main() {
  const [server, browser] = await Promise.all([startServer(), launch()]);
  const people = [];
  let failed = [];
  try {
    const host = await C.participant(browser, 'host'); people.push(host);
    const link = await C.hostStart(host, server);
    for (const [k, name] of [['g1', 'Lena'], ['g2', 'Max']]) {
      const g = await C.participant(browser, k); people.push(g);
      await C.guestJoin(host, g, link, name);
    }
    const pids = [];
    for (const p of people) pids.push(await Mx.pidOf(p.page));
    for (const a of people) for (const [j, b] of people.entries()) if (a !== b) await Mx.receives(a.page, pids[j], { what: `${b.name} at ${a.name}` });

    const t0 = Date.now();
    const samples = [];
    let prev = null, prevMedia = null;
    while (Date.now() - t0 < MINUTES * 60_000) {
      await sleep(EVERY_MS);
      const now = Date.now(), p = proc(server.pid());
      const media = new Map();
      for (const [i, a] of people.entries()) for (const [j] of people.entries()) {
        if (i === j) continue;
        media.set(`${i}<${j}`, await Mx.fromPid(a.page, pids[j]));
      }
      const s = { tSecs: Math.round((now - t0) / 1000), rssMb: +(p.rssKb / 1024).toFixed(1), cpuPct: null, stalled: [] };
      if (prev) s.cpuPct = +(100 * (p.cpuSecs - prev.cpuSecs) / ((now - prev.at) / 1000)).toFixed(2);
      if (prevMedia) {
        for (const [k, m] of media) {
          const o = prevMedia.get(k);
          if (!m || !o || m.audioPackets <= o.audioPackets || m.videoFrames <= o.videoFrames) s.stalled.push(k);
        }
      }
      prev = { ...p, at: now }; prevMedia = media;
      samples.push(s);
      console.log(`  ${s.tSecs}s: server RSS ${s.rssMb} MB, CPU ${s.cpuPct ?? '–'} %${s.stalled.length ? ', stalled ' + s.stalled.join(' ') : ''}`);
    }

    const steady = samples.filter(s => s.tSecs * 1000 >= WARMUP_MS && s.cpuPct !== null);
    const q = Math.max(1, Math.floor(steady.length / 4));
    const avg = (xs, k) => xs.reduce((a, s) => a + s[k], 0) / xs.length;
    const first = steady.slice(0, q), last = steady.slice(-q);
    const res = {
      minutes: MINUTES, participants: people.length, samples,
      rssFirstMb: +avg(first, 'rssMb').toFixed(1), rssLastMb: +avg(last, 'rssMb').toFixed(1),
      cpuFirstPct: +avg(first, 'cpuPct').toFixed(2), cpuLastPct: +avg(last, 'cpuPct').toFixed(2),
      stalledIntervals: samples.filter(s => s.stalled.length).length,
    };
    if (res.stalledIntervals > 0) failed.push(`media stalled in ${res.stalledIntervals} intervals`);
    // Flat: memory grows by less than 10 % or 8 MB, CPU by less than 25 % or 1 percentage point.
    if (res.rssLastMb > Math.max(res.rssFirstMb * 1.10, res.rssFirstMb + 8)) failed.push(`RSS grew ${res.rssFirstMb} -> ${res.rssLastMb} MB`);
    if (res.cpuLastPct > Math.max(res.cpuFirstPct * 1.25, res.cpuFirstPct + 1)) failed.push(`CPU grew ${res.cpuFirstPct} -> ${res.cpuLastPct} %`);
    res.failed = failed;
    fs.writeFileSync(path.join(SCRATCH, 'soak.json'), JSON.stringify(res, null, 2));
    console.log(`soak ${MINUTES} min, ${people.length} participants: RSS ${res.rssFirstMb} -> ${res.rssLastMb} MB, CPU ${res.cpuFirstPct} -> ${res.cpuLastPct} %, stalled intervals ${res.stalledIntervals}`);
  } catch (e) {
    failed.push(String(e && e.stack || e));
  } finally {
    for (const p of people) await p.ctx.close().catch(() => {});
    await browser.close().catch(() => {});
    await server.stop().catch(() => {});
  }
  if (failed.length) { console.log('SOAK FAILED:\n  ' + failed.join('\n  ')); process.exit(1); }
  console.log('SOAK PASSED');
}

main();
