// Runs the video-spot detector (web/src/ui/spot-detect.ts, deviation 28) on every slide of the built-in
// deck as the page renders it at 1920x1080 (the price slide with 5 rows, slide videos as busy areas) and
// writes, per slide, the overlay (busy cells tinted, spot drawn) and a JSON list of the results.
// The built-in spots in web/src/ui/spots.ts come from this run, checked slide by slide and corrected by
// hand where the result covered content.
//
// usage (from e2e/): NODE_PATH=/usr/local/lib/node_modules_global \
//   node --experimental-strip-types --no-warnings tools/find-spots.cjs <outdir> [spots.json to overlay]
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { startServer, launch, waitFor, sleep } = require('../lib/harness.cjs');

const OUT = process.argv[2];
const OVERLAY = process.argv[3] ? JSON.parse(fs.readFileSync(process.argv[3], 'utf8')) : null;
if (!OUT) { console.error('usage: find-spots.cjs <outdir> [spots.json]'); process.exit(2); }
fs.mkdirSync(OUT, { recursive: true });

(async () => {
  const D = await import(path.join(__dirname, '..', '..', 'web', 'src', 'ui', 'spot-detect.ts'));
  const [server, browser] = await Promise.all([startServer({ env: { WTG_MEDIA: '0' } }), launch()]);
  const results = [];
  try {
    const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
    await ctx.addInitScript(() => { localStorage.setItem('wtg-live-offer-min', 'true'); });
    const page = await ctx.newPage();
    const tool = await ctx.newPage();
    await page.goto(server.url + '/#folie-1');
    await waitFor(() => page.evaluate(() => document.querySelector('#deck').classList.contains('on')), { what: 'deck' });
    await page.evaluate(() => { const e = document.querySelector('#o-age'); e.value = '18'; e.dispatchEvent(new Event('input', { bubbles: true })); });
    await page.addStyleTag({ content: '#ctl,#offer-chip,#progress,#toast{visibility:hidden!important}' });
    const n = await page.evaluate(() => document.querySelectorAll('#stage .slide').length);
    for (let i = 1; i <= n; i++) {
      await page.evaluate(k => { location.hash = '#folie-' + k; }, i);
      await waitFor(() => page.evaluate(k => { const s = window.__wtgCall ? window.__wtgCall.state() : null; return document.querySelector(`.slide[data-i="${k - 1}"]`).classList.contains('cur') && (!s || !s.busy); }, i), { what: `slide ${i}` });
      await sleep(1800);
      const info = await page.evaluate(() => {
        const cur = document.querySelector('#stage .slide.cur');
        const st = document.querySelector('#stage').getBoundingClientRect();
        const k = 1920 / st.width;
        const rect = e => { const b = e.getBoundingClientRect(); return { x: (b.left - st.left) * k, y: (b.top - st.top) * k, w: b.width * k, h: b.height * k }; };
        const busy = [...cur.querySelectorAll('.layer.vid'), ...cur.querySelectorAll('.pslide .ps-card, .pslide .ps-why, .pslide .ps-h, .pslide .ps-lead, .pslide .ps-eye, .pslide .ps-foot')].map(rect);
        return { title: cur.getAttribute('aria-label'), busy, price: !!cur.querySelector('.pslide') };
      });
      const png = await page.screenshot();
      const b64 = png.toString('base64');
      const rgba = await tool.evaluate(async ([src, W, H]) => {
        const img = new Image(); img.src = 'data:image/png;base64,' + src; await img.decode();
        const c = document.createElement('canvas'); c.width = W; c.height = H;
        const g = c.getContext('2d'); g.drawImage(img, 0, 0, W, H);
        return Array.from(g.getImageData(0, 0, W, H).data);
      }, [b64, D.GRID_W, D.GRID_H]);
      const spot = D.detectSpot(rgba, info.busy);
      const map = Array.from(D.debugMap(rgba, info.busy));
      const shown = OVERLAY ? OVERLAY[i - 1] : spot;
      const over = await tool.evaluate(async ([src, map, W, H, spot, auto, title]) => {
        const img = new Image(); img.src = 'data:image/png;base64,' + src; await img.decode();
        const c = document.createElement('canvas'); c.width = 960; c.height = 540;
        const g = c.getContext('2d'); g.drawImage(img, 0, 0, 960, 540);
        const cw = 960 / W;
        g.fillStyle = 'rgba(255,0,80,.28)';
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (map[y * W + x]) g.fillRect(x * cw, y * cw, cw, cw);
        const k = 960 / 1920;
        const ring = (s, col, dash) => { g.setLineDash(dash); g.lineWidth = 4; g.strokeStyle = col; g.beginPath(); g.arc(s.x * k, s.y * k, s.d / 2 * k, 0, Math.PI * 2); g.stroke(); };
        if (auto && (auto.x !== spot.x || auto.y !== spot.y || auto.d !== spot.d)) ring(auto, 'rgba(255,255,255,.7)', [8, 8]);
        ring(spot, spot.tight ? '#ffb020' : '#20e070', []);
        g.setLineDash([]); g.fillStyle = 'rgba(0,0,0,.7)'; g.fillRect(0, 0, 960, 30);
        g.fillStyle = '#fff'; g.font = 'bold 18px sans-serif';
        g.fillText(title, 10, 21);
        return c.toDataURL('image/png').slice(22);
      }, [b64, map, D.GRID_W, D.GRID_H, shown, OVERLAY ? spot : null, `${i}: ${info.title} | auto ${JSON.stringify(spot)}${OVERLAY ? ' | used ' + JSON.stringify(shown) : ''}`]);
      fs.writeFileSync(path.join(OUT, `spot-${String(i).padStart(2, '0')}.png`), Buffer.from(over, 'base64'));
      results.push({ n: i, ...spot });
      console.log(i, JSON.stringify(spot));
    }
    fs.writeFileSync(path.join(OUT, 'auto-spots.json'), JSON.stringify(results, null, 1));
  } finally { await browser.close(); server.stop(); }
})().catch(e => { console.error(e); process.exit(1); });
