// Unit test of the provisional price formula (deviation 26). Run: cd web && npm test
// When the IT team's real rule replaces formula.ts, replace the expected numbers below with theirs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AGE_MAX_DISCOUNT_CENTS, BASE_CENTS, computePrice, decimal, defaultInput, euros, MAX_DISCOUNT_CENTS, saving, splitCents,
  validAge, type OfferInput,
} from './formula.ts';

const withLevels = (v: number, age: number | null = null): OfferInput =>
  ({ age, levels: { work: v, degree: v, skill: v, english: v } });

test('the screenshot: all sliders at 5, no age', () => {
  const p = computePrice(defaultInput());
  const s = saving(p);
  // The five numbers of the IT team's page.
  assert.equal(euros(p.total), '1.199,00 €');
  assert.equal(euros(p.offer), '932,33 €');
  assert.equal(euros(s.cents), '266,67 €');
  assert.equal(decimal(s.pct), '22,2');
  assert.equal(p.monthly, 83);
  assert.equal(p.listMonthly, 107);
  assert.deepEqual([p.months, p.aprTenths], [12, 130]);
});

test('ends of the sliders and one weight per slider', () => {
  assert.equal(computePrice(withLevels(1)).offer, BASE_CENTS);
  const top = computePrice(withLevels(10));
  const all = Object.values(MAX_DISCOUNT_CENTS).reduce((a, b) => a + b, 0);
  assert.equal(top.offer, BASE_CENTS - all);
  assert.equal(euros(top.offer), '599,00 €');
  assert.equal(top.monthly, 53);
  // Only Englischlevel at 10: exactly its own weight.
  const one = withLevels(1); one.levels.english = 10;
  assert.equal(computePrice(one).offer, BASE_CENTS - MAX_DISCOUNT_CENTS.english);
  // Out-of-range and broken levels are clamped.
  assert.equal(computePrice(withLevels(99)).offer, top.offer);
  assert.equal(computePrice(withLevels(Number.NaN)).offer, computePrice(defaultInput()).offer);
});

test('age (invented placeholder rule): none, 35, 18, out of range', () => {
  const none = computePrice(withLevels(5)).offer;
  assert.equal(computePrice(withLevels(5, 35)).offer, none, 'age 35: no extra discount');
  assert.equal(computePrice(withLevels(5, 18)).offer, none - AGE_MAX_DISCOUNT_CENTS, 'age 18: the full age discount');
  assert.equal(computePrice(withLevels(5, 18)).offer, 87_233);
  assert.equal(computePrice(withLevels(5, 26.5)).offer, none, 'not a whole number: no effect');
  for (const a of [17, 36, 0, -1, 120]) assert.equal(computePrice(withLevels(5, a)).offer, none, `age ${a}: no effect`);
  assert.equal(validAge(17), null);
  assert.equal(validAge(18), 18);
  assert.equal(validAge(null), null);
});

test('the explanation: levels, age and per-factor amounts that add up to the saving to the cent', () => {
  const sum = (a: Record<string, number>) => Object.values(a).reduce((x, y) => x + y, 0);
  const cases: OfferInput[] = [defaultInput(), withLevels(1), withLevels(10, 18), withLevels(7, 24), withLevels(2, 35), withLevels(9, 40)];
  for (let w = 1; w <= 10; w++) {
    for (const age of [null, 18, 21, 29, 33]) cases.push({ age, levels: { work: w, degree: 11 - w, skill: (w * 3) % 10 + 1, english: (w * 7) % 10 + 1 } });
  }
  for (const c of cases) {
    const p = computePrice(c);
    const a = p.why?.amounts;
    assert.ok(a, 'amounts present');
    assert.equal(sum(a), p.total - p.offer, `rows add up to the saving: ${JSON.stringify(c)}`);
    assert.equal(sum(a), saving(p).cents);
    for (const v of Object.values(a)) assert.ok(Number.isInteger(v) && v >= 0, 'whole, non-negative cents');
    assert.equal(p.why?.age, validAge(c.age));
    if (validAge(c.age) === null) assert.equal(a.age, 0, 'no age amount without a valid age');
  }
  // The screenshot: 266,67 € = 66,67 + 66,67 + 66,67 + 66,66; level 1 takes off nothing.
  const d = computePrice(defaultInput()).why;
  assert.deepEqual(d, { age: null, levels: { work: 5, degree: 5, skill: 5, english: 5 }, amounts: { work: 6667, degree: 6667, skill: 6667, english: 6666, age: 0 } });
  const one = computePrice(withLevels(1, 18)).why;
  assert.deepEqual(one?.amounts, { work: 0, degree: 0, skill: 0, english: 0, age: AGE_MAX_DISCOUNT_CENTS });
  assert.deepEqual(computePrice(withLevels(10, 18)).why?.amounts, { work: 15000, degree: 15000, skill: 15000, english: 15000, age: 6000 });
  // A clamped price: amounts are scaled to the actual saving and still add up.
  const clamped = splitCents({ work: 100_000, degree: 100_000, skill: 50_000, english: 0, age: 1 }, 119_900);
  assert.equal(sum(clamped), 119_900);
  assert.deepEqual(splitCents({ work: 0, degree: 0, skill: 0, english: 0, age: 0 }, 0), { work: 0, degree: 0, skill: 0, english: 0, age: 0 });
});

test('formatting', () => {
  assert.equal(euros(0), '0,00 €');
  assert.equal(euros(5), '0,05 €');
  assert.equal(euros(1_234_567), '12.345,67 €');
  assert.equal(decimal(0), '0,0');
});
