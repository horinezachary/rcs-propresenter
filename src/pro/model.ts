// ProPresenter's API answers, read into the module's own shapes. ProPresenter is the source of truth:
// none of this is ever saved. Every reader takes `unknown` and copes with missing fields, because the
// API has grown between versions (arrangements, cue counts) and some playlist kinds (Planning Center)
// leave parts out.

export interface ProId {
  uuid: string;
  name: string;
  index: number;
}

export interface Slide {
  /** Position in the presentation as it plays (the arrangement order). Triggers use this. */
  index: number;
  /** Position in the document (every group once, in order). Thumbnails use this. */
  cue: number;
  label: string;
  text: string;
  notes: string;
  group: string;
  /** The group's colour as #rrggbb, or null. */
  color: string | null;
  enabled: boolean;
}

export interface Presentation {
  id: ProId;
  slides: Slide[];
  /** The arrangement it plays in, or '' for the whole document (Master). */
  arrangement: string;
}

export interface PlaylistNode {
  id: ProId;
  /** 'playlist' holds items; 'group' holds other playlists. */
  type: string;
  children: PlaylistNode[];
}

export interface PlaylistItem {
  id: ProId;
  /** presentation, header, media, audio, placeholder, cue… */
  type: string;
  hidden: boolean;
  /** The presentation an item plays, when it is one. */
  presentation: string | null;
  arrangement: string;
  color: string | null;
}

export type TimerKind = 'countdown' | 'countdown_to_time' | 'elapsed' | 'unknown';

export interface Timer {
  id: ProId;
  kind: TimerKind;
  /** Countdown length in seconds (countdown timers only). */
  duration: number | null;
  allowsOverrun: boolean;
  /** As ProPresenter shows it, "00:04:59" or "-00:00:12". */
  time: string;
  seconds: number;
  /** running, stopped, overrunning, overran, complete… */
  state: string;
}

export interface Named {
  id: ProId;
  color: string | null;
}

export interface Layers {
  slide: boolean;
  media: boolean;
  video_input: boolean;
  announcements: boolean;
  props: boolean;
  messages: boolean;
  audio: boolean;
}

export const LAYER_NAMES = ['slide', 'media', 'video_input', 'announcements', 'props', 'messages', 'audio'] as const;
export type LayerName = (typeof LAYER_NAMES)[number];

export interface Version {
  name: string;
  platform: string;
  os: string;
  /** "ProPresenter 7.14" or the like. */
  host: string;
  api: string;
}

export interface ActivePlaylist {
  playlist: ProId | null;
  item: ProId | null;
}

const obj = (v: unknown): Record<string, any> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const num = (v: unknown, d = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : d);

export function readId(v: unknown): ProId {
  const o = obj(v);
  return { uuid: str(o.uuid), name: str(o.name), index: num(o.index, -1) };
}

export function readIdOrNull(v: unknown): ProId | null {
  const id = readId(v);
  return id.uuid || id.name ? id : null;
}

/** ProPresenter colours are 0-1 floats. */
export function readColor(v: unknown): string | null {
  const o = obj(v);
  if (typeof o.red !== 'number' || typeof o.green !== 'number' || typeof o.blue !== 'number') return null;
  if (typeof o.alpha === 'number' && o.alpha === 0) return null;
  const h = (x: number) => Math.round(Math.min(1, Math.max(0, x)) * 255).toString(16).padStart(2, '0');
  return `#${h(o.red)}${h(o.green)}${h(o.blue)}`;
}

/**
 * A presentation with its slides in the order they play. With an arrangement the groups come in the
 * arrangement's order (a chorus can come back); without one, or when the arrangement can't be found,
 * every group once, in document order, as ProPresenter's Master arrangement does.
 */
export function readPresentation(v: unknown, arrangementUuid?: string): Presentation | null {
  const o = obj(v);
  const p = obj(o.presentation ?? o);
  const id = readIdOrNull(p.id);
  if (!id) return null;
  const groups: any[] = Array.isArray(p.groups) ? p.groups : [];
  // Each group's first cue in the document.
  const firstCue = new Map<any, number>();
  let cue = 0;
  for (const g of groups) {
    firstCue.set(g, cue);
    cue += Array.isArray(g?.slides) ? g.slides.length : 0;
  }
  const wanted = arrangementUuid ?? str(p.current_arrangement);
  const arrangements: any[] = Array.isArray(p.arrangements) ? p.arrangements : [];
  const arr = wanted ? arrangements.find((a) => readId(a?.id).uuid === wanted) : undefined;
  let order = groups;
  let arrangement = '';
  if (arr && Array.isArray(arr.groups) && arr.groups.length) {
    // Arrangement groups are group uuids. Pro 21.3.1 on Windows sends Master as an empty arrangement.
    const byUuid = (u: string) => groups.find((g) => str(g?.uuid) === u || readId(g?.id).uuid === u);
    const list = arr.groups.map((u: unknown) => byUuid(str(typeof u === 'string' ? u : readId(u).uuid))).filter(Boolean);
    if (list.length) {
      order = list;
      arrangement = readId(arr.id).name || readId(arr.id).uuid;
    }
  }
  const slides: Slide[] = [];
  for (const g of order) {
    const gs: any[] = Array.isArray(g?.slides) ? g.slides : [];
    const color = readColor(g?.color);
    const name = str(g?.name) || readId(g?.id).name;
    gs.forEach((s, i) => {
      const so = obj(s);
      slides.push({
        index: slides.length,
        cue: (firstCue.get(g) ?? 0) + i,
        label: str(so.label),
        text: str(so.text),
        notes: str(so.notes),
        group: name,
        color,
        enabled: so.enabled !== false
      });
    });
  }
  return { id, slides, arrangement };
}

/** GET /v1/presentation/slide_index: which slide of which presentation is live. */
export function readSlideIndex(v: unknown): { index: number; presentation: ProId | null } | null {
  const o = obj(obj(v).presentation_index);
  if (typeof o.index !== 'number') return null;
  return { index: o.index, presentation: readIdOrNull(o.presentation_id) };
}

export function readPlaylists(v: unknown): PlaylistNode[] {
  const list: any[] = Array.isArray(v) ? v : Array.isArray(obj(v).playlists) ? obj(v).playlists : [];
  const node = (x: any, depth: number): PlaylistNode => ({
    id: readId(x?.id),
    type: str(x?.field_type ?? x?.type) || 'playlist',
    children: depth < 6 && Array.isArray(x?.children) ? x.children.map((c: any) => node(c, depth + 1)) : []
  });
  return list.map((x) => node(x, 0)).filter((n) => n.id.uuid);
}

export function readPlaylistItems(v: unknown): PlaylistItem[] {
  const o = obj(v);
  const items: any[] = Array.isArray(o.items) ? o.items : Array.isArray(obj(o.playlist).items) ? obj(o.playlist).items : [];
  return items.map((x) => {
    const info = obj(x?.presentation_info);
    return {
      id: readId(x?.id),
      type: str(x?.type) || 'presentation',
      hidden: !!x?.is_hidden,
      presentation: str(info.presentation_uuid) || null,
      arrangement: str(info.arrangement_name),
      color: readColor(x?.header_color)
    };
  });
}

/** GET /v1/playlist/active: the playlist and item the live presentation came from. */
export function readActivePlaylist(v: unknown): ActivePlaylist {
  const p = obj(obj(v).presentation);
  return { playlist: readIdOrNull(p.playlist), item: readIdOrNull(p.item ?? p.playlist_item) };
}

export function readArrangementUuid(v: unknown): string {
  const p = obj(obj(v).presentation);
  const item = obj(p.item ?? p.playlist_item);
  return str(obj(item.presentation_info).arrangement_uuid);
}

export function timeToSeconds(t: string): number {
  const neg = t.trim().startsWith('-');
  const parts = t.replace('-', '').trim().split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  const s = parts.reduce((a, b) => a * 60 + b, 0);
  return neg ? -s : s;
}

export function secondsToTime(s: number): string {
  const neg = s < 0;
  const a = Math.abs(Math.round(s));
  const h = Math.floor(a / 3600);
  const m = Math.floor((a % 3600) / 60);
  const sec = a % 60;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${neg ? '-' : ''}${p(h)}:${p(m)}:${p(sec)}`;
}

/** GET /v1/timers: the timers' settings. */
export function readTimers(v: unknown): Timer[] {
  const list: any[] = Array.isArray(v) ? v : [];
  return list.map((x) => {
    const o = obj(x);
    const kind: TimerKind = o.countdown ? 'countdown' : o.count_down_to_time ? 'countdown_to_time' : o.elapsed ? 'elapsed' : 'unknown';
    return {
      id: readId(o.id),
      kind,
      duration: o.countdown && typeof o.countdown.duration === 'number' ? o.countdown.duration : null,
      allowsOverrun: !!o.allows_overrun,
      time: '',
      seconds: 0,
      state: 'stopped'
    };
  });
}

/** GET /v1/timers/current: each timer's time and state. */
export function readTimersCurrent(v: unknown): { id: ProId; time: string; state: string }[] {
  const list: any[] = Array.isArray(v) ? v : [];
  return list.map((x) => ({ id: readId(x?.id), time: str(x?.time), state: str(x?.state) || 'stopped' }));
}

/** Macros, looks, props, messages: an id and maybe a colour. */
export function readNamedList(v: unknown): Named[] {
  const list: any[] = Array.isArray(v) ? v : [];
  return list.map((x) => ({ id: readId(x?.id), color: readColor(x?.color) })).filter((n) => n.id.uuid || n.id.name);
}

export function readLayers(v: unknown): Layers {
  const o = obj(v);
  const out = {} as Layers;
  for (const k of LAYER_NAMES) out[k] = !!o[k];
  return out;
}

export function readVersion(v: unknown): Version {
  const o = obj(v);
  return { name: str(o.name), platform: str(o.platform), os: str(o.os_version), host: str(o.host_description), api: str(o.api_version) };
}

/** GET /v1/status/slide: the live and next slide's text. */
export function readStatusSlide(v: unknown): { current: { text: string; notes: string } | null; next: { text: string; notes: string } | null } {
  const o = obj(v);
  const one = (x: unknown) => (x && typeof x === 'object' ? { text: str(obj(x).text), notes: str(obj(x).notes) } : null);
  return { current: one(o.current), next: one(o.next) };
}
