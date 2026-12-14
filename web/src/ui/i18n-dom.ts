// Fills the static texts of index.html from i18n/de.ts (data-t, data-t-title, data-t-aria, data-t-ph).
import { de } from '../i18n/de';

function lookup(path: string): string {
  let v: unknown = de;
  for (const k of path.split('.')) v = (v as Record<string, unknown>)[k];
  if (typeof v !== 'string') throw new Error('missing text: ' + path);
  return v;
}
export function applyStaticTexts(root: ParentNode = document): void {
  root.querySelectorAll<HTMLElement>('[data-t]').forEach(e => { e.textContent = lookup(e.dataset.t as string); });
  root.querySelectorAll<HTMLElement>('[data-t-title]').forEach(e => { e.title = lookup(e.dataset.tTitle as string); });
  root.querySelectorAll<HTMLElement>('[data-t-aria]').forEach(e => { e.setAttribute('aria-label', lookup(e.dataset.tAria as string)); });
  root.querySelectorAll<HTMLInputElement>('[data-t-ph]').forEach(e => { e.placeholder = lookup(e.dataset.tPh as string); });
}
