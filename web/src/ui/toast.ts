import { $ } from './util';

let toastT = 0;
export function toast(msg: string, ms = 2600): void {
  const t = $('#toast'); t.textContent = msg; t.classList.add('on');
  clearTimeout(toastT); toastT = window.setTimeout(() => t.classList.remove('on'), ms);
}
