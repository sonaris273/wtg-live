// The admin area (deviation 27): login and its limits, the deck editor (insert with crop, replace, change
// crop, reorder, rename, delete with two confirmations, undo, earlier versions), the price slide as a slide
// kind, deck versions pinned per call, refused uploads and writes, the deck across a server restart.
// Media are stubbed (WTG_MEDIA=0): this is about slides, not video.
'use strict';
const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { startServer, launch, waitFor, sleep, fakeHostCode, SCRATCH } = require('./lib/harness.cjs');
const C = require('./lib/call.cjs');

const OUT = path.join(SCRATCH, 'admin');
fs.mkdirSync(OUT, { recursive: true });
const WIDE = { viewport: { width: 1440, height: 900 } };
const NARROW = { viewport: { width: 430, height: 900 } };

let browser;
const open = [];
const servers = [];
async function person(name, opts) { const p = await C.participant(browser, name, opts); open.push(p); return p; }
async function server(env = {}) {
  const admin = fakeHostCode();
  const s = await startServer({ env: { WTG_MEDIA: '0', WTG_ADMIN_CODES: admin.hash, ...env } });
  s.admin = admin.code;
  servers.push(s);
  return s;
}

before(async () => { browser = await launch(); });
afterEach(async t => {
  if (t.passed === false || process.env.WTG_E2E_LOGS) {
    for (const p of open) console.log(p.logs.slice(-40).join('\n'));
    for (const s of servers) console.log(s.logs().split('\n').slice(-30).join('\n'));
  }
  for (const p of open.splice(0)) await p.ctx.close().catch(() => {});
  for (const s of servers.splice(0)) await s.stop();
});
after(async () => { await browser?.close(); });

/** fetch from node against the test server. */
async function http(s, method, url, { token, body, raw, type } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (raw) headers['Content-Type'] = type || 'application/octet-stream';
  const r = await fetch(s.url + url, { method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
  let j = null;
  try { j = await r.json(); } catch { /* not json */ }
  return { status: r.status, j, headers: r.headers };
}
const adminToken = async s => (await http(s, 'POST', '/api/admin/login', { token: s.admin })).j.token;

/** A test picture drawn in the browser: left half red, right half blue, a white disc in the middle. */
async function picture(page, w, h, type = 'image/png') {
  const b64 = await page.evaluate(async ([w, h, type]) => {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const x = c.getContext('2d');
    x.fillStyle = '#e53935'; x.fillRect(0, 0, w / 2, h);
    x.fillStyle = '#1e88e5'; x.fillRect(w / 2, 0, w / 2, h);
    x.fillStyle = '#fff'; x.beginPath(); x.arc(w / 2, h / 2, Math.min(w, h) / 6, 0, Math.PI * 2); x.fill();
    const blob = await new Promise(r => c.toBlob(r, type, 0.9));
    const buf = new Uint8Array(await blob.arrayBuffer());
    let s = ''; for (const v of buf) s += String.fromCharCode(v);
    return btoa(s);
  }, [w, h, type]);
  return Buffer.from(b64, 'base64');
}
/** Adds an EXIF APP1 segment with the given orientation right after the JPEG's SOI marker. */
function withOrientation(jpeg, o) {
  const tiff = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0, 0, 0, 0x01, 0x00, 0x12, 0x01, 0x03, 0x00, 0x01, 0, 0, 0, o, 0, 0, 0, 0, 0, 0, 0]);
  const exif = Buffer.concat([Buffer.from('Exif\0\0', 'binary'), tiff]);
  const len = Buffer.alloc(2); len.writeUInt16BE(exif.length + 2);
  return Buffer.concat([jpeg.subarray(0, 2), Buffer.from([0xff, 0xe1]), len, exif, jpeg.subarray(2)]);
}

const ad = page => page.evaluate(() => window.__wtgAdmin.state());
const place = page => page.evaluate(() => { const c = document.querySelector('.crop'); return c && c.dataset.place ? JSON.parse(c.dataset.place) : null; });
async function login(page, s) {
  await page.goto(s.url + '/admin');
  await page.waitForSelector('#ad-code');
  await page.fill('#ad-code', s.admin);
  await page.click('.ad-card button[type=submit]');
  await page.waitForSelector('.ad-tile');
}
/** Waits until `ok(state)` holds and everything is saved. */
async function saved(page, what, ok = () => true) {
  await waitFor(async () => { const st = await ad(page); return ok(st) && !st.saving && !st.dirty && !st.failed; }, { what: `saved: ${what}` });
  return ad(page);
}
/** Clicks `sel` (which opens the file picker) and gives it `file`. */
async function choose(page, sel, file) {
  const [fc] = await Promise.all([page.waitForEvent('filechooser'), page.click(sel)]);
  await fc.setFiles(file);
  await page.waitForSelector('.crop');
  await waitFor(async () => !!(await place(page)), { what: 'crop module ready' });
}
async function select(page, i) {
  if (!(await page.$(`.ad-tile.sel[data-i="${i}"]`))) await page.click(`.ad-tile[data-i="${i}"]`);
  await page.waitForSelector('.ad-actions:not([hidden])');
}
/** Natural size of an image URL and the colour at two points (left and right middle). */
const inspect = (page, src) => page.evaluate(async src => {
  const img = new Image(); img.src = src; await img.decode();
  const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight;
  const x = c.getContext('2d'); x.drawImage(img, 0, 0);
  const px = (a, b) => [...x.getImageData(a, b, 1, 1).data.slice(0, 3)];
  return { w: img.naturalWidth, h: img.naturalHeight, left: px(60, 540), right: px(1860, 540), corner: px(4, 4) };
}, src);
const reddish = ([r, g, b]) => r > 180 && g < 110 && b < 110;
const bluish = ([r, g, b]) => b > 180 && r < 110;

test('admin: off without admin codes; wrong codes refused and rate-limited; only admin tokens may write', async () => {
  const off = await startServer({ env: { WTG_MEDIA: '0' } });
  servers.push(off);
  assert.strictEqual((await http(off, 'GET', '/api/admin')).status, 404);
  assert.strictEqual((await http(off, 'POST', '/api/admin/login', { token: 'anything' })).j.error, 'admin_disabled');
  assert.strictEqual((await http(off, 'PUT', '/api/admin/deck', { body: { base: 'builtin', slides: [] } })).status, 404);
  const p = await person('admin', WIDE);
  await p.page.goto(off.url + '/admin');
  await p.page.waitForSelector('.ad-card');
  assert.match(await C.text(p.page, '.ad-card .lead'), /nicht eingerichtet/);
  assert.strictEqual(await p.page.$('#ad-code'), null, 'no code field when the admin area is off');

  const s = await server();
  // Wrong codes: refused; after 5 the address is locked, even for the right code.
  await p.page.goto(s.url + '/admin');
  await p.page.waitForSelector('#ad-code');
  await p.page.screenshot({ animations: 'disabled', path: path.join(OUT, 'login-1440x900.png') });
  await p.page.fill('#ad-code', 'falsch');
  await p.page.click('.ad-card button[type=submit]');
  await waitFor(async () => (await C.text(p.page, '.ad-err')) === 'Der Code stimmt nicht.', { what: 'wrong code message' });
  for (let k = 0; k < 4; k++) assert.strictEqual((await http(s, 'POST', '/api/admin/login', { token: 'wrong-' + k })).status, 401);
  assert.strictEqual((await http(s, 'POST', '/api/admin/login', { token: s.admin })).status, 429, 'locked after 5 wrong codes');
  await p.page.fill('#ad-code', s.admin);
  await p.page.click('.ad-card button[type=submit]');
  await waitFor(async () => /Zu viele Versuche/.test(await C.text(p.page, '.ad-err')), { what: 'rate-limit message' });

  // Writes and uploads: no token, a garbage token and a host token are refused; a guest has nothing better.
  const s2 = await server();
  const room = await http(s2, 'POST', '/api/rooms', { token: s2.code });
  const host = room.j.hostToken;
  const png = await picture(p.page, 1920, 1080);
  for (const [who, token] of [['none', undefined], ['garbage', 'x.y'], ['host token', host], ['host code', s2.code]]) {
    assert.strictEqual((await http(s2, 'PUT', '/api/admin/deck', { token, body: { base: 'builtin', slides: [] } })).status, 401, `${who}: save refused`);
    assert.strictEqual((await http(s2, 'POST', '/api/admin/media?kind=slide', { token, raw: png, type: 'image/png' })).status, 401, `${who}: upload refused`);
    assert.strictEqual((await http(s2, 'GET', '/api/admin/deck/versions', { token })).status, 401, `${who}: versions refused`);
  }
  // With the admin token: images only, checked by content, a slide exactly 1920x1080.
  const t = await adminToken(s2);
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  assert.strictEqual((await http(s2, 'POST', '/api/admin/media?kind=orig', { token: t, raw: svg, type: 'image/png' })).status, 415, 'SVG refused');
  assert.strictEqual((await http(s2, 'POST', '/api/admin/media?kind=orig', { token: t, raw: Buffer.from('<html>'), type: 'image/jpeg' })).status, 415, 'HTML refused');
  const small = await picture(p.page, 1280, 720);
  assert.strictEqual((await http(s2, 'POST', '/api/admin/media?kind=slide', { token: t, raw: small, type: 'image/png' })).status, 415, 'a slide must be 1920x1080');
  const up = await http(s2, 'POST', '/api/admin/media?kind=slide', { token: t, raw: png, type: 'text/html' });
  assert.strictEqual(up.status, 200);
  assert.match(up.j.src, /^\/media\/[0-9a-f]{64}\.png$/, 'named by content, type from the bytes');
  const got = await fetch(s2.url + up.j.src);
  assert.strictEqual(got.headers.get('content-type'), 'image/png');
  assert.strictEqual(got.headers.get('x-content-type-options'), 'nosniff');
  assert.match(got.headers.get('cache-control'), /immutable/);
  assert.strictEqual((await fetch(s2.url + '/media/..%2Fcurrent')).status, 404);
  // A deck pointing at a file that was never uploaded, or elsewhere, is refused.
  for (const src of ['/media/' + 'a'.repeat(64) + '.png', 'https://example.org/x.png', '/etc/passwd']) {
    const r = await http(s2, 'PUT', '/api/admin/deck', { token: t, body: { base: 'builtin', slides: [{ title: 'x', layers: [{ type: 'img', src, x: 0, y: 0, w: 1920, h: 1080, crop: { x: 0, y: 0, w: 1920, h: 1080 } }] }] } });
    assert.strictEqual(r.status, 400, src);
  }
});

test('admin editor: insert with crop, replace, change the crop, reorder, rename, delete twice confirmed, undo, versions', async () => {
  const s = await server();
  const p = await person('admin', WIDE);
  await login(p.page, s);
  let st = await ad(p.page);
  assert.strictEqual(st.base, 'builtin');
  assert.strictEqual(st.n, 19);
  await p.page.screenshot({ animations: 'disabled', path: path.join(OUT, 'editor-1440x900.png') });
  const big = await picture(p.page, 3000, 1500);

  // Insert between slides 2 and 3 with the "+" there.
  await p.page.hover('.ad-cell:nth-child(3) .ad-tile');
  await p.page.hover('.ad-ins[data-pos="2"]');
  await p.page.screenshot({ animations: 'disabled', path: path.join(OUT, 'plus-between-1440x900.png') });
  await choose(p.page, '.ad-ins[data-pos="2"]', { name: 'Strand.png', mimeType: 'image/png', buffer: big });
  let c = await place(p.page);
  // Starts on "Füllen", centred; 3000x1500 at 1920x1080: frame covers 2667 source pixels, no warning.
  assert.deepStrictEqual([c.mode, c.zoom, c.cx, c.cy, c.iw, c.ih], ['fill', 1, 0.5, 0.5, 3000, 1500]);
  assert.strictEqual(await C.text(p.page, '.crop-small'), '');
  // Dragging far to the right stops where the image's left edge meets the frame: no gap in "Füllen".
  const area = await p.page.locator('.crop-area').boundingBox();
  const cx0 = area.x + area.width / 2, cy0 = area.y + area.height / 2;
  await p.page.mouse.move(cx0, cy0);
  await p.page.mouse.down();
  await p.page.mouse.move(cx0 + 300, cy0 + 40, { steps: 6 });
  assert.ok(await p.page.evaluate(() => document.querySelector('.crop').classList.contains('moving')), 'thirds grid while moving');
  await p.page.screenshot({ animations: 'disabled', path: path.join(OUT, 'crop-placing-1440x900.png') });
  await p.page.mouse.move(cx0 + 3000, cy0 + 600, { steps: 6 });
  await p.page.mouse.up();
  c = await place(p.page);
  const hx = 1920 / (2 * 0.72 * 3000);
  assert.ok(Math.abs(c.cx - hx) < 1e-6 && c.cy === 0.5, `clamped at the edge (${c.cx} vs ${hx}, ${c.cy})`);
  // Keyboard: the image follows the arrow; + zooms; zoom also from the slider.
  await p.page.keyboard.press('ArrowLeft');
  const c2 = await place(p.page);
  assert.ok(c2.cx > c.cx, 'ArrowLeft moves the image left (shows more of the right)');
  for (let k = 0; k < 3; k++) await p.page.keyboard.press('+');
  assert.ok(Math.abs((await place(p.page)).zoom - 1.331) < 0.01, 'three times + is 1.1^3');
  await p.page.$eval('.crop-zoom input', el => { el.value = '1'; el.dispatchEvent(new Event('input', { bubbles: true })); });
  assert.strictEqual((await place(p.page)).zoom, 1);
  // Back to the centre for a predictable picture: "Einpassen", then "Füllen" again (both start centred).
  await p.page.click('[data-mode="fit"]');
  c = await place(p.page);
  assert.deepStrictEqual([c.mode, c.zoom, c.cx, c.cy], ['fit', 1, 0.5, 0.5]);
  assert.ok(await p.page.isVisible('.crop-fitnote'));
  await p.page.click('[data-mode="fill"]');
  await p.page.focus('.crop-frame');
  await p.page.keyboard.press('Enter');
  await p.page.waitForSelector('.crop', { state: 'detached' });
  st = await saved(p.page, 'insert', x => x.n === 20);
  assert.strictEqual(st.n, 20);
  assert.strictEqual(st.titles[2], 'Neue Folie');
  assert.deepStrictEqual([st.titles[1], st.titles[3]], ['Wer wir sind', 'Ihr habt die Fragen. Wir haben jede Antwort.']);
  const ins = await inspect(p.page, st.srcs[2]);
  assert.deepStrictEqual([ins.w, ins.h], [1920, 1080], 'stored slide image is 1920x1080');
  assert.ok(reddish(ins.left) && bluish(ins.right), `left red, right blue: ${ins.left} ${ins.right}`);
  assert.strictEqual(st.edits[2].mode, 'fill');
  assert.match(st.edits[2].orig, /^\/media\/[0-9a-f]{64}\.png$/, 'original kept for a later crop');
  // The server has it as the current version.
  const d = await http(s, 'GET', '/api/deck');
  assert.strictEqual(d.j.id, st.base);
  assert.strictEqual(d.j.slides.length, 20);

  // Replace slide 5: "Abbrechen" changes nothing; then a small picture (warning shown) replaces it.
  await select(p.page, 4);
  await p.page.screenshot({ animations: 'disabled', path: path.join(OUT, 'editor-selected-1440x900.png') });
  const small = await picture(p.page, 1000, 600);
  await choose(p.page, '[data-act="replace"]', { name: 'klein.png', mimeType: 'image/png', buffer: small });
  assert.strictEqual(await C.text(p.page, '.crop-small'), 'Das Bild ist dafür recht klein und kann unscharf wirken.');
  await p.page.keyboard.press('Escape');
  await p.page.waitForSelector('.crop', { state: 'detached' });
  assert.strictEqual((await ad(p.page)).srcs[4], st.srcs[4], 'cancel keeps the slide');
  await select(p.page, 4);
  await choose(p.page, '[data-act="replace"]', { name: 'klein.png', mimeType: 'image/png', buffer: small });
  await p.page.click('.crop-apply');
  st = await saved(p.page, 'replace', x => x.srcs[4] !== st.srcs[4]);
  assert.notStrictEqual(st.srcs[4], d.j.slides[4].layers[0].src);
  assert.strictEqual(st.titles[4], 'Ein falsches Kreuz kostet dich Monate.', 'replace keeps the title');
  assert.strictEqual(st.n, 20);

  // Change the crop of the inserted slide later: opens where it was, switch to "Einpassen".
  await select(p.page, 2);
  await p.page.click('[data-act="recrop"]');
  await p.page.waitForSelector('.crop');
  await waitFor(async () => !!(await place(p.page)), { what: 'recrop ready' });
  c = await place(p.page);
  assert.deepStrictEqual([c.mode, c.iw, c.ih], ['fill', 3000, 1500], 'opens with the stored crop, no new upload');
  await p.page.click('[data-mode="fit"]');
  await p.page.click('.crop-apply');
  const before = st.srcs[2];
  st = await saved(p.page, 'recrop', x => x.srcs[2] !== before);
  assert.strictEqual(st.edits[2].mode, 'fit');
  assert.notStrictEqual(st.srcs[2], before);
  const fit = await inspect(p.page, st.srcs[2]);
  assert.deepStrictEqual([fit.w, fit.h], [1920, 1080]);
  // 2:1 in 16:9: bars above and below, filled with the blurred, darkened copy (not the plain background).
  assert.ok(reddish(fit.left) && bluish(fit.right), `whole image visible: ${fit.left} ${fit.right}`);
  const [cr, cg] = fit.corner;
  assert.ok(cr > 50 && cr < 190 && cg < 90, `bar is a dark red blur, not empty: ${fit.corner}`);

  // Reorder: buttons (keyboard and touch) and drag and drop.
  await select(p.page, 2);
  await p.page.click('[data-act="later"]');
  st = await saved(p.page, 'later');
  assert.strictEqual(st.titles[3], 'Neue Folie');
  await p.page.click('[data-act="earlier"]');
  await p.page.click('[data-act="earlier"]');
  st = await saved(p.page, 'earlier twice');
  assert.strictEqual(st.titles[1], 'Neue Folie');
  await p.page.dragAndDrop('.ad-tile[data-i="1"]', '.ad-tile[data-i="0"]', { targetPosition: { x: 10, y: 40 } });
  st = await saved(p.page, 'drag to the front');
  assert.strictEqual(st.titles[0], 'Neue Folie', 'dragged before slide 1');
  assert.strictEqual(st.titles[1], 'Einfach mal raus!');

  // Rename.
  await select(p.page, 0);
  await p.page.click('[data-act="rename"]');
  await p.page.fill('#ad-title', 'Unser Strand');
  await p.page.keyboard.press('Enter');
  st = await saved(p.page, 'rename');
  assert.strictEqual(st.titles[0], 'Unser Strand');

  // Delete: cancel at step 1, cancel at step 2, then for real. Cancel is focused in both; the confirm
  // buttons sit in different places; a double click on the first confirm does not pass the second.
  await select(p.page, 0);
  await p.page.click('[data-act="delete"]');
  await p.page.waitForSelector('.del1');
  assert.strictEqual(await C.text(p.page, '.del1 h2'), 'Folie 1 „Unser Strand“ wirklich löschen?');
  assert.strictEqual(await p.page.evaluate(() => document.activeElement.className), 'ghost no');
  await p.page.screenshot({ animations: 'disabled', path: path.join(OUT, 'delete-step1-1440x900.png') });
  await p.page.click('.del1 .no');
  assert.strictEqual((await ad(p.page)).n, 20, 'cancel at step 1');
  await p.page.click('[data-act="delete"]');
  const yes1 = await p.page.locator('.del1 .yes').boundingBox();
  await p.page.click('.del1 .yes');
  await p.page.waitForSelector('.del2');
  assert.strictEqual(await C.text(p.page, '.del2 h2'), 'Wirklich endgültig löschen?');
  assert.strictEqual(await p.page.evaluate(() => document.activeElement.className), 'ghost no');
  const yes2 = await p.page.locator('.del2 .yes').boundingBox();
  const overlap = !(yes2.x > yes1.x + yes1.width || yes2.x + yes2.width < yes1.x || yes2.y > yes1.y + yes1.height || yes2.y + yes2.height < yes1.y);
  assert.ok(!overlap, `confirm buttons in different places (${JSON.stringify(yes1)} / ${JSON.stringify(yes2)})`);
  await p.page.mouse.click(yes1.x + yes1.width / 2, yes1.y + yes1.height / 2); // the second click of a double click
  assert.ok(await p.page.isVisible('.del2'), 'a second click where the first confirm was does not delete');
  await p.page.screenshot({ animations: 'disabled', path: path.join(OUT, 'delete-step2-1440x900.png') });
  await p.page.keyboard.press('Escape');
  await p.page.waitForSelector('.del2', { state: 'detached' });
  assert.strictEqual((await ad(p.page)).n, 20, 'cancel at step 2');
  await p.page.click('[data-act="delete"]');
  await p.page.click('.del1 .yes');
  await p.page.waitForSelector('.del2 .yes:not([disabled])');
  await p.page.click('.del2 .yes');
  st = await saved(p.page, 'delete');
  assert.strictEqual(st.n, 19);
  assert.strictEqual(st.titles[0], 'Einfach mal raus!');

  // Undo brings it back (as a new version).
  const afterDelete = st.base;
  await p.page.click('.ad-undo');
  st = await saved(p.page, 'undo');
  assert.strictEqual(st.n, 20);
  assert.strictEqual(st.titles[0], 'Unser Strand');
  assert.notStrictEqual(st.base, afterDelete);
  assert.ok(await p.page.isDisabled('.ad-undo'), 'one step');

  // Earlier versions: the list, and restoring the original presentation makes a new version.
  await p.page.click('.ad-vers');
  await p.page.waitForSelector('.vers li');
  const rows = await p.page.$$eval('.vers li', ls => ls.map(l => l.textContent));
  assert.ok(rows.length >= 9, `versions listed (${rows.length})`);
  assert.match(rows[0], /20 Folien · aktuell/);
  assert.match(rows.at(-1), /Ursprüngliche Präsentation19 Folien/);
  await p.page.screenshot({ animations: 'disabled', path: path.join(OUT, 'versions-1440x900.png') });
  await p.page.click('.vers li:last-child [data-v]');
  st = await saved(p.page, 'restore');
  assert.strictEqual(st.n, 19);
  assert.strictEqual(st.titles[0], 'Einfach mal raus!');
  const v = await http(s, 'GET', '/api/admin/deck/versions', { token: await adminToken(s) });
  assert.strictEqual(v.j.current, st.base);
  assert.strictEqual(v.j.versions[0].n, 19);

  // Narrow window: the same editor, selected slide, a dialog.
  const n = await person('narrow', NARROW);
  await login(n.page, s);
  await select(n.page, 6);
  await n.page.screenshot({ animations: 'disabled', path: path.join(OUT, 'editor-430x900.png') });
  await n.page.click('[data-act="delete"]');
  await n.page.waitForSelector('.del1');
  await n.page.screenshot({ animations: 'disabled', path: path.join(OUT, 'delete-step1-430x900.png') });
  await n.page.keyboard.press('Escape');
  await choose(n.page, '.ad-ins[data-pos="1"]', { name: 'Strand.png', mimeType: 'image/png', buffer: big });
  await n.page.screenshot({ animations: 'disabled', path: path.join(OUT, 'crop-430x900.png') });
  await n.page.keyboard.press('Escape');
  await n.page.click('.ad-vers');
  await n.page.waitForSelector('.vers li');
  await n.page.screenshot({ animations: 'disabled', path: path.join(OUT, 'versions-430x900.png') });
  await n.page.keyboard.press('Escape');
  await n.page.goto(s.url + '/admin');
  await n.page.waitForSelector('.ad-tile');
  await n.page.evaluate(() => { sessionStorage.clear(); });
  await n.page.goto(s.url + '/admin');
  await n.page.waitForSelector('#ad-code');
  await n.page.screenshot({ animations: 'disabled', path: path.join(OUT, 'login-430x900.png') });
  console.log(`  screenshots in ${OUT}`);
});

test('admin: EXIF orientation is respected; the last slide cannot be deleted', async () => {
  const s = await server();
  const p = await person('admin', WIDE);
  await login(p.page, s);
  const jpg = withOrientation(await picture(p.page, 1600, 900, 'image/jpeg'), 6);
  await choose(p.page, '.ad-ins[data-pos="0"]', { name: 'hoch.jpg', mimeType: 'image/jpeg', buffer: jpg });
  const c = await place(p.page);
  assert.deepStrictEqual([c.iw, c.ih], [900, 1600], 'rotated by its EXIF orientation');
  await p.page.keyboard.press('Escape');
  // A one-slide deck (set through the API): "Löschen" is off with the reason.
  const t = await adminToken(s);
  const d = await http(s, 'PUT', '/api/admin/deck', { token: t, body: { base: 'builtin', slides: [{ title: 'Nur eine', layers: [{ type: 'img', src: '/folien/s01.webp', x: 0, y: 0, w: 1920, h: 1080, crop: { x: 0, y: 0, w: 1920, h: 1080 } }] }] } });
  assert.strictEqual(d.status, 200);
  await p.page.reload();
  await p.page.waitForSelector('.ad-tile');
  await select(p.page, 0);
  assert.ok(await p.page.isDisabled('[data-act="delete"]'));
  assert.strictEqual(await C.text(p.page, '.ad-why'), 'Die letzte Folie kann nicht gelöscht werden.');
  // A save from an outdated base is refused (two editors): the second one is told to reload.
  const stale = await http(s, 'PUT', '/api/admin/deck', { token: t, body: { base: 'builtin', slides: [{ title: 'x', layers: [{ type: 'img', src: '/folien/s02.webp', x: 0, y: 0, w: 1920, h: 1080, crop: { x: 0, y: 0, w: 1920, h: 1080 } }] }] } });
  assert.strictEqual(stale.status, 409);
});

test('price slide: cannot be replaced or deleted, can be moved; the panel and the slide follow it', async () => {
  const s = await server();
  const p = await person('admin', WIDE);
  await login(p.page, s);
  await select(p.page, 15);
  assert.strictEqual((await ad(p.page)).kinds[15], 'price');
  assert.ok(await p.page.isDisabled('[data-act="replace"]') && await p.page.isDisabled('[data-act="delete"]'));
  assert.match(await C.text(p.page, '.ad-why'), /Preisfolie wird live/);
  assert.match(await C.text(p.page, '.ad-tile[data-i="15"] .badge'), /Preisfolie, live/);
  // A file dropped on it does not replace it either.
  await p.page.click('[data-act="earlier"]');
  await p.page.click('[data-act="earlier"]');
  const st = await saved(p.page, 'price slide moved');
  assert.strictEqual(st.kinds[13], 'price');

  // The presenter's page: the price slide is now slide 14; the panel says so and drives it live.
  const host = await person('host', WIDE);
  await host.page.goto(s.url + '/#folie-14');
  await waitFor(() => host.page.evaluate(() => document.querySelector('#deck').classList.contains('on')), { what: 'deck' });
  assert.strictEqual(await host.page.evaluate(() => document.querySelectorAll('.slide').length), 19);
  assert.ok(await host.page.evaluate(() => document.querySelectorAll('.slide')[13].classList.contains('price')), 'slide 14 is the price slide');
  assert.strictEqual(await C.text(host.page, '#offer .o-sub'), 'Alter und Stufen stehen als Erklärung auf Folie 14.');
  const before = await host.page.evaluate(() => document.querySelector('.pslide').dataset.offer);
  await host.page.focus('#o-work');
  await host.page.keyboard.press('ArrowRight');
  await waitFor(async () => (await host.page.evaluate(() => document.querySelector('.pslide').dataset.offer)) !== before, { what: 'price follows the panel' });

  // Without a price slide (a deck saved without it), the panel still works and says so.
  const t = await adminToken(s);
  const d = (await http(s, 'GET', '/api/deck')).j;
  const r = await http(s, 'PUT', '/api/admin/deck', { token: t, body: { base: d.id, slides: d.slides.filter(x => x.kind !== 'price') } });
  assert.strictEqual(r.status, 200);
  await host.page.goto(s.url + '/#folie-3');
  await host.page.reload();
  await waitFor(() => host.page.evaluate(() => document.querySelector('#deck').classList.contains('on')), { what: 'deck' });
  assert.strictEqual(await host.page.evaluate(() => document.querySelectorAll('.slide').length), 18);
  assert.match(await C.text(host.page, '#offer .o-sub'), /keine Preisfolie/);
  assert.match(await C.text(host.page, '#offer .o-m b'), /^\d+ €\/Monat$/);
});

test('deck versions per call: a running call keeps its slides, a new presentation gets the new deck; restart keeps the deck', async () => {
  const s = await server();
  const t = await adminToken(s);
  const count = page => page.evaluate(() => document.querySelectorAll('.slide').length);
  const titles = page => page.evaluate(() => [...document.querySelectorAll('.slide')].map(x => x.getAttribute('aria-label')));
  assert.strictEqual((await http(s, 'GET', '/api/deck')).j.id, 'builtin');
  const img = (src) => ({ type: 'img', src, x: 0, y: 0, w: 1920, h: 1080, crop: { x: 0, y: 0, w: 1920, h: 1080 } });
  const deckOf = n => Array.from({ length: n }, (_, k) => ({ title: `Folie Nummer ${k + 1}`, layers: [img(`/folien/s${String((k % 19) + 1).padStart(2, '0')}.webp`)] }));
  const A = (await http(s, 'PUT', '/api/admin/deck', { token: t, body: { base: 'builtin', slides: deckOf(12) } })).j.id;

  // The host starts a call with version A; then the deck changes to B while the call runs.
  const host = await person('host', WIDE);
  const link = await C.hostStart(host, s);
  assert.strictEqual(await count(host.page), 12);
  const B = (await http(s, 'PUT', '/api/admin/deck', { token: t, body: { base: A, slides: deckOf(9) } })).j.id;
  assert.ok(B && B !== A);
  const roomInfo = await http(s, 'GET', '/api/rooms/' + link.split('/r/')[1]);
  assert.strictEqual(roomInfo.j.deck, A, 'the call is pinned to the host page\'s version');
  const guest = await person('guest');
  await C.guestJoin(host, guest, link, 'Lena');
  assert.strictEqual(await count(guest.page), 12, 'guest shows the call\'s version');
  assert.deepStrictEqual(await titles(guest.page), await titles(host.page), 'host and guest identical');

  // A new presentation opened now (no call) gets the latest deck.
  const early = await person('early');
  await early.page.goto(s.url + '/');
  await waitFor(() => early.page.evaluate(() => document.querySelectorAll('.slide').length > 0), { what: 'early page' });
  assert.strictEqual(await count(early.page), 9, 'a new presentation opened now gets the latest deck');
  await early.ctx.close();

  // C: a newer deck while the call runs. Late joiner and guest reload still get A.
  const C2 = (await http(s, 'PUT', '/api/admin/deck', { token: t, body: { base: B, slides: deckOf(7) } })).j.id;
  assert.ok(C2);
  const late = await person('late');
  await C.guestJoin(host, late, link, 'Ben');
  assert.strictEqual(await count(late.page), 12);
  await guest.page.reload();
  await C.waitPhase(guest.page, 'in_call');
  assert.strictEqual(await count(guest.page), 12, 'guest reload keeps the call\'s deck');
  await host.page.reload();
  await C.waitPhase(host.page, 'in_call');
  assert.strictEqual(await count(host.page), 12, 'host reload keeps the call\'s deck');
  // Slides in sync on the last slide of A (once the host's page has settled after its reload).
  await waitFor(() => host.page.evaluate(() => window.__wtgCall.entered() && !window.__wtgCall.state().busy), { what: 'host back' });
  await host.page.evaluate(() => { location.hash = '#folie-12'; });
  const sync = await C.inSync(host, [guest, late]).catch(async e => {
    const st = await Promise.all([host, guest, late].map(x => C.state(x.page)));
    throw new Error(`${e.message}: ${JSON.stringify(st.map(x => [x.i, x.mode, x.busy]))}`);
  });
  assert.strictEqual(sync.i, 11);

  // The mismatch path: a guest page that loaded the latest deck (as when the link is opened before the
  // call starts; simulated by hiding the live call from its first room lookup) reloads into the call's
  // version when it joins, once, and stays in the call.
  const mia = await person('mia');
  await mia.page.route('**/api/rooms/*', r => r.fulfill({ json: { exists: true, live: false } }), { times: 1 });
  await C.guestKnock(mia, link, 'Mia');
  assert.strictEqual(await count(mia.page), 7, 'loaded the latest deck');
  await C.answerKnock(host, 'Mia');
  await waitFor(async () => (await count(mia.page).catch(() => 0)) === 12, { what: 'reloaded into the call\'s deck', timeout: 20000 });
  await C.waitPhase(mia.page, 'in_call', 20000);
  assert.deepStrictEqual(await titles(mia.page), await titles(host.page));

  // Server restart: the current deck (C) stays; the deck files are on disk.
  await s.restart();
  const after = (await http(s, 'GET', '/api/deck')).j;
  assert.strictEqual(after.id, C2);
  assert.strictEqual(after.slides.length, 7);
  assert.strictEqual((await http(s, 'GET', '/api/deck?v=' + A)).j.slides.length, 12, 'old versions stay loadable');
  const fresh = await person('fresh');
  await fresh.page.goto(s.url + '/#folie-2');
  await waitFor(() => fresh.page.evaluate(() => document.querySelectorAll('.slide').length === 7), { what: 'deck after restart' });
});

test('video spot (deviation 28): move, resize, "Automatisch", the tight switch; saved in the deck; a presentation uses it', async () => {
  const s = await server();
  const p = await person('admin', WIDE);
  await login(p.page, s);
  const I = 4; // slide 5 of the built-in deck: spot (1670, 250, 360), not tight (web/src/ui/spots.ts)
  await select(p.page, I);
  await p.page.waitForSelector('.ad-spot .ad-sc');
  let st = await ad(p.page);
  assert.deepStrictEqual(st.spots[I], { x: 1670, y: 250, d: 360 }, 'the built-in spot is shown');
  const k = async () => 1920 / (await p.page.locator('.ad-sprev').boundingBox()).width;
  const sc = async () => p.page.locator('.ad-sc').boundingBox();
  // Move: drag the circle 60 px left and 40 px down (preview pixels).
  let b = await sc(), kk = await k();
  await p.page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await p.page.mouse.down();
  await p.page.mouse.move(b.x + b.width / 2 - 60, b.y + b.height / 2 + 40, { steps: 6 });
  await p.page.mouse.up();
  st = await saved(p.page, 'spot moved', x => x.spots[I] && x.spots[I].x !== 1670);
  assert.ok(Math.abs(st.spots[I].x - (1670 - 60 * kk)) <= 2 && Math.abs(st.spots[I].y - (250 + 40 * kk)) <= 2 && st.spots[I].d === 360, `moved: ${JSON.stringify(st.spots[I])}`);
  // Resize: drag the handle outwards.
  const h = await p.page.locator('.ad-sc .ad-sz').boundingBox();
  await p.page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
  await p.page.mouse.down();
  await p.page.mouse.move(h.x + h.width / 2 + 30, h.y + h.height / 2 + 30, { steps: 6 });
  await p.page.mouse.up();
  st = await saved(p.page, 'spot resized', x => x.spots[I].d > 380);
  await p.page.screenshot({ animations: 'disabled', path: path.join(OUT, 'spot-editor-1440x900.png') });
  // Dragging far out stops at the slide's edge.
  b = await sc();
  await p.page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await p.page.mouse.down();
  await p.page.mouse.move(b.x + 3000, b.y - 3000, { steps: 6 });
  await p.page.mouse.up();
  st = await saved(p.page, 'spot at the edge', x => x.spots[I].x + x.spots[I].d / 2 >= 1919);
  assert.ok(st.spots[I].y - st.spots[I].d / 2 <= 1 && st.spots[I].y - st.spots[I].d / 2 >= -1, `clamped to the top edge: ${JSON.stringify(st.spots[I])}`);
  // "Automatisch" brings the checked spot of this built-in slide back.
  await p.page.click('[data-act="spot-auto"]');
  st = await saved(p.page, 'spot auto', x => x.spots[I].x === 1670);
  assert.deepStrictEqual(st.spots[I], { x: 1670, y: 250, d: 360 });
  // Keyboard: arrows move, - makes it smaller; then the tight switch.
  await p.page.focus('.ad-sc');
  await p.page.keyboard.press('ArrowLeft');
  await p.page.keyboard.press('-');
  st = await saved(p.page, 'spot keys', x => x.spots[I].d === 340);
  assert.deepStrictEqual(st.spots[I], { x: 1650, y: 250, d: 340 });
  await p.page.check('[data-act="spot-tight"]');
  st = await saved(p.page, 'tight', x => x.spots[I].tight === true);
  assert.deepStrictEqual(st.spots[I], { x: 1650, y: 250, d: 340, tight: true });
  await p.page.screenshot({ animations: 'disabled', path: path.join(OUT, 'spot-editor-tight-1440x900.png') });
  // Saved in the deck version on the server.
  const d = (await http(s, 'GET', '/api/deck')).j;
  assert.strictEqual(d.id, st.base);
  assert.deepStrictEqual(d.slides[I].spot, { x: 1650, y: 250, d: 340, tight: true });
  // The server checks the bounds (too small, outside the slide).
  const t = await adminToken(s);
  const bad = structuredClone(d.slides);
  bad[I].spot = { x: 10, y: 250, d: 340 };
  assert.strictEqual((await http(s, 'PUT', '/api/admin/deck', { token: t, body: { base: d.id, slides: bad } })).status, 400, 'spot outside the slide refused');
  bad[I].spot = { x: 900, y: 500, d: 40 };
  assert.strictEqual((await http(s, 'PUT', '/api/admin/deck', { token: t, body: { base: d.id, slides: bad } })).status, 400, 'spot too small refused');
  // A presentation opened now uses it: the customer's video spot and the tight behaviour on slide 5.
  const host = await person('host', WIDE);
  await C.hostStart(host, s);
  await host.page.evaluate(() => { location.hash = '#folie-5'; });
  await waitFor(async () => (await host.page.evaluate(() => window.__wtgCall.over())).slide === I, { what: 'host on slide 5' });
  assert.deepStrictEqual((await host.page.evaluate(() => window.__wtgCall.over())).spot, { x: 1650, y: 250, d: 340, tight: true });
  // A new picture gets a spot found automatically (inside the slide, within the bounds).
  await select(p.page, 6);
  const pic = await picture(p.page, 1920, 1080);
  await choose(p.page, '[data-act="replace"]', { name: 'neu.png', mimeType: 'image/png', buffer: pic });
  const was = st.srcs[6];
  await p.page.click('.crop-apply');
  st = await saved(p.page, 'replaced', x => x.srcs[6] !== was);
  const sp = st.spots[6];
  assert.ok(sp && sp.d >= 120 && sp.d <= 900 && sp.x - sp.d / 2 >= 0 && sp.x + sp.d / 2 <= 1920 && sp.y - sp.d / 2 >= 0 && sp.y + sp.d / 2 <= 1080, `detected spot: ${JSON.stringify(sp)}`);
  assert.notDeepStrictEqual(sp, { x: 1555, y: 112, d: 150, tight: true }, 'not the old picture\'s spot');
});
