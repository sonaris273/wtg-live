// The offer price for the price slide (slide 16, deviation 26). PROVISIONAL: the IT team's real rule
// is not known yet. Everything below is a hypothesis built from ONE screenshot of their offer page
// (all four sliders at 5, no age: 1.199,00 € → 932,33 €, 266,67 € = 22,2 % off, 83 €/month, struck
// through 107 €/month) plus an age rule that was simply made up. Replace the constants (or the
// function) here once the IT team has confirmed their rule; see README.md next to this file.
// It also returns the explanation shown on the slide (`why`: levels, age, what each takes off).
// Pure module: no DOM, no imports, so the unit test runs it directly.

/** Full price incl. VAT, in euro cents. */
export const BASE_CENTS = 119_900;

/** Maximum discount per qualification at level 10, in euro cents. Level 1 gives 0; linear in between.
 * Hypothesis: 150 € each fits the screenshot (4 × 150 € × 4/9 = 266,67 €). */
export const MAX_DISCOUNT_CENTS = {
  work: 15_000, // Arbeitserfahrung
  degree: 15_000, // Abschluss / Ausbildung
  skill: 15_000, // Kompetenzlevel
  english: 15_000, // Englischlevel
} as const;

/** Lowest and highest qualification level of a slider. */
export const LEVEL_MIN = 1;
export const LEVEL_MAX = 10;
/** Level before the seller has touched anything (as on the IT team's page). */
export const LEVEL_DEFAULT = 5;

/** Ages the offer is for (the page's hint "Zwischen 18 und 35 Jahren"). */
export const AGE_MIN = 18;
export const AGE_MAX = 35;
/** INVENTED placeholder rule, not from the IT team: with a valid age an extra discount, linear from
 * 0 € at AGE_MAX to this amount at AGE_MIN, in euro cents. No age or an age outside AGE_MIN..AGE_MAX
 * has no effect (so the screenshot, taken without an age, still matches). */
export const AGE_MAX_DISCOUNT_CENTS = 6_000;

/** Instalments and their effective annual interest (the screenshot: "12 Monatsraten", "~13 %"). */
export const MONTHS = 12;
export const APR = 0.13;

/** Set to true once the IT team has confirmed the rule: removes the seller-only warning in the panel. */
export const FORMULA_CONFIRMED = false;

export type Qualification = keyof typeof MAX_DISCOUNT_CENTS;
export const QUALIFICATIONS: readonly Qualification[] = ['work', 'degree', 'skill', 'english'];

export interface OfferInput {
  /** Age in years, or null when none is entered. */
  age: number | null;
  levels: Record<Qualification, number>;
}

/** Per-factor amounts in euro cents (what each factor takes off); `age` is 0 without a valid age. */
export type Amounts = Record<Qualification | 'age', number>;

/** Why this price: shown to everyone on slide 16 as the explanation (and sent to guests for that). */
export interface PriceWhy {
  /** Valid age (AGE_MIN..AGE_MAX) or null. */
  age: number | null;
  levels: Record<Qualification, number>;
  /** Per-factor amounts that add up to total − offer to the cent; omitted (undefined) when the rule is
   * not a sum of per-factor amounts: the slide then shows levels and bars without amounts. */
  amounts?: Amounts;
}

/** What leaves the presenter's browser (the protocol's `price`): the six figures and the explanation. */
export interface PriceFigures {
  total: number; offer: number; monthly: number; listMonthly: number; months: number; aprTenths: number;
  why?: PriceWhy;
}

export const defaultInput = (): OfferInput => ({
  age: null,
  levels: { work: LEVEL_DEFAULT, degree: LEVEL_DEFAULT, skill: LEVEL_DEFAULT, english: LEVEL_DEFAULT },
});

/** An age that counts: a whole number within AGE_MIN..AGE_MAX, else null. */
export function validAge(age: number | null): number | null {
  return age !== null && Number.isInteger(age) && age >= AGE_MIN && age <= AGE_MAX ? age : null;
}

const level = (v: number): number => Math.min(LEVEL_MAX, Math.max(LEVEL_MIN, Math.round(Number.isFinite(v) ? v : LEVEL_DEFAULT)));

/** Monthly instalment for `euros` over MONTHS months at the effective annual interest APR. */
export function instalment(euros: number): number {
  const r = (1 + APR) ** (1 / 12) - 1;
  return r === 0 ? euros / MONTHS : (euros * r) / (1 - (1 + r) ** -MONTHS);
}

/** The unrounded discount of each factor in cents. Replace this (and BASE_CENTS) with the real rule. If
 * the real rule is not a sum of per-factor amounts, make `computePrice` return `why` without `amounts`. */
function discounts(input: OfferInput): Amounts {
  const d = { work: 0, degree: 0, skill: 0, english: 0, age: 0 };
  for (const q of QUALIFICATIONS) {
    d[q] = (MAX_DISCOUNT_CENTS[q] * (level(input.levels[q]) - LEVEL_MIN)) / (LEVEL_MAX - LEVEL_MIN);
  }
  const age = validAge(input.age);
  if (age !== null) d.age = (AGE_MAX_DISCOUNT_CENTS * (AGE_MAX - age)) / (AGE_MAX - AGE_MIN);
  return d;
}

/** Rounds `raw` to whole cents so that they add up to exactly `target` (largest remainder): the rows on
 * the slide then sum to "Du sparst" to the cent. Scaled down first if the price was clamped at 0. */
export function splitCents(raw: Amounts, target: number): Amounts {
  const keys = Object.keys(raw) as (keyof Amounts)[];
  const sum = keys.reduce((a, k) => a + raw[k], 0);
  const out = { work: 0, degree: 0, skill: 0, english: 0, age: 0 };
  if (sum <= 0 || target <= 0) return out;
  const scaled = keys.map(k => ({ k, v: (raw[k] * target) / sum }));
  for (const x of scaled) out[x.k] = Math.floor(x.v + 1e-9);
  let left = target - keys.reduce((a, k) => a + out[k], 0);
  // Order by remainder, ties in the panel's order: deterministic.
  const byRest = [...scaled].sort((a, b) => (b.v - Math.floor(b.v + 1e-9)) - (a.v - Math.floor(a.v + 1e-9)));
  for (let i = 0; left > 0 && byRest.length > 0; i = (i + 1) % byRest.length, left--) out[(byRest[i] as { k: keyof Amounts }).k] += 1;
  return out;
}

export function computePrice(input: OfferInput): PriceFigures {
  const raw = discounts(input);
  const discount = Object.values(raw).reduce((a, b) => a + b, 0);
  const offer = Math.max(0, Math.min(BASE_CENTS, Math.round(BASE_CENTS - discount)));
  const levels = { work: 0, degree: 0, skill: 0, english: 0 };
  for (const q of QUALIFICATIONS) levels[q] = level(input.levels[q]);
  return {
    total: BASE_CENTS,
    offer,
    monthly: Math.round(instalment(offer / 100)),
    listMonthly: Math.round(instalment(BASE_CENTS / 100)),
    months: MONTHS,
    aprTenths: Math.round(APR * 1000),
    why: { age: validAge(input.age), levels, amounts: splitCents(raw, BASE_CENTS - offer) },
  };
}

/** Saving in cents and in percent (one decimal), as shown under "Du sparst". */
export function saving(p: PriceFigures): { cents: number; pct: number } {
  const cents = Math.max(0, p.total - p.offer);
  return { cents, pct: p.total > 0 ? Math.round((cents / p.total) * 1000) / 10 : 0 };
}

/** 93233 → "932,33 €"; 119900 → "1.199,00 €". */
export function euros(cents: number): string {
  const c = Math.round(cents);
  const s = Math.floor(Math.abs(c) / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${c < 0 ? '−' : ''}${s},${String(Math.abs(c) % 100).padStart(2, '0')} €`;
}
/** 22.2 → "22,2". */
export const decimal = (v: number): string => v.toFixed(1).replace('.', ',');
