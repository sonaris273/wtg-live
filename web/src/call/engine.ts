// The shell around the WASM engine (spec 10.1): executes commands (WebSocket, timers, storage)
// and feeds events back. It contains no decisions; everything else goes to `handlers`.
import init, { WasmEngine } from '../wasm/pkg/wtg_core.js';
import wasmUrl from '../wasm/pkg/wtg_core_bg.wasm?url';
import type { Command, Input } from './engine-types';

let ready: Promise<unknown> | null = null;
export function loadEngine(): Promise<unknown> {
  if (!ready) ready = init({ module_or_path: wasmUrl });
  return ready;
}

const debug = (() => { try { return localStorage.getItem('wtg-live-debug') === '1'; } catch { return false; } })();

export type Handler = (c: Command) => void;

export class Shell {
  private e: WasmEngine | null = new WasmEngine();
  private ws: WebSocket | null = null;
  private timers = new Map<string, number>();
  /** Every input and command, for debugging and replay (kept short). */
  readonly log: string[] = [];

  constructor(private readonly onCommand: Handler) {}

  handle(input: Input): void {
    if (!this.e) return;
    const text = JSON.stringify(input);
    const out = this.e.handle(performance.now(), text);
    if (debug) { this.log.push('> ' + text, '< ' + out); if (this.log.length > 400) this.log.splice(0, 100); }
    let cmds: Command[] = [];
    try { cmds = JSON.parse(out) as Command[]; } catch { return; }
    for (const c of cmds) this.exec(c);
  }

  private exec(c: Command): void {
    switch (c.cmd) {
      case 'ws_open': this.open(c.url); break;
      case 'ws_send':
        if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(c.text);
        break;
      case 'ws_close': this.closeWs(); break;
      case 'set_timer': {
        const old = this.timers.get(c.id); if (old !== undefined) clearTimeout(old);
        const id = c.id;
        this.timers.set(id, window.setTimeout(() => { this.timers.delete(id); this.handle({ type: 'timer', id }); }, c.ms));
        break;
      }
      case 'cancel_timer': {
        const old = this.timers.get(c.id); if (old !== undefined) clearTimeout(old);
        this.timers.delete(c.id);
        break;
      }
      case 'log': if (debug) console.log('[engine]', c.msg); break;
      default: this.onCommand(c);
    }
  }

  private open(url: string): void {
    this.closeWs();
    let ws: WebSocket;
    try { ws = new WebSocket(url); } catch { setTimeout(() => this.handle({ type: 'ws_closed' }), 0); return; }
    this.ws = ws;
    ws.onopen = () => { if (this.ws === ws) this.handle({ type: 'ws_opened' }); };
    ws.onmessage = ev => { if (this.ws === ws && typeof ev.data === 'string') this.handle({ type: 'ws_message', text: ev.data }); };
    ws.onclose = () => { if (this.ws === ws) { this.ws = null; this.handle({ type: 'ws_closed' }); } };
    ws.onerror = () => { /* followed by close */ };
  }

  private closeWs(): void {
    const ws = this.ws; this.ws = null;
    if (ws) { ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null; try { ws.close(); } catch { /* closed */ } }
  }

  /** Test hook: drop the socket as the network would (the engine sees a close). */
  dropSocket(): void {
    const ws = this.ws;
    if (ws) { try { ws.close(); } catch { /* closed */ } }
  }

  dispose(): void {
    this.closeWs();
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    if (this.e) { this.e.free(); this.e = null; }
  }
}
