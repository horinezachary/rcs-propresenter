// ProPresenter: the live presentation as a filmstrip of slides with the live and next slide marked,
// the playlist it came from, ProPresenter's timers with time left, and the stage display message,
// over ProPresenter's official network API (7.9.2 and later). The Stream Deck holds chosen macros and
// looks, the timers, the clear keys, the stage message and PREVIOUS / NEXT.
//
// ProPresenter is the source of truth. Everything read is kept only in memory: state holds which
// computer the panel shows, the key pages and the stage message picked for the key; config holds the
// computers (up to 2), which macros and looks are on keys, the saved stage messages and the Allow
// controls switch. Starting, restoring a save, resuming after a power cut and reconnecting only read
// (opening the status stream is a read). A command goes out only on an operator's action and only
// with Allow controls on (off by default). PREVIOUS and NEXT act on one press, as a clicker does
// (Zac's decision, 2026-11-28); every other key arms on the first press and acts on a second press
// within 3 seconds, and the web pages ask with a dialog.
//
// ProPresenter's API has no login, so the module holds no secrets.
//
// Stream Deck:
//   keys 1-5    chosen macros and looks (Setup); key 5 pages when there are more than 5
//   keys 6-10   ProPresenter's timers with time left; press to start or stop; key 10 pages past 5
//   key 11      CLEAR ALL (every layer)
//   key 12      CLEAR SLIDE (the slide layer)
//   key 13      stage message: show the one picked on the Stage page, or hide the one showing
//   key 14      PREVIOUS slide (one press)
//   key 15      NEXT slide (one press); at the last slide, the next item in the playlist
//
// On a larger deck (controller 0.21.0+) the top rows hold more macros and looks, the next rows more
// timers, and the bottom row starts with the computer switch (with two computers) and ends with the
// five keys above.

import { randomBytes } from 'node:crypto';
import { defineModule, type Ctx, type KeySetParams } from '@rcs/module-sdk';
import { Computer } from './computer.js';
import { DEFAULT_PORT } from './pro/client.js';
import { secondsToTime, type Slide } from './pro/model.js';

export interface ComputerEntry {
  id: string;
  /** Shown instead of ProPresenter's computer name. Empty: that name. */
  label: string;
  host: string;
  port: number;
}

export interface KeyItem {
  kind: 'macro' | 'look';
  /** Matched by uuid first, then by name, so the same macro on a second computer still works. */
  uuid: string;
  name: string;
}

export interface Config {
  computers: ComputerEntry[];
  keyItems: KeyItem[];
  stageMessages: string[];
  allowControls: boolean;
}

export interface State {
  /** The computer the panel and keys work on. */
  computer: string;
  itemPage: number;
  timerPage: number;
  /** Which saved stage message the stage key shows. */
  message: number;
}

type C = Ctx<State, Config>;
export type View = 'slides' | 'playlist' | 'timers' | 'stage' | 'setup';
const VIEWS: View[] = ['slides', 'playlist', 'timers', 'stage', 'setup'];

export const MAX_COMPUTERS = 2;
export const MAX_KEY_ITEMS = 20;
export const MAX_MESSAGES = 10;
export const MESSAGE_MAX = 200;
export const CONFIRM_MS = 3000;
const pollMs = () => Number(process.env.RCS_PRO_POLL_MS) || 1000;
const timeoutMs = () => Number(process.env.RCS_PRO_TIMEOUT_MS) || 3000;

export const KEY = { ITEMS: [0, 1, 2, 3, 4], TIMERS: [5, 6, 7, 8, 9], CLEAR_ALL: 10, CLEAR_SLIDE: 11, STAGE: 12, PREV: 13, NEXT: 14 } as const;

export interface Grid {
  columns: number;
  rows: number;
}

/** The deck as the controller describes it. Older controllers send no size: 5 × 3. */
export function grid(ctx: { host: { deck: { columns?: number; rows?: number } } }): Grid {
  return { columns: ctx.host.deck.columns ?? 5, rows: ctx.host.deck.rows ?? 3 };
}

export interface Layout {
  keys: number;
  /** Macro and look keys; the last pages when there are more than keys. */
  items: number[];
  /** Timer keys; the last pages when there are more timers than keys. */
  timers: number[];
  /** The computer switch, on decks with room for it. */
  computer: number | null;
  clearAll: number;
  clearSlide: number;
  stage: number;
  prev: number;
  next: number;
}

/** Where everything goes on a deck of this size. On 5 × 3 it is KEY. */
export function layout(g: Grid): Layout {
  const C = Math.max(5, g.columns);
  const R = Math.max(3, g.rows);
  const keys = C * R;
  const bottom = keys - C;
  const itemRows = Math.ceil((R - 1) / 2);
  const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);
  return {
    keys,
    items: range(0, itemRows * C),
    timers: range(itemRows * C, bottom),
    computer: C > 5 ? bottom : null,
    clearAll: keys - 5,
    clearSlide: keys - 4,
    stage: keys - 3,
    prev: keys - 2,
    next: keys - 1
  };
}

// Key colours: keys have no CSS. ProPresenter marks the live slide orange.
const LIVE = '#E8892B';
const ON_LIVE = '#16181C';
const DIM = '#24272D';
const ARMED = '#3A2A0E';
const RUN = '#1E6B34';
const OVER = '#8A2620';
const OFF = '#3A1E1C';

/** A command, from a key or a UI. */
export type Command =
  | { action: 'next' }
  | { action: 'previous' }
  | { action: 'slide'; index: number }
  | { action: 'item'; playlist: string; item: number; slide?: number }
  | { action: 'clear'; what: 'all' | 'slide' }
  | { action: 'stage'; text: string }
  | { action: 'stage-hide' }
  | { action: 'timer'; uuid: string; op: 'start' | 'stop' | 'reset' }
  | { action: 'countdown'; uuid: string; seconds: number }
  | { action: 'macro'; uuid: string }
  | { action: 'look'; uuid: string };

interface Armed {
  key: number;
  computer: string;
  cmd: Command;
  what: string;
  timer: NodeJS.Timeout;
}

interface Runtime {
  computers: Map<string, Computer>;
  view: View;
  armed: Armed | null;
  drawTimer: NodeJS.Timeout | null;
}
let rt: Runtime | null = null;

let configChain: Promise<void> = Promise.resolve();
/** Config changes one at a time, so two quick edits can't overwrite each other. */
function serial(fn: () => Promise<void>): Promise<void> {
  const next = configChain.then(fn, fn);
  configChain = next.catch(() => {});
  return next;
}

const ADDRESS_RE = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$|^\[?[0-9A-Fa-f:]+\]?$/;
export const validAddress = (a: unknown): a is string => typeof a === 'string' && a !== '' && ADDRESS_RE.test(a);
const validPort = (p: unknown): p is number => Number.isInteger(p) && (p as number) >= 1 && (p as number) <= 65535;
const short = (s: string | undefined, n: number): string => [...(s ?? '')].slice(0, n).join('');
const quiet = (p: Promise<unknown>): void => void p.catch(() => {});

function cleanComputer(d: any): ComputerEntry | null {
  if (!d || typeof d.id !== 'string' || !validAddress(d.host)) return null;
  return { id: d.id, host: d.host, port: validPort(d.port) ? d.port : DEFAULT_PORT, label: typeof d.label === 'string' ? d.label.slice(0, 40) : '' };
}

function cleanItem(k: any): KeyItem | null {
  if (!k || (k.kind !== 'macro' && k.kind !== 'look')) return null;
  const uuid = typeof k.uuid === 'string' ? k.uuid.slice(0, 64) : '';
  const name = typeof k.name === 'string' ? k.name.slice(0, 80) : '';
  return uuid || name ? { kind: k.kind, uuid, name } : null;
}

export function cfg(ctx: C): Config {
  const c = (ctx.config ?? {}) as Partial<Config>;
  return {
    computers: Array.isArray(c.computers) ? c.computers.map(cleanComputer).filter((d): d is ComputerEntry => !!d).slice(0, MAX_COMPUTERS) : [],
    keyItems: Array.isArray(c.keyItems) ? c.keyItems.map(cleanItem).filter((k): k is KeyItem => !!k).slice(0, MAX_KEY_ITEMS) : [],
    stageMessages: Array.isArray(c.stageMessages) ? c.stageMessages.filter((m): m is string => typeof m === 'string' && m.trim() !== '').map((m) => m.slice(0, MESSAGE_MAX)).slice(0, MAX_MESSAGES) : [],
    allowControls: c.allowControls ?? false
  };
}

/** The computer the panel shows: the one in state, else the first. */
function shownEntry(ctx: C): ComputerEntry | null {
  const list = cfg(ctx).computers;
  return list.find((c) => c.id === ctx.state.value.computer) ?? list[0] ?? null;
}

function shown(ctx: C): Computer | null {
  const e = shownEntry(ctx);
  return e ? (rt?.computers.get(e.id) ?? null) : null;
}

function nameOf(e: ComputerEntry, c: Computer | undefined | null): string {
  return e.label || c?.version?.name || e.host;
}

// ---- connections ------------------------------------------------------------------------------

/** Makes the running connections match the config. Reads only. */
function sync(ctx: C): void {
  if (!rt) return;
  const r = rt;
  const want = cfg(ctx).computers;
  for (const [id, c] of r.computers) {
    const e = want.find((w) => w.id === id);
    if (!e || e.host !== c.host || e.port !== c.port) {
      c.removeAllListeners();
      c.stop();
      r.computers.delete(id);
    }
  }
  for (const e of want) {
    if (r.computers.has(e.id)) continue;
    const c = new Computer(e.host, e.port, { pollMs: pollMs(), timeoutMs: timeoutMs() });
    r.computers.set(e.id, c);
    c.on('change', () => rt === r && r.computers.get(e.id) === c && soon(ctx));
    c.on('status', (_conn: string, text: string) => {
      if (rt !== r || r.computers.get(e.id) !== c) return;
      if (c.connection === 'disconnected') quiet(ctx.log('warning', `${nameOf(e, c)}: ${text}`));
    });
    c.start(); // reads only: nothing is sent on start, whatever the reason
  }
}

function soon(ctx: C): void {
  if (!rt || rt.drawTimer) return;
  const r = rt;
  r.drawTimer = setTimeout(() => {
    r.drawTimer = null;
    if (rt !== r) return;
    quiet(reportStatus(ctx));
    quiet(draw(ctx));
  }, 60);
}

async function reportStatus(ctx: C): Promise<void> {
  const list = cfg(ctx).computers;
  if (!list.length) return ctx.status('disconnected', 'Add a ProPresenter computer in Setup');
  const s = shown(ctx);
  const e = shownEntry(ctx)!;
  if (!s || s.connection !== 'connected') return ctx.status(s?.connection === 'connecting' ? 'connecting' : 'disconnected', s?.statusText || `Connecting to ${e.host}…`);
  const p = s.presentation;
  return ctx.status('connected', p ? `${short(p.id.name, 40)} · ${s.slideIndex === null ? '—' : s.slideIndex + 1}/${p.slides.length}` : nameOf(e, s));
}

// ---- drawing -----------------------------------------------------------------------------------

/** "04:32", or "1:04:32" past an hour; "-00:12" when over. */
export function clock(t: string): string {
  const neg = t.startsWith('-');
  const m = t.replace('-', '').match(/^(\d+):(\d\d):(\d\d)/);
  if (!m) return t;
  const h = Number(m[1]);
  return `${neg ? '-' : ''}${h ? `${h}:` : ''}${m[2]}:${m[3]}`;
}

function slideName(s: Slide | undefined): string {
  if (!s) return '';
  return s.label || s.group || s.text.split('\n')[0] || `Slide ${s.index + 1}`;
}

interface KeyThing {
  item: KeyItem;
  uuid: string | null;
  color: string | null;
  on: boolean;
}

/** The key items resolved on this computer: its own uuid (or null when it lacks the item). */
function resolveItems(ctx: C, c: Computer | null): KeyThing[] {
  return cfg(ctx).keyItems.map((item) => {
    const list = item.kind === 'macro' ? (c?.macros ?? []) : (c?.looks ?? []);
    const hit = list.find((x) => x.id.uuid === item.uuid) ?? list.find((x) => x.id.name === item.name);
    // The live look comes with a uuid of its own, so looks match by name.
    const on = item.kind === 'look' && !!c?.look && !!hit && c.look.name === hit.id.name;
    return { item, uuid: hit?.id.uuid ?? null, color: hit?.color ?? null, on };
  });
}

function paging(count: number, slots: number, page: number): { perPage: number; pages: number; page: number } {
  if (count <= slots) return { perPage: slots, pages: 1, page: 0 };
  const perPage = slots - 1;
  const pages = Math.ceil(count / perPage);
  return { perPage, pages, page: Math.min(Math.max(0, page), pages - 1) };
}

/** Slide text is cut so a long presentation still fits in one UI message (64 KB). */
function slidesFor(slides: Slide[], textMax: number) {
  return slides.slice(0, 600).map((s) => ({ i: s.index, c: s.cue, l: short(s.label, 40), t: short(s.text, textMax), g: short(s.group, 40), k: s.color, e: s.enabled }));
}

export function snapshot(ctx: C) {
  const c = cfg(ctx);
  const e = shownEntry(ctx);
  const s = shown(ctx);
  const pos = s?.position();
  const items = resolveItems(ctx, s);
  const base = {
    type: 'snapshot',
    view: rt?.view ?? 'slides',
    config: c,
    state: ctx.state.value,
    computer: e?.id ?? null,
    computers: c.computers.map((x) => {
      const k = rt?.computers.get(x.id);
      return {
        id: x.id,
        name: nameOf(x, k),
        host: x.host,
        port: x.port,
        label: x.label,
        connection: k?.connection ?? 'disconnected',
        statusText: k?.statusText ?? '',
        streaming: !!k?.streaming,
        version: k?.version ?? null,
        live: k?.presentation ? `${k.presentation.id.name} · ${k.slideIndex === null ? '—' : k.slideIndex + 1}/${k.presentation.slides.length}` : ''
      };
    }),
    ready: !!s?.ready,
    busy: !!s?.busy,
    armed: rt?.armed ? { key: rt.armed.key, what: rt.armed.what } : null,
    presentation: s?.presentation ? { uuid: s.presentation.id.uuid, name: s.presentation.id.name, arrangement: s.presentation.arrangement, count: s.presentation.slides.length } : null,
    slideIndex: s?.slideIndex ?? null,
    current: s?.currentSlide ?? null,
    next: s?.nextSlide ?? null,
    atEnd: !!pos?.atEnd,
    atStart: pos?.atStart ?? true,
    nextItem: pos?.nextItem ? { name: pos.nextItem.id.name, type: pos.nextItem.type } : null,
    activePlaylist: s?.activePlaylist ?? { playlist: null, item: null },
    activeItems: (s?.activeItems ?? []).map((i) => ({ uuid: i.id.uuid, name: i.id.name, index: i.id.index, type: i.type, hidden: i.hidden, presentation: i.presentation, arrangement: i.arrangement, color: i.color })),
    playlists: s?.playlists ?? [],
    timers: (s?.timers ?? []).map((t) => ({ uuid: t.id.uuid, name: t.id.name, kind: t.kind, duration: t.duration, allowsOverrun: t.allowsOverrun, time: t.time, clock: clock(t.time), seconds: t.seconds, state: t.state })),
    macros: (s?.macros ?? []).map((m) => ({ uuid: m.id.uuid, name: m.id.name, color: m.color })),
    looks: (s?.looks ?? []).map((m) => ({ uuid: m.id.uuid, name: m.id.name })),
    look: s?.look?.name ?? null,
    keyItems: items.map((k) => ({ ...k.item, found: !!k.uuid, on: k.on })),
    stageMessage: s?.stageMessage ?? '',
    layers: s?.layers ?? null
  };
  // The slides go last, with as much of their text as fits.
  for (const textMax of [120, 60, 24, 0]) {
    const out = { ...base, slides: s?.presentation ? slidesFor(s.presentation.slides, textMax) : [] };
    if (JSON.stringify(out).length < 60_000 || textMax === 0) return out;
  }
  return base;
}

export const LABEL_MAX = 10;
export const SUBLABEL_MAX = 12;
function fit(f: KeySetParams): KeySetParams {
  return { ...f, ...(f.label !== undefined ? { label: short(f.label, LABEL_MAX) } : {}), ...(f.sublabel !== undefined ? { sublabel: short(f.sublabel, SUBLABEL_MAX) } : {}) };
}

function keyFaces(ctx: C): KeySetParams[] {
  return rawKeyFaces(ctx).map(fit);
}

function rawKeyFaces(ctx: C): KeySetParams[] {
  const L = layout(grid(ctx));
  const c = cfg(ctx);
  const s = shown(ctx);
  const live = !!s?.ready;
  const st = ctx.state.value;
  const armed = rt?.armed?.key ?? -1;
  const faces: KeySetParams[] = [];
  const cmd = (index: number, label: string, sublabel: string, background = DIM, color?: string): KeySetParams => {
    if (!c.allowControls) return { index, label, sublabel: 'VIEW ONLY', background: DIM };
    if (armed === index) return { index, label, sublabel: 'PRESS AGAIN', background: ARMED, color: '#FFE2B0' };
    return { index, label, sublabel, background, ...(color ? { color } : {}) };
  };

  // Macros and looks.
  const items = resolveItems(ctx, s);
  const ip = paging(items.length, L.items.length, st.itemPage);
  L.items.forEach((k, slot) => {
    if (ip.pages > 1 && slot === L.items.length - 1) return faces.push({ index: k, label: 'MORE ▶', sublabel: `page ${ip.page + 1}/${ip.pages}` });
    const it = items[ip.page * ip.perPage + slot];
    if (!it || !live) return faces.push({ index: k });
    if (!it.uuid) return faces.push({ index: k, label: it.item.name, sublabel: 'not here', background: DIM, color: '#8A8F98' });
    const kind = it.item.kind === 'macro' ? 'MACRO' : it.on ? 'LOOK · ON' : 'LOOK';
    faces.push(cmd(k, it.item.name, kind, it.on ? LIVE : DIM, it.on ? ON_LIVE : undefined));
  });

  // Timers.
  const timers = s?.timers ?? [];
  const tp = paging(timers.length, L.timers.length, st.timerPage);
  L.timers.forEach((k, slot) => {
    if (tp.pages > 1 && slot === L.timers.length - 1) return faces.push({ index: k, label: 'TIMERS ▶', sublabel: `page ${tp.page + 1}/${tp.pages}` });
    const t = timers[tp.page * tp.perPage + slot];
    if (!t || !live) return faces.push({ index: k });
    const running = t.state === 'running' || t.state === 'overrunning';
    const over = t.seconds < 0 || t.state === 'overrunning' || t.state === 'overran';
    const f = cmd(k, t.id.name, `${clock(t.time) || '—'}${running ? ' ▶' : ''}`, over ? OVER : running ? RUN : DIM);
    if (!c.allowControls) f.sublabel = clock(t.time) || '—';
    faces.push(f);
  });

  if (L.computer !== null) {
    if (c.computers.length > 1) {
      const e = shownEntry(ctx)!;
      faces.push({ index: L.computer, label: short(nameOf(e, s), 10), sublabel: 'next computer' });
    } else faces.push({ index: L.computer });
  }
  // The rest of the bottom row stays blank.
  for (let k = (L.computer ?? L.clearAll - 1) + 1; k < L.clearAll; k++) faces.push({ index: k });

  if (!live) {
    const e = shownEntry(ctx);
    faces.push({ index: L.clearAll }, { index: L.clearSlide }, { index: L.stage }, { index: L.prev });
    faces.push({ index: L.next, label: 'OFFLINE', sublabel: short(e ? e.host : 'no computer', 12), background: OFF });
    return faces;
  }
  faces.push(cmd(L.clearAll, 'CLEAR ALL', 'every layer', OFF));
  faces.push(cmd(L.clearSlide, 'CLEAR', s!.layers.slide ? 'slide' : 'no slide up', OFF));
  const msg = c.stageMessages[Math.min(st.message, c.stageMessages.length - 1)] ?? '';
  if (s!.stageMessage) faces.push(cmd(L.stage, 'HIDE MSG', s!.stageMessage, LIVE, ON_LIVE));
  else if (msg) faces.push(cmd(L.stage, 'STAGE MSG', msg));
  else faces.push({ index: L.stage, label: 'STAGE MSG', sublabel: 'none saved', background: DIM, color: '#8A8F98' });

  const pos = s!.position();
  const slides = s!.presentation?.slides ?? [];
  const nextName = pos.atEnd ? (pos.nextItem ? pos.nextItem.id.name : 'last slide') : slideName(slides[(pos.index ?? -1) + 1]);
  const where = pos.index === null ? '—' : `${pos.index + 1}/${pos.count}`;
  if (!c.allowControls) {
    faces.push({ index: L.prev, label: '◀ PREV', sublabel: 'VIEW ONLY', background: DIM }, { index: L.next, label: 'NEXT ▶', sublabel: 'VIEW ONLY', background: DIM });
  } else {
    faces.push({ index: L.prev, label: '◀ PREV', sublabel: pos.atStart ? 'first slide' : where, background: DIM });
    faces.push(
      s!.busy
        ? { index: L.next, label: 'NEXT ▶', sublabel: 'sending…', background: DIM }
        : pos.atEnd && !pos.nextItem
          ? { index: L.next, label: 'NEXT ▶', sublabel: 'last slide', background: DIM }
          : { index: L.next, label: 'NEXT ▶', sublabel: nextName, background: LIVE, color: ON_LIVE }
    );
  }
  return faces;
}

export async function draw(ctx: C, clientId?: string): Promise<void> {
  // The screens are drawn even if the keys are refused.
  const keys = clientId || !ctx.keysOwned ? Promise.resolve() : ctx.keys.setMany(keyFaces(ctx));
  await ctx.ui.send(snapshot(ctx), clientId);
  await keys;
}

// ---- operator actions: the only things that change ProPresenter ---------------------------------

function disarm(): void {
  if (!rt?.armed) return;
  clearTimeout(rt.armed.timer);
  rt.armed = null;
}

export function describe(cmd: Command, c: Computer | null): string {
  switch (cmd.action) {
    case 'next':
      return 'Next slide';
    case 'previous':
      return 'Previous slide';
    case 'slide':
      return `Show slide ${cmd.index + 1}${c?.presentation ? ` of ${c.presentation.id.name}` : ''}`;
    case 'item':
      return `Show playlist item ${cmd.item + 1}${cmd.slide ? `, slide ${cmd.slide + 1}` : ''}`;
    case 'clear':
      return cmd.what === 'all' ? 'Clear all' : 'Clear slide';
    case 'stage':
      return `Stage message "${short(cmd.text, 40)}"`;
    case 'stage-hide':
      return 'Hide the stage message';
    case 'timer': {
      const t = c?.timers.find((x) => x.id.uuid === cmd.uuid);
      return `${cmd.op[0].toUpperCase()}${cmd.op.slice(1)} timer ${t?.id.name ?? ''}`.trim();
    }
    case 'countdown': {
      const t = c?.timers.find((x) => x.id.uuid === cmd.uuid);
      return `Set timer ${t?.id.name ?? ''} to ${clock(secondsToTime(cmd.seconds))}`;
    }
    case 'macro':
      return `Macro ${c?.macros.find((m) => m.id.uuid === cmd.uuid)?.id.name ?? ''}`.trim();
    case 'look':
      return `Look ${c?.looks.find((m) => m.id.uuid === cmd.uuid)?.id.name ?? ''}`.trim();
  }
}

async function run(c: Computer, cmd: Command): Promise<void> {
  switch (cmd.action) {
    case 'next':
      return c.next();
    case 'previous':
      return c.previous();
    case 'slide':
      return c.triggerSlide(cmd.index);
    case 'item':
      return c.triggerItem(cmd.playlist, cmd.item, cmd.slide);
    case 'clear':
      return cmd.what === 'all' ? c.clearAll() : c.clear(['slide']);
    case 'stage':
      return c.showStageMessage(cmd.text);
    case 'stage-hide':
      return c.hideStageMessage();
    case 'timer':
      return c.timer(cmd.uuid, cmd.op);
    case 'countdown':
      return c.setCountdown(cmd.uuid, cmd.seconds);
    case 'macro':
      return c.macro(cmd.uuid);
    case 'look':
      return c.lookTrigger(cmd.uuid);
  }
}

/** Sends a command the operator asked for (and confirmed, where it needs it) to one computer. */
async function send(ctx: C, computerId: string | null, cmd: Command, who: string): Promise<boolean> {
  if (!rt) return false;
  if (!cfg(ctx).allowControls) {
    await ctx.notify('This module only reads. Turn on Allow controls in Setup to send commands.', 'warning');
    return false;
  }
  const e = cfg(ctx).computers.find((x) => x.id === computerId) ?? shownEntry(ctx);
  const c = e ? rt.computers.get(e.id) : undefined;
  if (!e || !c?.ready) {
    await ctx.notify('ProPresenter is not answering.', 'warning');
    return false;
  }
  if (c.busy && (cmd.action === 'next' || cmd.action === 'previous')) return false; // a held-down clicker, not two slides
  const what = describe(cmd, c);
  try {
    await run(c, cmd);
    await ctx.log('info', `${nameOf(e, c)}: ${what} (${who})`);
    return true;
  } catch (err) {
    await ctx.notify(`${what}: not sent (${(err as Error).message})`, 'error');
    return false;
  } finally {
    await draw(ctx);
  }
}

/** The command a key sends, or null for keys that only page or switch. */
function commandFor(ctx: C, index: number): Command | null {
  const L = layout(grid(ctx));
  const s = shown(ctx);
  if (!s?.ready) return null;
  const st = ctx.state.value;
  const islot = L.items.indexOf(index);
  if (islot >= 0) {
    const items = resolveItems(ctx, s);
    const ip = paging(items.length, L.items.length, st.itemPage);
    if (ip.pages > 1 && islot === L.items.length - 1) return null;
    const it = items[ip.page * ip.perPage + islot];
    if (!it?.uuid) return null;
    return it.item.kind === 'macro' ? { action: 'macro', uuid: it.uuid } : { action: 'look', uuid: it.uuid };
  }
  const tslot = L.timers.indexOf(index);
  if (tslot >= 0) {
    const tp = paging(s.timers.length, L.timers.length, st.timerPage);
    if (tp.pages > 1 && tslot === L.timers.length - 1) return null;
    const t = s.timers[tp.page * tp.perPage + tslot];
    if (!t) return null;
    const running = t.state === 'running' || t.state === 'overrunning';
    return { action: 'timer', uuid: t.id.uuid, op: running ? 'stop' : 'start' };
  }
  if (index === L.clearAll) return { action: 'clear', what: 'all' };
  if (index === L.clearSlide) return { action: 'clear', what: 'slide' };
  if (index === L.stage) {
    if (s.stageMessage) return { action: 'stage-hide' };
    const msgs = cfg(ctx).stageMessages;
    const text = msgs[Math.min(st.message, msgs.length - 1)];
    return text ? { action: 'stage', text } : null;
  }
  if (index === L.prev) return { action: 'previous' };
  if (index === L.next) return { action: 'next' };
  return null;
}

/** First press arms a command key; a second press of the same key within CONFIRM_MS sends it. */
async function pressCommand(ctx: C, index: number): Promise<void> {
  if (!rt) return;
  const cmd = commandFor(ctx, index);
  if (!cmd) return;
  if (!cfg(ctx).allowControls) {
    disarm();
    await draw(ctx);
    await ctx.notify('This module only reads. Turn on Allow controls in Setup to send commands.', 'warning');
    return;
  }
  const e = shownEntry(ctx)!;
  // PREVIOUS and NEXT act on one press: a second press would make them useless (Zac, 2026-11-28).
  if (cmd.action === 'next' || cmd.action === 'previous') {
    disarm();
    await send(ctx, e.id, cmd, 'the panel keys');
    return;
  }
  const a = rt.armed;
  if (a && a.key === index && a.computer === e.id && JSON.stringify(a.cmd) === JSON.stringify(cmd)) {
    disarm();
    await send(ctx, e.id, cmd, 'the panel keys');
    return;
  }
  disarm();
  const r = rt;
  r.armed = {
    key: index,
    computer: e.id,
    cmd,
    what: describe(cmd, shown(ctx)),
    timer: setTimeout(() => {
      if (rt !== r || r.armed?.key !== index) return;
      r.armed = null;
      quiet(draw(ctx));
    }, CONFIRM_MS)
  };
  await draw(ctx); // the key and the screen say "press again"; nothing is sent yet
}

/** A command from a UI, checked field by field. UIs confirm before sending (except next and previous). */
export function commandOf(m: any): Command | null {
  const s = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length < 200;
  const n = (v: unknown, max = 10_000) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= max;
  switch (m?.action) {
    case 'next':
    case 'previous':
    case 'stage-hide':
      return { action: m.action };
    case 'slide':
      return n(m.index) ? { action: 'slide', index: m.index } : null;
    case 'item':
      return s(m.playlist) && n(m.item) && (m.slide === undefined || n(m.slide)) ? { action: 'item', playlist: m.playlist, item: m.item, ...(m.slide !== undefined ? { slide: m.slide } : {}) } : null;
    case 'clear':
      return m.what === 'all' || m.what === 'slide' ? { action: 'clear', what: m.what } : null;
    case 'stage':
      return typeof m.text === 'string' && m.text.trim() && m.text.length <= MESSAGE_MAX ? { action: 'stage', text: m.text.trim() } : null;
    case 'timer':
      return s(m.uuid) && ['start', 'stop', 'reset'].includes(m.op) ? { action: 'timer', uuid: m.uuid, op: m.op } : null;
    case 'countdown':
      return s(m.uuid) && n(m.seconds, 24 * 3600) && m.seconds > 0 ? { action: 'countdown', uuid: m.uuid, seconds: m.seconds } : null;
    case 'macro':
    case 'look':
      return s(m.uuid) ? { action: m.action, uuid: m.uuid } : null;
  }
  return null;
}

// ---- browsing: reads a UI asks for ----------------------------------------------------------------

/** Thumbnails a UI asks for as slides come into view, one message each (under the 64 KB limit). */
async function sendThumbs(ctx: C, clientId: string, m: any): Promise<void> {
  const e = cfg(ctx).computers.find((x) => x.id === m.computer) ?? shownEntry(ctx);
  const c = e ? rt?.computers.get(e.id) : undefined;
  if (!e || !c?.ready || typeof m.uuid !== 'string' || !Array.isArray(m.cues)) return;
  const quality = [120, 240, 400].includes(m.quality) ? m.quality : 240;
  const cues = m.cues.filter((x: unknown) => Number.isInteger(x) && (x as number) >= 0).slice(0, 48) as number[];
  let i = 0;
  const worker = async () => {
    while (i < cues.length) {
      const cue = cues[i++];
      const url = await c.thumbnail(m.uuid, cue, quality);
      if (!rt) return;
      await ctx.ui.send({ type: 'thumb', computer: e.id, uuid: m.uuid, cue, quality, url }, clientId).catch(() => {});
    }
  };
  await Promise.all([worker(), worker(), worker()]);
}

async function sendItems(ctx: C, clientId: string, m: any): Promise<void> {
  const c = shown(ctx);
  if (!c?.ready || typeof m.uuid !== 'string') return;
  try {
    const items = await c.playlistItems(m.uuid);
    await ctx.ui.send(
      { type: 'items', computer: shownEntry(ctx)!.id, uuid: m.uuid, items: items.slice(0, 300).map((i) => ({ uuid: i.id.uuid, name: i.id.name, index: i.id.index, type: i.type, hidden: i.hidden, presentation: i.presentation, arrangement: i.arrangement, color: i.color })) },
      clientId
    );
  } catch (e) {
    await ctx.ui.send({ type: 'items', uuid: m.uuid, items: [], error: (e as Error).message }, clientId);
  }
}

async function sendSlides(ctx: C, clientId: string, m: any): Promise<void> {
  const c = shown(ctx);
  if (!c?.ready || typeof m.uuid !== 'string') return;
  try {
    const p = await c.presentationById(m.uuid);
    let slides = p ? slidesFor(p.slides, 120) : [];
    if (JSON.stringify(slides).length > 55_000) slides = p ? slidesFor(p.slides, 24) : [];
    await ctx.ui.send({ type: 'slides', computer: shownEntry(ctx)!.id, uuid: m.uuid, name: p?.id.name ?? '', slides }, clientId);
  } catch (e) {
    await ctx.ui.send({ type: 'slides', uuid: m.uuid, name: '', slides: [], error: (e as Error).message }, clientId);
  }
}

// ---- the module's own settings -----------------------------------------------------------------

async function addComputer(ctx: C, m: any): Promise<void> {
  const host = typeof m.host === 'string' ? m.host.trim() : '';
  if (!validAddress(host)) return ctx.notify('That is not an IP address or host name', 'warning');
  const port = m.port === undefined || m.port === '' || m.port === null ? DEFAULT_PORT : Number(m.port);
  if (!validPort(port)) return ctx.notify('Port must be 1 to 65535', 'warning');
  const c = cfg(ctx);
  if (c.computers.some((d) => d.host === host && d.port === port)) return ctx.notify(`${host}:${port} is already in the list`);
  if (c.computers.length >= MAX_COMPUTERS) return ctx.notify(`Up to ${MAX_COMPUTERS} computers`, 'warning');
  const id = randomBytes(4).toString('hex');
  const label = typeof m.label === 'string' ? m.label.trim().slice(0, 40) : '';
  await ctx.setConfig({ ...c, computers: [...c.computers, { id, host, port, label }] });
  if (c.computers.length === 0) await ctx.state.patch({ computer: id });
  await ctx.log('info', `Added ProPresenter ${host}:${port}`);
  sync(ctx);
  await draw(ctx);
}

async function editComputer(ctx: C, m: any): Promise<void> {
  const c = cfg(ctx);
  const e = c.computers.find((d) => d.id === m.id);
  if (!e) return;
  const next = { ...e };
  if (typeof m.label === 'string') next.label = m.label.trim().slice(0, 40);
  if (m.host !== undefined) {
    const h = typeof m.host === 'string' ? m.host.trim() : '';
    if (!validAddress(h)) return ctx.notify('That is not an IP address or host name', 'warning');
    next.host = h;
  }
  if (m.port !== undefined) {
    const p = Number(m.port);
    if (!validPort(p)) return ctx.notify('Port must be 1 to 65535', 'warning');
    next.port = p;
  }
  await ctx.setConfig({ ...c, computers: c.computers.map((d) => (d.id === e.id ? next : d)) });
  sync(ctx);
  await draw(ctx);
}

async function removeComputer(ctx: C, id: unknown): Promise<void> {
  const c = cfg(ctx);
  if (!c.computers.some((d) => d.id === id)) return;
  disarm();
  await ctx.setConfig({ ...c, computers: c.computers.filter((d) => d.id !== id) });
  sync(ctx);
  await draw(ctx);
}

async function selectComputer(ctx: C, id: unknown): Promise<void> {
  if (typeof id !== 'string' || !cfg(ctx).computers.some((d) => d.id === id)) return;
  if (id !== ctx.state.value.computer) disarm();
  await ctx.state.patch({ computer: id, itemPage: 0, timerPage: 0 });
  await reportStatus(ctx);
  await draw(ctx);
}

async function setKeyItems(ctx: C, list: unknown): Promise<void> {
  if (!Array.isArray(list)) return;
  const items = list.map(cleanItem).filter((k): k is KeyItem => !!k).slice(0, MAX_KEY_ITEMS);
  disarm();
  await ctx.setConfig({ ...cfg(ctx), keyItems: items });
  await ctx.state.patch({ itemPage: 0 });
  await draw(ctx);
}

async function setMessages(ctx: C, list: unknown): Promise<void> {
  if (!Array.isArray(list)) return;
  const msgs = list.filter((m): m is string => typeof m === 'string' && m.trim() !== '').map((m) => m.trim().slice(0, MESSAGE_MAX)).slice(0, MAX_MESSAGES);
  disarm();
  await ctx.setConfig({ ...cfg(ctx), stageMessages: msgs });
  if (ctx.state.value.message >= msgs.length) await ctx.state.patch({ message: 0 });
  await draw(ctx);
}

async function setAllow(ctx: C, on: unknown): Promise<void> {
  if (!on) disarm();
  await ctx.setConfig({ ...cfg(ctx), allowControls: !!on });
  await ctx.log('info', on ? 'Allow controls turned on' : 'Allow controls turned off');
  await draw(ctx);
}

async function setView(ctx: C, view: unknown, fromUi = false): Promise<void> {
  if (!rt || !VIEWS.includes(view as View)) return;
  rt.view = view as View;
  if (fromUi) {
    // Moves the strip highlight when the UI changed page itself; older hosts lack strip.select.
    const strip = ctx.strip as typeof ctx.strip & { select?(id: string): Promise<void> };
    quiet(strip.select?.(view as string) ?? Promise.resolve());
  }
  await draw(ctx);
}

async function clampPages(ctx: C): Promise<void> {
  const L = layout(grid(ctx));
  const s = shown(ctx);
  const st = ctx.state.value;
  const ip = paging(cfg(ctx).keyItems.length, L.items.length, st.itemPage);
  const tp = paging(s?.timers.length ?? 0, L.timers.length, st.timerPage);
  if (ip.page !== st.itemPage || tp.page !== st.timerPage) await ctx.state.patch({ itemPage: ip.page, timerPage: tp.page });
}

export default defineModule<State, Config>({
  // The panel UI fills a taller screen too (1824×1080 on a 16:9 one). Controllers before 0.22.0 ignore it.
  fullPanel: true,
  // Every key of a larger deck: more macros, looks and timers. Older controllers ignore this and send 15 keys.
  fullDeck: true,

  // The deck changed size: an armed key may have moved and the pages changed.
  async deck(ctx) {
    if (!rt) return;
    disarm();
    await clampPages(ctx);
    await ctx.keys.clear();
    await draw(ctx);
  },

  async start(ctx) {
    if (rt) for (const c of rt.computers.values()) c.stop();
    rt = { computers: new Map(), view: 'slides', armed: null, drawTimer: null };
    await ctx.state.init({ computer: '', itemPage: 0, timerPage: 0, message: 0 });
    await ctx.strip.set([
      { id: 'slides', label: 'Slides', icon: 'assets/slides.svg' },
      { id: 'playlist', label: 'Playlist', icon: 'assets/playlist.svg' },
      { id: 'timers', label: 'Timers', icon: 'assets/timers.svg' },
      { id: 'stage', label: 'Stage', icon: 'assets/stage.svg' },
      { id: 'setup', label: 'Setup', icon: 'assets/setup.svg' }
    ]);
    sync(ctx); // reads only: nothing is sent on start, whatever the reason
    await reportStatus(ctx);
    await draw(ctx);
  },

  stop() {
    if (!rt) return;
    if (rt.drawTimer) clearTimeout(rt.drawTimer);
    disarm();
    for (const c of rt.computers.values()) {
      c.removeAllListeners();
      c.stop();
    }
    rt = null;
  },

  async keysOwned(ctx, owned) {
    if (!owned) disarm();
    else await draw(ctx);
  },

  async key(ctx, { index, action }) {
    if (action !== 'down' || !rt) return;
    const L = layout(grid(ctx));
    const s = shown(ctx);
    const st = ctx.state.value;
    const islot = L.items.indexOf(index);
    if (islot >= 0) {
      const ip = paging(cfg(ctx).keyItems.length, L.items.length, st.itemPage);
      if (ip.pages > 1 && islot === L.items.length - 1) {
        disarm();
        await ctx.state.patch({ itemPage: (ip.page + 1) % ip.pages });
        return draw(ctx);
      }
    }
    const tslot = L.timers.indexOf(index);
    if (tslot >= 0) {
      const tp = paging(s?.timers.length ?? 0, L.timers.length, st.timerPage);
      if (tp.pages > 1 && tslot === L.timers.length - 1) {
        disarm();
        await ctx.state.patch({ timerPage: (tp.page + 1) % tp.pages });
        return draw(ctx);
      }
    }
    if (L.computer !== null && index === L.computer) {
      const list = cfg(ctx).computers;
      if (list.length < 2) return;
      const i = list.findIndex((c) => c.id === shownEntry(ctx)?.id);
      return selectComputer(ctx, list[(i + 1) % list.length].id);
    }
    await pressCommand(ctx, index);
  },

  async strip(ctx, id) {
    await setView(ctx, id);
  },

  async client(ctx, { clientId, action }) {
    if (action === 'connect') await draw(ctx, clientId);
  },

  async ui(ctx, { clientId, message: m }) {
    if (!rt || typeof m !== 'object' || m === null) return;
    switch (m.type) {
      case 'hello':
        return draw(ctx, clientId);
      case 'view':
        return setView(ctx, m.view, true);
      case 'computer':
        return selectComputer(ctx, m.id);
      case 'control': {
        const cmd = commandOf(m.cmd);
        if (!cmd) return;
        disarm();
        await send(ctx, typeof m.computer === 'string' ? m.computer : null, cmd, m.from === 'web' ? 'the web view' : 'the panel');
        return;
      }
      case 'thumbs':
        return sendThumbs(ctx, clientId, m);
      case 'items':
        return sendItems(ctx, clientId, m);
      case 'slides':
        return sendSlides(ctx, clientId, m);
      case 'pick-message': {
        const i = Number(m.index);
        if (!Number.isInteger(i) || i < 0 || i >= cfg(ctx).stageMessages.length) return;
        disarm();
        await ctx.state.patch({ message: i });
        return draw(ctx);
      }
      case 'add':
        return serial(() => addComputer(ctx, m));
      case 'edit':
        return serial(() => editComputer(ctx, m));
      case 'remove':
        return serial(() => removeComputer(ctx, m.id));
      case 'key-items':
        return serial(() => setKeyItems(ctx, m.items));
      case 'messages':
        return serial(() => setMessages(ctx, m.messages));
      case 'allow':
        return serial(() => setAllow(ctx, m.on));
      case 'reconnect':
        for (const c of rt.computers.values()) c.refresh();
        return;
    }
  }
});


