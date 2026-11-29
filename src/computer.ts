// One ProPresenter computer: reads everything the panel shows, follows changes over the status stream
// (or by polling when the stream won't open), and sends commands when the module asks.
//
// Starting and reconnecting only read. Commands are separate methods that the module calls only for an
// operator's action with Allow controls on.

import { EventEmitter } from 'node:events';
import { ProClient, ProError, type StreamUpdate } from './pro/client.js';
import {
  LAYER_NAMES,
  readActivePlaylist,
  readArrangementUuid,
  readId,
  readIdOrNull,
  readLayers,
  readNamedList,
  readPlaylistItems,
  readPlaylists,
  readPresentation,
  readSlideIndex,
  readStatusSlide,
  readTimers,
  readTimersCurrent,
  readVersion,
  timeToSeconds,
  type ActivePlaylist,
  type Layers,
  type LayerName,
  type Named,
  type PlaylistItem,
  type PlaylistNode,
  type Presentation,
  type ProId,
  type Timer,
  type Version
} from './pro/model.js';

export type Connection = 'connecting' | 'connected' | 'disconnected';

/** What the status stream follows. ProPresenter sends the whole new value for each on every change. */
export const STREAM_ENDPOINTS = [
  'presentation/active',
  'presentation/slide_index',
  'status/slide',
  'playlist/active',
  'timers',
  'timers/current',
  'look/current',
  'looks',
  'macros',
  'stage/message',
  'status/layers'
];

export interface ComputerOptions {
  /** How often to read when the status stream is not open, and to check that ProPresenter still answers. */
  pollMs?: number;
  timeoutMs?: number;
}

interface Cached<T> {
  at: number;
  value: T;
}

const LIST_TTL = 10_000;
const THUMB_CACHE = 240;

export class Computer extends EventEmitter {
  readonly client: ProClient;
  connection: Connection = 'connecting';
  statusText = '';
  version: Version | null = null;
  streaming = false;

  presentation: Presentation | null = null;
  slideIndex: number | null = null;
  currentSlide: { text: string; notes: string } | null = null;
  nextSlide: { text: string; notes: string } | null = null;
  activePlaylist: ActivePlaylist = { playlist: null, item: null };
  /** The active playlist's items, for NEXT at the end of a presentation. */
  activeItems: PlaylistItem[] = [];
  playlists: PlaylistNode[] = [];
  timers: Timer[] = [];
  macros: Named[] = [];
  looks: Named[] = [];
  look: ProId | null = null;
  stageMessage = '';
  layers: Layers = readLayers({});
  /** A command is on its way: keys wait for the answer. */
  busy = false;

  private pollMs: number;
  private stopped = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private closeStream: (() => void) | null = null;
  private failures = 0;
  private items = new Map<string, Cached<PlaylistItem[]>>();
  private presentations = new Map<string, Cached<Presentation>>();
  private thumbs = new Map<string, string>();
  private thumbLoads = new Map<string, Promise<string | null>>();
  private arrangement = '';
  private changeQueued = false;

  constructor(
    readonly host: string,
    readonly port: number,
    opts: ComputerOptions = {}
  ) {
    super();
    this.pollMs = opts.pollMs ?? 1000;
    this.client = new ProClient(host, port, opts.timeoutMs ?? 3000);
  }

  get ready(): boolean {
    return this.connection === 'connected';
  }

  start(): void {
    this.stopped = false;
    this.setConnection('connecting', `Connecting to ${this.host}:${this.port}…`);
    void this.cycle();
  }

  stop(): void {
    this.stopped = true;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    this.closeStream?.();
    this.closeStream = null;
    this.streaming = false;
  }

  /** Reads everything again now (Reconnect). */
  refresh(): void {
    if (this.stopped) return;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.closeStream?.();
    this.closeStream = null;
    this.streaming = false;
    void this.cycle();
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => void this.cycle(), ms);
  }

  private changed(): void {
    // Several updates often arrive together (a slide change sends three); one redraw for them.
    if (this.changeQueued) return;
    this.changeQueued = true;
    setImmediate(() => {
      this.changeQueued = false;
      if (!this.stopped) this.emit('change');
    });
  }

  private setConnection(c: Connection, text: string): void {
    if (this.connection === c && this.statusText === text) return;
    this.connection = c;
    this.statusText = text;
    this.emit('status', c, text);
    this.changed();
  }

  /** One pass: a full read when the stream is closed, a check that ProPresenter answers when it is open. */
  private async cycle(): Promise<void> {
    if (this.stopped) return;
    try {
      if (this.streaming) {
        await this.client.get('/version');
      } else {
        await this.readAll();
        if (!this.stopped && !this.closeStream) this.openStream();
      }
      this.failures = 0;
      if (!this.stopped) this.setConnection('connected', this.version?.host || 'Connected');
      this.schedule(this.streaming ? Math.max(this.pollMs, 5000) : this.pollMs);
    } catch (e) {
      if (this.stopped) return;
      this.failures++;
      // One missed answer is not a lost computer; two are.
      if (this.failures >= 2 || this.connection !== 'connected') {
        this.closeStream?.();
        this.closeStream = null;
        this.streaming = false;
        this.setConnection('disconnected', `${this.host}: ${(e as Error).message}`);
      }
      this.schedule(Math.min(10_000, this.pollMs * 2 ** Math.min(this.failures, 3)));
    }
  }

  private async readAll(): Promise<void> {
    this.version = readVersion(await this.client.get('/version'));
    // The rest is read in parallel; an endpoint an older ProPresenter lacks just stays empty.
    const opt = (p: string) => this.client.get(p).catch((e) => (e instanceof ProError && e.status ? undefined : Promise.reject(e)));
    const [active, idx, slide, playlist, timers, current, macros, looks, look, stage, layers, playlists] = await Promise.all([
      opt('/v1/presentation/active'),
      opt('/v1/presentation/slide_index'),
      opt('/v1/status/slide'),
      opt('/v1/playlist/active'),
      opt('/v1/timers'),
      opt('/v1/timers/current'),
      opt('/v1/macros'),
      opt('/v1/looks'),
      opt('/v1/look/current'),
      opt('/v1/stage/message'),
      opt('/v1/status/layers'),
      opt('/v1/playlists')
    ]);
    if (playlist !== undefined) await this.onActivePlaylist(playlist);
    if (active !== undefined) this.onPresentation(active);
    if (idx !== undefined) this.onSlideIndex(idx);
    if (slide !== undefined) this.onStatusSlide(slide);
    if (timers !== undefined) this.onTimers(timers);
    if (current !== undefined) this.onTimersCurrent(current);
    if (macros !== undefined) this.macros = readNamedList(macros);
    if (looks !== undefined) this.looks = readNamedList(looks);
    if (look !== undefined) this.look = readIdOrNull((look as any)?.id);
    if (stage !== undefined) this.stageMessage = typeof stage === 'string' ? stage : '';
    if (layers !== undefined) this.layers = readLayers(layers);
    if (playlists !== undefined) this.playlists = readPlaylists(playlists);
    this.changed();
  }

  private openStream(): void {
    this.closeStream = this.client.stream(
      STREAM_ENDPOINTS,
      (u) => this.onUpdate(u),
      () => {
        this.streaming = true;
        this.changed();
      },
      () => {
        // Back to polling until the next cycle opens it again.
        this.closeStream = null;
        this.streaming = false;
        this.schedule(this.pollMs);
      }
    );
  }

  private onUpdate(u: StreamUpdate): void {
    switch (u.url) {
      case 'presentation/active':
        // The arrangement comes from the playlist item; read it before laying the slides out.
        void this.client
          .get('/v1/playlist/active')
          .then((p) => this.onActivePlaylist(p))
          .catch(() => {})
          .then(() => {
            this.onPresentation(u.data);
            this.changed();
          });
        return;
      case 'presentation/slide_index':
        this.onSlideIndex(u.data);
        break;
      case 'status/slide':
        this.onStatusSlide(u.data);
        break;
      case 'playlist/active':
        void this.onActivePlaylist(u.data).then(() => this.changed());
        return;
      case 'timers':
        this.onTimers(u.data);
        break;
      case 'timers/current':
        this.onTimersCurrent(u.data);
        break;
      case 'look/current':
        this.look = readIdOrNull((u.data as any)?.id);
        break;
      case 'looks':
        this.looks = readNamedList(u.data);
        break;
      case 'macros':
        this.macros = readNamedList(u.data);
        break;
      case 'stage/message':
        this.stageMessage = typeof u.data === 'string' ? u.data : '';
        break;
      case 'status/layers':
        this.layers = readLayers(u.data);
        break;
      default:
        return;
    }
    this.changed();
  }

  private onPresentation(v: unknown): void {
    const p = readPresentation(v, this.arrangement || undefined);
    if (p?.id.uuid !== this.presentation?.id.uuid) this.slideIndex = null;
    this.presentation = p;
    if (p) this.presentations.set(p.id.uuid, { at: Date.now(), value: p });
  }

  private onSlideIndex(v: unknown): void {
    const s = readSlideIndex(v);
    if (!s) {
      this.slideIndex = null;
      return;
    }
    // A slide index for another presentation means the active one changed: read it.
    if (s.presentation?.uuid && s.presentation.uuid !== this.presentation?.id.uuid && !this.stopped) {
      void this.client
        .get('/v1/presentation/active')
        .then((a) => {
          this.onPresentation(a);
          this.slideIndex = s.index;
          this.changed();
        })
        .catch(() => {});
    }
    this.slideIndex = s.index;
  }

  private onStatusSlide(v: unknown): void {
    const s = readStatusSlide(v);
    this.currentSlide = s.current;
    this.nextSlide = s.next;
  }

  private async onActivePlaylist(v: unknown): Promise<void> {
    this.activePlaylist = readActivePlaylist(v);
    this.arrangement = readArrangementUuid(v);
    const pl = this.activePlaylist.playlist?.uuid;
    this.activeItems = pl ? await this.playlistItems(pl, true).catch(() => []) : [];
  }

  private onTimers(v: unknown): void {
    const old = new Map(this.timers.map((t) => [t.id.uuid, t]));
    this.timers = readTimers(v).map((t) => {
      const o = old.get(t.id.uuid);
      return o ? { ...t, time: o.time, seconds: o.seconds, state: o.state } : t;
    });
  }

  private onTimersCurrent(v: unknown): void {
    const now = new Map(readTimersCurrent(v).map((t) => [t.id.uuid, t]));
    for (const t of this.timers) {
      const n = now.get(t.id.uuid);
      if (!n) continue;
      t.time = n.time;
      t.seconds = timeToSeconds(n.time);
      t.state = n.state;
    }
    // Timers ProPresenter has but /v1/timers did not list yet (an older version, or a new one).
    for (const [uuid, n] of now) {
      if (this.timers.some((t) => t.id.uuid === uuid)) continue;
      this.timers.push({ id: n.id, kind: 'unknown', duration: null, allowsOverrun: false, time: n.time, seconds: timeToSeconds(n.time), state: n.state });
    }
  }

  // ---- reads on request (browsing) -------------------------------------------------------------

  async playlistItems(uuid: string, fresh = false): Promise<PlaylistItem[]> {
    const c = this.items.get(uuid);
    if (c && !fresh && Date.now() - c.at < LIST_TTL) return c.value;
    const v = readPlaylistItems(await this.client.get(`/v1/playlist/${encodeURIComponent(uuid)}`));
    this.items.set(uuid, { at: Date.now(), value: v });
    return v;
  }

  async presentationById(uuid: string): Promise<Presentation | null> {
    if (this.presentation?.id.uuid === uuid) return this.presentation;
    const c = this.presentations.get(uuid);
    if (c && Date.now() - c.at < LIST_TTL) return c.value;
    const p = readPresentation(await this.client.get(`/v1/presentation/${encodeURIComponent(uuid)}`));
    if (p) this.presentations.set(uuid, { at: Date.now(), value: p });
    return p;
  }

  /** A slide's thumbnail as a data URL, or null when ProPresenter has none. Kept for the session. */
  thumbnail(uuid: string, cue: number, quality: number): Promise<string | null> {
    const key = `${uuid}/${cue}/${quality}`;
    const hit = this.thumbs.get(key);
    if (hit) return Promise.resolve(hit);
    const loading = this.thumbLoads.get(key);
    if (loading) return loading;
    const p = this.client
      .image(`/v1/presentation/${encodeURIComponent(uuid)}/thumbnail/${cue}?quality=${quality}`, 46_000)
      .then(({ type, data }) => {
        const url = `data:${type};base64,${data.toString('base64')}`;
        this.thumbs.set(key, url);
        // Oldest out first.
        while (this.thumbs.size > THUMB_CACHE) this.thumbs.delete(this.thumbs.keys().next().value!);
        return url;
      })
      .catch(() => null)
      .finally(() => this.thumbLoads.delete(key));
    this.thumbLoads.set(key, p);
    return p;
  }

  /** Where the live slide is: the presentation's slide count and what NEXT and PREVIOUS will do. */
  position(): { index: number | null; count: number; atEnd: boolean; atStart: boolean; nextItem: PlaylistItem | null } {
    const count = this.presentation?.slides.length ?? 0;
    const index = this.slideIndex;
    const atEnd = index !== null && count > 0 && index >= count - 1;
    const atStart = index === null || index <= 0;
    return { index, count, atEnd, atStart, nextItem: atEnd ? this.nextItem() : null };
  }

  /** The playlist item after the live one, skipping headers and hidden items. */
  nextItem(): PlaylistItem | null {
    const cur = this.activePlaylist.item;
    if (!cur) return null;
    const i = this.activeItems.findIndex((x) => x.id.uuid === cur.uuid);
    if (i < 0) return null;
    return this.activeItems.slice(i + 1).find((x) => x.type !== 'header' && !x.hidden) ?? null;
  }

  // ---- commands: only for an operator's action -----------------------------------------------------

  private async command(fn: () => Promise<void>): Promise<void> {
    if (!this.ready) throw new Error('not connected');
    this.busy = true;
    this.changed();
    try {
      await fn();
    } finally {
      this.busy = false;
      // Without the stream nothing tells us what changed: read again now.
      if (!this.streaming && !this.stopped) this.readAll().catch(() => {});
      this.changed();
    }
  }

  /** Next slide of the live presentation; at its last slide, the next item in its playlist. */
  next(): Promise<void> {
    return this.command(async () => {
      const pos = this.position();
      if (pos.atEnd && pos.nextItem && this.activePlaylist.playlist) {
        await this.client.send(`/v1/playlist/${encodeURIComponent(this.activePlaylist.playlist.uuid)}/next/trigger`);
      } else await this.client.send('/v1/presentation/active/next/trigger');
    });
  }

  previous(): Promise<void> {
    return this.command(() => this.client.send('/v1/presentation/active/previous/trigger'));
  }

  /** A slide of the live presentation, by its position as it plays. */
  triggerSlide(index: number): Promise<void> {
    return this.command(() => this.client.send(`/v1/presentation/active/${index}/trigger`));
  }

  /** A playlist item, from its first slide, or one slide of it. */
  triggerItem(playlist: string, item: number, slide?: number): Promise<void> {
    const path = `/v1/playlist/${encodeURIComponent(playlist)}/${item}${slide === undefined ? '' : `/${slide}`}/trigger`;
    return this.command(() => this.client.send(path));
  }

  clear(layers: readonly LayerName[]): Promise<void> {
    return this.command(async () => {
      for (const l of layers) await this.client.send(`/v1/clear/layer/${l}`);
    });
  }

  clearAll(): Promise<void> {
    return this.clear(LAYER_NAMES);
  }

  showStageMessage(text: string): Promise<void> {
    return this.command(() => this.client.send('/v1/stage/message', 'PUT', text));
  }

  hideStageMessage(): Promise<void> {
    return this.command(() => this.client.send('/v1/stage/message', 'DELETE'));
  }

  timer(uuid: string, op: 'start' | 'stop' | 'reset'): Promise<void> {
    return this.command(() => this.client.send(`/v1/timer/${encodeURIComponent(uuid)}/${op}`));
  }

  /** Makes a timer a countdown of this many seconds, keeping its name and overrun setting. */
  setCountdown(uuid: string, seconds: number): Promise<void> {
    const t = this.timers.find((x) => x.id.uuid === uuid);
    const body = { id: { ...(t ? { name: t.id.name } : {}) }, allows_overrun: t?.allowsOverrun ?? false, countdown: { duration: seconds } };
    return this.command(() => this.client.send(`/v1/timer/${encodeURIComponent(uuid)}`, 'PUT', body));
  }

  macro(uuid: string): Promise<void> {
    return this.command(() => this.client.send(`/v1/macro/${encodeURIComponent(uuid)}/trigger`));
  }

  lookTrigger(uuid: string): Promise<void> {
    return this.command(() => this.client.send(`/v1/look/${encodeURIComponent(uuid)}/trigger`));
  }
}


