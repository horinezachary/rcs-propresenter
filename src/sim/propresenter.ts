// A simulated ProPresenter 7 network API, for development and tests. It serves the endpoints the module
// reads (and a few more it ignores), keeps the status stream open and pushes changes the way
// ProPresenter does, ticks running timers, and draws slide thumbnails as SVG pictures. Every command
// is recorded in `commands`, so tests can check that starting or reconnecting sent none.
//
// Only shapes the module reads are modelled. ProPresenter itself sends much more (sizes, media, actions).

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';

export interface SimCommand {
  method: string;
  path: string;
  body?: unknown;
}

interface SimId {
  uuid: string;
  name: string;
  index: number;
}

interface SimGroup {
  uuid: string;
  name: string;
  color: [number, number, number];
  slides: { text: string; label?: string; notes?: string }[];
}

interface SimPresentation {
  id: SimId;
  groups: SimGroup[];
  arrangements: { id: SimId; groups: string[] }[];
  arrangement?: string;
}

interface SimItem {
  id: SimId;
  type: 'presentation' | 'header' | 'media';
  presentation?: string;
  arrangement?: string;
  color?: [number, number, number];
  hidden?: boolean;
}

interface SimPlaylist {
  id: SimId;
  type: 'playlist' | 'group';
  items: SimItem[];
  children: SimPlaylist[];
}

interface SimTimer {
  id: SimId;
  kind: 'countdown' | 'elapsed' | 'countdown_to_time';
  duration: number;
  allowsOverrun: boolean;
  /** Seconds left (countdown) or gone (elapsed). */
  value: number;
  state: 'running' | 'stopped' | 'overrunning' | 'overran' | 'complete';
}

const id = (name: string, index: number): SimId => ({ uuid: randomUUID().toUpperCase(), name, index });

const VERSE: [number, number, number] = [0.2, 0.45, 0.85];
const CHORUS: [number, number, number] = [0.85, 0.3, 0.3];
const BRIDGE: [number, number, number] = [0.55, 0.3, 0.8];
const PLAIN: [number, number, number] = [0.4, 0.4, 0.45];
const TAG: [number, number, number] = [0.15, 0.65, 0.45];

function group(name: string, color: [number, number, number], slides: (string | { text: string; label?: string; notes?: string })[]): SimGroup {
  return { uuid: randomUUID().toUpperCase(), name, color, slides: slides.map((s) => (typeof s === 'string' ? { text: s } : s)) };
}

function presentation(name: string, index: number, groups: SimGroup[], arrangements: { name: string; order: string[] }[] = []): SimPresentation {
  const p: SimPresentation = { id: id(name, index), groups, arrangements: [] };
  arrangements.forEach((a, i) => {
    p.arrangements.push({ id: id(a.name, i), groups: a.order.map((n) => groups.find((g) => g.name === n)!.uuid) });
  });
  if (p.arrangements[0]) p.arrangement = p.arrangements[0].id.uuid;
  return p;
}

export class SimProPresenter {
  readonly commands: SimCommand[] = [];
  readonly reads: string[] = [];
  /** Stop answering, as if the computer went away. */
  silent = false;
  /** Refuse the status stream (404), as older versions do. */
  noStream = false;

  readonly presentations: SimPresentation[] = [];
  readonly playlists: SimPlaylist[] = [];
  readonly timers: SimTimer[] = [];
  readonly macros: SimId[] = [];
  readonly looks: SimId[] = [];
  look: SimId;
  stageMessage = '';
  layers = { video_input: false, media: false, slide: true, announcements: false, props: false, messages: false, audio: true };

  /** The live presentation and slide (position as it plays), and the item it came from. */
  active: { presentation: SimPresentation; slide: number; playlist: SimPlaylist | null; item: number } | null = null;

  private server = http.createServer((req, res) => void this.handle(req, res));
  private streams = new Set<{ res: http.ServerResponse; urls: Set<string> }>();
  private tick: NodeJS.Timeout | null = null;

  constructor() {
    const welcome = presentation('Welcome', 0, [
      group('Welcome', PLAIN, [{ text: 'Welcome!\nWe are glad you are here', label: 'Welcome', notes: 'Smile. Pause for latecomers.' }, 'Connect card\nScan the code on your seat', 'Kids check-in\nRooms 4 and 5', 'Service starts in a moment'])
    ]);
    const grace = presentation(
      'Amazing Grace',
      1,
      [
        group('Verse 1', VERSE, ['Amazing grace how sweet the sound\nThat saved a wretch like me', 'I once was lost but now am found\nWas blind but now I see']),
        group('Verse 2', VERSE, ["'Twas grace that taught my heart to fear\nAnd grace my fears relieved", 'How precious did that grace appear\nThe hour I first believed']),
        group('Chorus', CHORUS, ['My chains are gone\nI have been set free', 'My God my Saviour has ransomed me']),
        group('Verse 3', VERSE, ['The earth shall soon dissolve like snow\nThe sun forbear to shine']),
        group('Tag', TAG, ['Amazing grace'])
      ],
      [{ name: 'Sunday', order: ['Verse 1', 'Verse 2', 'Chorus', 'Verse 3', 'Chorus', 'Tag'] }]
    );
    const great = presentation('How Great Is Our God', 2, [
      group('Verse 1', VERSE, ['The splendour of a King\nClothed in majesty', 'Let all the earth rejoice\nAll the earth rejoice']),
      group('Chorus', CHORUS, ['How great is our God\nSing with me', 'How great is our God\nAll will see', 'How great, how great is our God']),
      group('Bridge', BRIDGE, ['Name above all names\nWorthy of all praise'])
    ]);
    const news = presentation('Announcements', 3, [
      group('Announcements', PLAIN, ['Youth night\nFriday 7 PM', 'Food bank\nDrop-off in the lobby', 'Volunteer training\nSaturday 10 AM', 'Small groups\nSign up online', 'Baptisms\nNext month', 'Thank you for coming'])
    ]);
    const sermon = presentation('Sermon: Hope', 4, [
      group('Title', PLAIN, ['Hope\nPart 3 of 5']),
      group('Points', TAG, ['1. Hope looks forward', '2. Hope holds on', '3. Hope acts now']),
      group('Scripture', VERSE, ['Romans 15:13', 'Hebrews 6:19', 'Lamentations 3:22-23']),
      group('Close', PLAIN, ['Next week: Part 4'])
    ]);
    this.presentations.push(welcome, grace, great, news, sermon);

    const sunday: SimPlaylist = {
      id: id('Sunday Service', 0),
      type: 'playlist',
      children: [],
      items: [
        { id: id('Pre-service', 0), type: 'header', color: [0.9, 0.6, 0.1] },
        { id: id('Welcome', 1), type: 'presentation', presentation: welcome.id.uuid },
        { id: id('Countdown video', 2), type: 'media' },
        { id: id('Worship', 3), type: 'header', color: [0.2, 0.5, 0.9] },
        { id: id('Amazing Grace', 4), type: 'presentation', presentation: grace.id.uuid, arrangement: grace.arrangements[0].id.uuid },
        { id: id('How Great Is Our God', 5), type: 'presentation', presentation: great.id.uuid },
        { id: id('Message', 6), type: 'header', color: [0.5, 0.8, 0.3] },
        { id: id('Announcements', 7), type: 'presentation', presentation: news.id.uuid },
        { id: id('Sermon: Hope', 8), type: 'presentation', presentation: sermon.id.uuid }
      ]
    };
    const midweek: SimPlaylist = {
      id: id('Midweek', 1),
      type: 'playlist',
      children: [],
      items: [
        { id: id('Welcome', 0), type: 'presentation', presentation: welcome.id.uuid },
        { id: id('How Great Is Our God', 1), type: 'presentation', presentation: great.id.uuid }
      ]
    };
    const last: SimPlaylist = { id: id('Last week', 0), type: 'playlist', children: [], items: [{ id: id('Announcements', 0), type: 'presentation', presentation: news.id.uuid }] };
    this.playlists.push(sunday, midweek, { id: id('Archive', 2), type: 'group', items: [], children: [last] });

    const timer = (name: string, i: number, kind: SimTimer['kind'], duration: number, state: SimTimer['state'] = 'stopped', value = duration): SimTimer => ({
      id: id(name, i),
      kind,
      duration,
      allowsOverrun: kind === 'countdown',
      value,
      state
    });
    this.timers.push(
      timer('Service', 0, 'countdown', 300, 'running', 272),
      timer('Sermon', 1, 'countdown', 1800),
      timer('Walk-in', 2, 'countdown', 600),
      timer('Run time', 3, 'elapsed', 0, 'running', 1325),
      timer('Doors', 4, 'countdown_to_time', 0),
      timer('Offering', 5, 'countdown', 240)
    );
    ['Walk-in', 'Worship', 'Message', 'Offering', 'Outro', 'All black'].forEach((n, i) => this.macros.push(id(n, i)));
    ['Default', 'Live stream', 'Lyrics only'].forEach((n, i) => this.looks.push(id(n, i)));
    this.look = this.looks[0];
    this.active = { presentation: grace, slide: 2, playlist: sunday, item: 4 };
  }

  async listen(port = 0, host = '127.0.0.1'): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, () => resolve());
    });
    this.tick = setInterval(() => this.advanceTimers(1), 1000);
    return (this.server.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    if (this.tick) clearInterval(this.tick);
    for (const s of this.streams) s.res.destroy();
    this.streams.clear();
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  /** Drops every open status stream, as a network blip would. */
  dropStreams(): void {
    for (const s of this.streams) s.res.destroy();
    this.streams.clear();
  }

  // ---- the model as ProPresenter answers ----------------------------------------------------------

  private color([r, g, b]: [number, number, number]) {
    return { red: r, green: g, blue: b, alpha: 1 };
  }

  presentationJson(p: SimPresentation) {
    return {
      presentation: {
        id: p.id,
        groups: p.groups.map((g) => ({
          uuid: g.uuid,
          name: g.name,
          color: this.color(g.color),
          slides: g.slides.map((s) => ({ enabled: true, notes: s.notes ?? '', text: s.text, label: s.label ?? '', size: { width: 1920, height: 1080 } }))
        })),
        arrangements: p.arrangements,
        current_arrangement: p.arrangement ?? '',
        has_timeline: false,
        presentation_path: `/Users/sim/Documents/ProPresenter/Libraries/Default/${p.id.name}.pro`,
        destination: 'presentation'
      }
    };
  }

  /** Slides in the order they play: the item's arrangement, else the presentation's, else Master. */
  order(p: SimPresentation, arrangement?: string): { group: SimGroup; slide: number; cue: number }[] {
    const cues = new Map<string, number>();
    let c = 0;
    for (const g of p.groups) {
      cues.set(g.uuid, c);
      c += g.slides.length;
    }
    const a = p.arrangements.find((x) => x.id.uuid === (arrangement ?? p.arrangement));
    const groups = a ? a.groups.map((u) => p.groups.find((g) => g.uuid === u)!) : p.groups;
    return groups.flatMap((g) => g.slides.map((_, i) => ({ group: g, slide: i, cue: cues.get(g.uuid)! + i })));
  }

  private activeOrder() {
    if (!this.active) return [];
    const item = this.active.playlist?.items[this.active.item];
    return this.order(this.active.presentation, item?.arrangement);
  }

  private slideIndexJson() {
    if (!this.active) return { presentation_index: null };
    return { presentation_index: { index: this.active.slide, presentation_id: this.active.presentation.id } };
  }

  private statusSlideJson() {
    const order = this.activeOrder();
    const at = (i: number) => {
      const o = order[i];
      if (!o || !this.layers.slide) return null;
      const s = o.group.slides[o.slide];
      return { text: s.text, notes: s.notes ?? '', uuid: `${this.active!.presentation.id.uuid}-${o.cue}` };
    };
    const i = this.active?.slide ?? -1;
    return { current: at(i), next: at(i + 1) };
  }

  private activePlaylistJson() {
    const a = this.active;
    const item = a?.playlist?.items[a.item];
    return {
      presentation: a?.playlist
        ? {
            playlist: a.playlist.id,
            item: item ? { ...item.id } : null,
            playlist_item: item ? { id: item.id, type: item.type, presentation_info: { presentation_uuid: item.presentation ?? '', arrangement_uuid: item.arrangement ?? '' } } : null
          }
        : null,
      announcements: null
    };
  }

  private playlistsJson(list = this.playlists): unknown[] {
    return list.map((p) => ({ id: p.id, field_type: p.type, children: p.type === 'group' ? this.playlistsJson(p.children) : [] }));
  }

  private findPlaylist(key: string, list = this.playlists): SimPlaylist | null {
    for (const p of list) {
      if (p.id.uuid === key || p.id.name === key) return p;
      const c = this.findPlaylist(key, p.children);
      if (c) return c;
    }
    return null;
  }

  private playlistJson(p: SimPlaylist) {
    return {
      id: p.id,
      items: p.items.map((i) => ({
        id: i.id,
        type: i.type,
        is_hidden: !!i.hidden,
        is_pco: false,
        ...(i.color ? { header_color: this.color(i.color) } : {}),
        ...(i.type === 'presentation' ? { presentation_info: { presentation_uuid: i.presentation, arrangement_name: this.arrangementName(i), arrangement_uuid: i.arrangement ?? '' } } : {})
      }))
    };
  }

  private arrangementName(i: SimItem): string {
    const p = this.presentations.find((x) => x.id.uuid === i.presentation);
    return p?.arrangements.find((a) => a.id.uuid === i.arrangement)?.id.name ?? '';
  }

  private timerTime(t: SimTimer): string {
    const v = t.kind === 'elapsed' ? t.value : t.value;
    const neg = v < 0;
    const a = Math.abs(v);
    const p = (n: number) => String(n).padStart(2, '0');
    return `${neg ? '-' : ''}${p(Math.floor(a / 3600))}:${p(Math.floor((a % 3600) / 60))}:${p(a % 60)}`;
  }

  private timersJson() {
    return this.timers.map((t) => ({
      id: t.id,
      allows_overrun: t.allowsOverrun,
      ...(t.kind === 'countdown' ? { countdown: { duration: t.duration } } : t.kind === 'elapsed' ? { elapsed: { start_time: 0, end_time: 0, has_end_time: false } } : { count_down_to_time: { time_of_day: 37800, period: 'am' } })
    }));
  }

  private timersCurrentJson() {
    return this.timers.map((t) => ({ id: t.id, time: this.timerTime(t), state: t.state }));
  }

  private current(url: string): unknown {
    switch (url) {
      case 'presentation/active':
        return this.active ? this.presentationJson(this.active.presentation) : { presentation: null };
      case 'presentation/slide_index':
        return this.slideIndexJson();
      case 'status/slide':
        return this.statusSlideJson();
      case 'playlist/active':
        return this.activePlaylistJson();
      case 'timers':
        return this.timersJson();
      case 'timers/current':
        return this.timersCurrentJson();
      case 'look/current':
        return { id: { ...this.look, uuid: randomUUID().toUpperCase() } }; // ProPresenter gives the live look its own uuid
      case 'looks':
        return this.looks.map((l) => ({ id: l, screens: [] }));
      case 'macros':
        return this.macros.map((m, i) => ({ id: m, color: { red: [0.9, 0.3, 0.2, 0.2, 0.6, 0][i % 6], green: [0.6, 0.5, 0.7, 0.4, 0.3, 0][i % 6], blue: [0.1, 0.9, 0.3, 0.9, 0.8, 0][i % 6], alpha: 1 }, image_type: 'none' }));
      case 'stage/message':
        return this.stageMessage;
      case 'status/layers':
        return this.layers;
    }
    return undefined;
  }

  /** Sends the new values of these endpoints to every stream that follows them. */
  push(...urls: string[]): void {
    for (const s of this.streams) {
      for (const url of urls) {
        if (!s.urls.has(url)) continue;
        s.res.write(JSON.stringify({ url, data: this.current(url) }) + '\r\n\r\n');
      }
    }
  }

  private slideChanged(): void {
    this.push('presentation/slide_index', 'status/slide', 'status/layers');
  }

  private presentationChanged(): void {
    this.push('presentation/active', 'playlist/active', 'presentation/slide_index', 'status/slide', 'status/layers');
  }

  advanceTimers(seconds: number): void {
    let any = false;
    for (const t of this.timers) {
      if (t.state !== 'running' && t.state !== 'overrunning') continue;
      any = true;
      if (t.kind === 'elapsed') t.value += seconds;
      else if (t.kind === 'countdown') {
        t.value -= seconds;
        if (t.value <= 0) {
          if (t.allowsOverrun) t.state = 'overrunning';
          else {
            t.value = 0;
            t.state = 'complete';
          }
        }
      }
    }
    if (any) this.push('timers/current');
  }

  // ---- what another operator does at ProPresenter (development helpers) -----------------------

  /** Moves the live slide, as the ProPresenter operator would. */
  operatorTrigger(slide: number, presentationUuid?: string): void {
    if (presentationUuid) {
      const p = this.presentations.find((x) => x.id.uuid === presentationUuid);
      if (!p) return;
      const pl = this.playlists[0];
      const item = pl.items.findIndex((i) => i.presentation === p.id.uuid);
      this.active = { presentation: p, slide, playlist: item >= 0 ? pl : null, item: Math.max(0, item) };
      this.layers.slide = true;
      this.presentationChanged();
      return;
    }
    if (!this.active) return;
    this.active.slide = Math.max(0, Math.min(slide, this.activeOrder().length - 1));
    this.layers.slide = true;
    this.slideChanged();
  }

  // ---- HTTP -------------------------------------------------------------------------------------

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (this.silent && !(req.url ?? '').startsWith('/sim/')) return; // leave it hanging
    const url = new URL(req.url ?? '/', 'http://sim');
    const path = url.pathname;
    const method = req.method ?? 'GET';
    let body: unknown;
    if (method === 'PUT' || method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const text = Buffer.concat(chunks).toString('utf8');
      try {
        body = text ? JSON.parse(text) : undefined;
      } catch {
        body = text;
      }
    }
    const json = (v: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(v));
    };
    const ok = () => {
      res.writeHead(204);
      res.end();
    };
    const missing = (why = 'Not found') => {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end(why);
    };

    if (path.startsWith('/sim/')) return this.simControl(path, url.searchParams, json);

    if (method === 'POST' && path === '/v1/status/updates') {
      if (this.noStream) return missing();
      const urls = Array.isArray(body) ? body.filter((x): x is string => typeof x === 'string') : [];
      res.writeHead(200, { 'content-type': 'application/json', 'transfer-encoding': 'chunked' });
      const s = { res, urls: new Set(urls) };
      this.streams.add(s);
      req.on('close', () => this.streams.delete(s));
      this.reads.push('stream');
      // ProPresenter answers every endpoint once when the stream opens.
      for (const u of urls) {
        const v = this.current(u);
        if (v !== undefined) res.write(JSON.stringify({ url: u, data: v }) + '\r\n\r\n');
      }
      return;
    }

    if (method === 'GET' && !/\/(trigger|start|stop|reset)$/.test(path) && !path.startsWith('/v1/clear/')) {
      this.reads.push(path);
      if (path === '/version') return json({ name: 'SIM-PRO', platform: 'mac', os_version: '15.1.0', host_description: 'ProPresenter 7.16 (simulated)', api_version: 'v1' });
      const short = path.replace(/^\/v1\//, '');
      const v = this.current(short);
      if (v !== undefined) return json(v);
      if (short === 'playlists') return json(this.playlistsJson());
      let m = short.match(/^playlist\/([^/]+)$/);
      if (m) {
        const p = this.findPlaylist(decodeURIComponent(m[1]));
        return p && p.type === 'playlist' ? json(this.playlistJson(p)) : missing();
      }
      m = short.match(/^presentation\/([^/]+)\/thumbnail\/(\d+)$/);
      if (m) {
        const p = this.presentations.find((x) => x.id.uuid === decodeURIComponent(m![1]));
        if (!p) return missing();
        const svg = this.thumbnail(p, Number(m[2]), Number(url.searchParams.get('quality')) || 400);
        if (!svg) return missing();
        res.writeHead(200, { 'content-type': 'image/svg+xml' });
        res.end(svg);
        return;
      }
      m = short.match(/^presentation\/([^/]+)$/);
      if (m) {
        const p = this.presentations.find((x) => x.id.uuid === decodeURIComponent(m![1]));
        return p ? json(this.presentationJson(p)) : missing();
      }
      return missing();
    }

    // Everything else changes the show.
    this.commands.push({ method, path, ...(body !== undefined ? { body } : {}) });
    const short = path.replace(/^\/v1\//, '');
    const order = this.activeOrder();
    let m: RegExpMatchArray | null;
    if (short === 'presentation/active/next/trigger' || short === 'trigger/next') {
      if (this.active && this.active.slide < order.length - 1) this.operatorTrigger(this.active.slide + 1);
      return ok();
    }
    if (short === 'presentation/active/previous/trigger' || short === 'trigger/previous') {
      if (this.active && this.active.slide > 0) this.operatorTrigger(this.active.slide - 1);
      return ok();
    }
    if ((m = short.match(/^presentation\/active\/(\d+)\/trigger$/))) {
      const i = Number(m[1]);
      if (!this.active || i >= order.length) return missing('No such slide');
      this.operatorTrigger(i);
      return ok();
    }
    if ((m = short.match(/^playlist\/([^/]+)\/next\/trigger$/))) {
      const p = this.findPlaylist(decodeURIComponent(m[1]));
      if (!p) return missing();
      const from = this.active?.playlist === p ? this.active.item : -1;
      const next = p.items.findIndex((it, i) => i > from && it.type !== 'header' && !it.hidden);
      if (next < 0) return ok();
      this.triggerItem(p, next, 0);
      return ok();
    }
    if ((m = short.match(/^playlist\/([^/]+)\/(\d+)(?:\/(\d+))?\/trigger$/))) {
      const p = this.findPlaylist(decodeURIComponent(m[1]));
      if (!p || !p.items[Number(m[2])]) return missing();
      this.triggerItem(p, Number(m[2]), Number(m[3] ?? 0));
      return ok();
    }
    if ((m = short.match(/^clear\/layer\/(\w+)$/))) {
      const l = m[1] as keyof typeof this.layers;
      if (!(l in this.layers)) return missing();
      this.layers[l] = false;
      if (l === 'messages') this.push('status/layers');
      this.slideChanged();
      return ok();
    }
    if (short === 'stage/message') {
      if (method === 'PUT') this.stageMessage = typeof body === 'string' ? body : '';
      else if (method === 'DELETE') this.stageMessage = '';
      else return missing();
      this.push('stage/message');
      return ok();
    }
    if ((m = short.match(/^timer\/([^/]+)\/(start|stop|reset)$/))) {
      const t = this.timers.find((x) => x.id.uuid === decodeURIComponent(m![1]));
      if (!t) return missing();
      if (m[2] === 'start') t.state = t.kind === 'countdown' && t.value <= 0 && t.allowsOverrun ? 'overrunning' : 'running';
      if (m[2] === 'stop') t.state = 'stopped';
      if (m[2] === 'reset') {
        t.value = t.kind === 'countdown' ? t.duration : 0;
        if (t.state !== 'running') t.state = 'stopped';
      }
      this.push('timers/current');
      return ok();
    }
    if ((m = short.match(/^timer\/([^/]+)$/)) && method === 'PUT') {
      const t = this.timers.find((x) => x.id.uuid === decodeURIComponent(m![1]));
      const b = body as any;
      if (!t || typeof b?.countdown?.duration !== 'number') return missing();
      t.kind = 'countdown';
      t.duration = b.countdown.duration;
      t.allowsOverrun = !!b.allows_overrun;
      if (typeof b.id?.name === 'string' && b.id.name) t.id.name = b.id.name;
      if (t.state === 'stopped') t.value = t.duration;
      this.push('timers', 'timers/current');
      return ok();
    }
    if ((m = short.match(/^macro\/([^/]+)\/trigger$/))) {
      return this.macros.some((x) => x.uuid === decodeURIComponent(m![1])) ? ok() : missing();
    }
    if ((m = short.match(/^look\/([^/]+)\/trigger$/))) {
      const l = this.looks.find((x) => x.uuid === decodeURIComponent(m![1]));
      if (!l) return missing();
      this.look = l;
      this.push('look/current');
      return ok();
    }
    return missing();
  }

  private triggerItem(p: SimPlaylist, item: number, slide: number): void {
    const it = p.items[item];
    if (it.type === 'media') {
      this.layers.media = true;
      this.active = this.active ? { ...this.active, playlist: p, item } : null;
      this.push('status/layers', 'playlist/active');
      return;
    }
    const pres = this.presentations.find((x) => x.id.uuid === it.presentation);
    if (!pres) return;
    this.active = { presentation: pres, slide, playlist: p, item };
    this.layers.slide = true;
    this.presentationChanged();
  }

  private simControl(path: string, q: URLSearchParams, json: (v: unknown) => void): void {
    if (path === '/sim/silent') this.silent = q.get('on') === '1';
    if (path === '/sim/next' && this.active) this.operatorTrigger(this.active.slide + 1);
    if (path === '/sim/slide') this.operatorTrigger(Number(q.get('index') ?? 0));
    if (path === '/sim/present') {
      const p = this.presentations.find((x) => x.id.name === q.get('name'));
      if (p) this.operatorTrigger(0, p.id.uuid);
    }
    if (path === '/sim/drop') this.dropStreams();
    json({ silent: this.silent, commands: this.commands.length });
  }

  private thumbnail(p: SimPresentation, cue: number, quality: number): string | null {
    let c = 0;
    for (const g of p.groups) {
      if (cue < c + g.slides.length) {
        const s = g.slides[cue - c];
        const w = Math.max(64, Math.min(1920, quality));
        const h = Math.round((w * 9) / 16);
        const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        const lines = s.text.split('\n');
        const longest = Math.max(...lines.map((l) => l.length), 1);
        // Like ProPresenter's text boxes: shrink long lines to fit the width.
        const size = Math.round(Math.min(h / (lines.length > 2 ? 9 : 7.5), (w * 0.9) / (longest * 0.55)));
        const [r, gr, b] = g.color.map((x) => Math.round(x * 255));
        const text = lines
          .map((l, i) => `<text x="${w / 2}" y="${h / 2 + (i - (lines.length - 1) / 2) * size * 1.25}" font-size="${size}" text-anchor="middle" dominant-baseline="middle" fill="#fff" font-family="Helvetica, Arial, sans-serif" font-weight="600">${esc(l)}</text>`)
          .join('');
        return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="rgb(${Math.round(r * 0.35)},${Math.round(gr * 0.35)},${Math.round(b * 0.35)})"/><stop offset="1" stop-color="#0b0c10"/></linearGradient></defs><rect width="${w}" height="${h}" fill="url(#g)"/>${text}</svg>`;
      }
      c += g.slides.length;
    }
    return null;
  }
}
