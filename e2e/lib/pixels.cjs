// Pixel comparison done inside Chromium (canvas), so no image library is needed.
'use strict';
async function compare(page, a, b, { tol = 24 } = {}) {
  return page.evaluate(async ([a, b, tol]) => {
    const load = src => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = 'data:image/png;base64,' + src; });
    const [ia, ib] = await Promise.all([load(a), load(b)]);
    if (ia.width !== ib.width || ia.height !== ib.height) return { ratio: 1, size: false };
    const get = img => { const c = new OffscreenCanvas(img.width, img.height); const g = c.getContext('2d'); g.drawImage(img, 0, 0); return g.getImageData(0, 0, img.width, img.height).data; };
    const da = get(ia), db = get(ib);
    let bad = 0, maxd = 0, sum = 0;
    for (let i = 0; i < da.length; i += 4) {
      const d = Math.max(Math.abs(da[i] - db[i]), Math.abs(da[i + 1] - db[i + 1]), Math.abs(da[i + 2] - db[i + 2]));
      sum += d; if (d > maxd) maxd = d; if (d > tol) bad++;
    }
    const n = da.length / 4;
    return { ratio: bad / n, max: maxd, mean: sum / n, size: true };
  }, [a.toString('base64'), b.toString('base64'), tol]);
}
module.exports = { compare };
