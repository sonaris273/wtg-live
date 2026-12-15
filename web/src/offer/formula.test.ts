// Unit test of the provisional price formula (deviation 26). Run: cd web && npm test
// When the IT team's real rule replaces formula.ts, replace the expected numbers below with theirs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AGE_MAX_DISCOUNT_CENTS, BASE_CENTS, computePrice, decimal, defaultInput, euros, MAX_DISCOUNT_CENTS, saving, validAge,
  type OfferInput,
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

test('formatting', () => {
  assert.equal(euros(0), '0,00 €');
  assert.equal(euros(5), '0,05 €');
  assert.equal(euros(1_234_567), '12.345,67 €');
  assert.equal(decimal(0), '0,0');
});
