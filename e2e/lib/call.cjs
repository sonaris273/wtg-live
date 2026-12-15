// Helpers to drive the call UI as a user would: start as host, join as guest, admit, read state.
'use strict';
const { waitFor, sleep } = require('./harness.cjs');

/** A fresh participant: own browser context (own storage), page with logs collected. */
async function participant(browser, name, { init, viewport = { width: 1280, height: 720 }, scale } = {}) {
  const ctx = await browser.newContext({ viewport, ...(scale ? { deviceScaleFactor: scale } : {}) });
  if (init) await ctx.addInitScript(init);
  const page = await ctx.newPage();
  const logs = [];
  page.on('console', m => logs.push(`[${name}] ${m.type()}: ${m.text()}`));
  page.on('pageerror', e => logs.push(`[${name}] pageerror: ${e.message}`));
  // The host's "leave page?" prompt must not block reloads in tests.
  page.on('dialog', d => void d.accept().catch(() => {}));
  return { ctx, page, name, logs };
}

/**
 * Client warnings that point at a bug rather than at the impairment a test applies: a failed sender
 * parameter change, a failed encoding setup. (Offer or answer failures during an outage are expected.)
 */
const UNEXPECTED = [/\[peer\] setParameters/, /\[peer\] camera encodings/, /\[peer\] hd capture/, /\[ns\] /];
const unexpectedWarnings = people => people.flatMap(p => p.logs.filter(l => UNEXPECTED.some(r => r.test(l))));

const click = (page, sel) => page.evaluate(s => { const el = document.querySelector(s); if (!el) throw new Error('missing ' + s); el.click(); }, sel);
const view = page => page.evaluate(() => window.__wtgCall && window.__wtgCall.view());
const state = page => page.evaluate(() => window.__wtgCall.state());
const text = (page, sel) => page.evaluate(s => document.querySelector(s)?.textContent ?? '', sel);
const phase = async page => (await view(page))?.phase;

async function waitPhase(page, want, timeout = 15000) {
  return waitFor(async () => (await phase(page)) === want, { timeout, what: `phase ${want} (now ${await phase(page).catch(() => '?')})` });
}

/** Host: open the app, Call button, allow devices, enter the access code (first time), start. */
async function hostStart(p, server, { code = server.code, name = 'Tim' } = {}) {
  await p.page.goto(server.url + '/');
  await waitFor(() => p.page.evaluate(() => !!window.__wtgCall), { what: 'call layer' });
  await click(p.page, '#b-call');
  await waitFor(() => p.page.evaluate(() => !document.querySelector('#setup').hidden), { what: 'setup open' });
  await click(p.page, '#sallow');
  await waitFor(() => p.page.evaluate(() => !document.querySelector('#sgo').hidden), { what: 'devices allowed' });
  await p.page.evaluate(([c, n]) => {
    const code = document.querySelector('#scode'); if (!code.closest('.s-code').hidden) code.value = c;
    document.querySelector('#sname').value = n;
  }, [code, name]);
  await click(p.page, '#sgo');
  await waitPhase(p.page, 'in_call');
  await waitFor(() => p.page.evaluate(() => !window.__wtgCall.state().busy), { what: 'host idle' });
  return p.page.evaluate(() => location.origin + '/r/' + window.__wtgCall.room());
}

/** Guest: open the link, allow devices, knock. Does not wait for admission. */
async function guestKnock(p, link, name) {
  await p.page.goto(link);
  await waitFor(() => p.page.evaluate(() => !!window.__wtgCall && !document.querySelector('#setup').hidden), { what: 'guest setup' });
  await waitFor(async () => (await phase(p.page)) === 'green_room', { what: 'guest green room' });
  await click(p.page, '#sallow');
  await waitFor(() => p.page.evaluate(() => !document.querySelector('#sgo').hidden), { what: 'guest devices' });
  await p.page.evaluate(n => { document.querySelector('#sname').value = n; }, name);
  await click(p.page, '#sgo');
  await waitPhase(p.page, 'knocking');
}

/** Host clicks "Reinlassen" (or "Nein") on the card of `name`. */
async function answerKnock(host, name, yes = true) {
  await waitFor(() => host.page.evaluate(n => [...document.querySelectorAll('#knock .kn[data-id]')].some(k => k.querySelector('b').textContent === n), name),
    { what: `knock card of ${name}` });
  await host.page.evaluate(([n, y]) => {
    const card = [...document.querySelectorAll('#knock .kn[data-id]')].find(k => k.querySelector('b').textContent === n);
    card.querySelector(y ? '.yes' : '.no').click();
  }, [name, yes]);
}

async function guestJoin(host, p, link, name) {
  await guestKnock(p, link, name);
  await answerKnock(host, name);
  await waitPhase(p.page, 'in_call');
  await waitFor(() => p.page.evaluate(() => window.__wtgCall.entered() && !window.__wtgCall.state().busy), { what: `${name} entered` });
}

/** Waits until every page shows the same slide and mode as the host, and returns it. */
async function inSync(host, guests, timeout = 15000) {
  return waitFor(async () => {
    const h = await state(host.page);
    if (h.busy) return false;
    for (const g of guests) {
      const s = await state(g.page);
      if (s.busy || s.i !== h.i || s.mode !== h.mode) return false;
    }
    return h;
  }, { timeout, what: 'presentation in sync' });
}

const rosterNames = async page => ((await view(page))?.roster ?? []).map(m => m.name).sort();

module.exports = { unexpectedWarnings, participant, click, view, state, text, phase, waitPhase, hostStart, guestKnock, answerKnock, guestJoin, inSync, rosterNames, sleep };
