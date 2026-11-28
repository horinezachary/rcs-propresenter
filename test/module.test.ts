// The module against the simulator and the SDK's fake controller: start, restore and reconnect only
// read; commands only on an operator action with Allow controls on; NEXT and PREVIOUS on one press,
// every other key on a second press; keys; thumbnails and browsing; settings.
import { startTestModule, type TestModule } from '@rcs/module-sdk/testing';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import mod, { KEY, LABEL_MAX, SUBLABEL_MAX, layout, type Config, type State } from '../src/index.js';
import { SimProPresenter } from '../src/sim/propresenter.js';

let sim: TestModule<State, Config> | null = null;
let pro: SimProPresenter | null = null;
let pro2: SimProPresenter | null = null;

beforeAll(() => {
  process.env.RCS_PRO_POLL_MS = '100';
  process.env.RCS_PRO_TIMEOUT_MS = '500';
});
afterEach(async () => {
  await sim?.close();
  await pro?.close();
  await pro2?.close();
  sim = pro = pro2 = null;
});

async function until(check: () => boolean, ms = 4000): Promise<void> {
  const end = performance.now() + ms;
  while (!check()) {
    if (performance.now() > end) throw new Error(`timed out ${sim?.errors.map(String)}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
const last = () => (sim ? [...sim.uiMessages].reverse().find((m) => m.message?.type === 'snapshot')?.message : null);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function start(extra: { config?: Partial<Config>; state?: State; reason?: 'boot' | 'restore' | 'user'; deck?: { columns: number; rows: number }; noStream?: boolean } = {}) {
  pro = new SimProPresenter();
  pro.noStream = !!extra.noStream;
  const port = await pro.listen(0);
  const macros = pro.macros;
  sim = await startTestModule(mod, {
    config: {
      computers: [{ id: 'a', label: '', host: '127.0.0.1', port }],
      keyItems: [
        { kind: 'macro', uuid: macros[0].uuid, name: macros[0].name },
        { kind: 'macro', uuid: macros[1].uuid, name: macros[1].name },
        { kind: 'look', uuid: '', name: 'Live stream' }
      ],
      stageMessages: ['Wrap up', 'Five minutes'],
      allowControls: true,
      ...extra.config
    },
    state: extra.state,
    reason: extra.reason,
    deck: extra.deck
  });
  await until(() => sim!.status?.connection === 'connected' && last()?.ready && last()?.presentation && last()?.timers.length);
  await sim.settle();
  return sim;
}

describe('module', () => {
  for (const reason of ['boot', 'restore', 'user'] as const) {
    it(`only reads on a ${reason} start`, async () => {
      await start({ reason, state: { computer: 'a', itemPage: 0, timerPage: 0, message: 1 } });
      await wait(300);
      expect(pro!.commands).toEqual([]);
      expect(pro!.reads).toContain('stream');
      expect(sim!.state).toEqual({ computer: 'a', itemPage: 0, timerPage: 0, message: 1 });
    });
  }

  it('reconnecting only reads', async () => {
    await start();
    pro!.silent = true;
    await until(() => last()?.ready === false, 6000);
    expect(sim!.keys[KEY.NEXT]).toMatchObject({ label: 'OFFLINE' });
    pro!.silent = false;
    await until(() => last()?.ready === true, 8000);
    await sim!.sendUi({ type: 'reconnect' });
    await wait(200);
    expect(pro!.commands).toEqual([]);
  });

  it('shows the live presentation in its arrangement', async () => {
    await start();
    const s = last();
    expect(s.presentation).toMatchObject({ name: 'Amazing Grace', arrangement: 'Sunday', count: 10 });
    expect(s.slideIndex).toBe(2);
    // The chorus comes back: positions run on, cues (for thumbnails) repeat.
    expect(s.slides.map((x: any) => x.g)).toEqual(['Verse 1', 'Verse 1', 'Verse 2', 'Verse 2', 'Chorus', 'Chorus', 'Verse 3', 'Chorus', 'Chorus', 'Tag']);
    expect(s.slides[7].c).toBe(s.slides[4].c);
    expect(s.current.text).toMatch(/taught my heart/);
    expect(s.activePlaylist.playlist.name).toBe('Sunday Service');
    expect(s.activeItems.map((i: any) => i.type)).toContain('header');
    expect(sim!.status?.text).toBe('Amazing Grace · 3/10');
  });

  it('follows the operator at ProPresenter over the status stream', async () => {
    await start();
    pro!.operatorTrigger(5);
    await until(() => last()?.slideIndex === 5);
    expect(sim!.keys[KEY.PREV]).toMatchObject({ sublabel: '6/10' });
    expect(pro!.commands).toEqual([]);
  });

  it('polls when ProPresenter will not open the status stream', async () => {
    await start({ noStream: true });
    expect(last().computers[0].streaming).toBe(false);
    pro!.operatorTrigger(6);
    await until(() => last()?.slideIndex === 6);
  });

  it('NEXT and PREVIOUS act on one press', async () => {
    await start();
    expect(sim!.keys[KEY.NEXT]).toMatchObject({ label: 'NEXT ▶', sublabel: 'Verse 2' });
    await sim!.press(KEY.NEXT);
    expect(pro!.commands).toEqual([{ method: 'GET', path: '/v1/presentation/active/next/trigger' }]);
    await until(() => last()?.slideIndex === 3);
    await sim!.press(KEY.PREV);
    expect(pro!.commands.at(-1)).toEqual({ method: 'GET', path: '/v1/presentation/active/previous/trigger' });
    await until(() => last()?.slideIndex === 2);
  });

  it('NEXT at the last slide goes to the next playlist item', async () => {
    await start();
    pro!.operatorTrigger(9);
    await until(() => last()?.atEnd === true);
    expect(sim!.keys[KEY.NEXT]).toMatchObject({ sublabel: 'How Great Is' });
    expect(last().nextItem).toMatchObject({ name: 'How Great Is Our God' });
    await sim!.press(KEY.NEXT);
    expect(pro!.commands.at(-1)!.path).toMatch(/^\/v1\/playlist\/[^/]+\/next\/trigger$/);
    await until(() => last()?.presentation?.name === 'How Great Is Our God' && last()?.slideIndex === 0);
  });

  it('every other key arms first and acts on a second press', async () => {
    await start();
    // Clear all
    await sim!.press(KEY.CLEAR_ALL);
    expect(pro!.commands).toEqual([]);
    expect(sim!.keys[KEY.CLEAR_ALL]).toMatchObject({ sublabel: 'PRESS AGAIN' });
    expect(last().armed).toMatchObject({ key: KEY.CLEAR_ALL, what: 'Clear all' });
    await sim!.press(KEY.CLEAR_ALL);
    await until(() => pro!.commands.length >= 7);
    expect(pro!.commands.map((c) => c.path)).toEqual(['slide', 'media', 'video_input', 'announcements', 'props', 'messages', 'audio'].map((l) => `/v1/clear/layer/${l}`));
    // A macro
    pro!.commands.length = 0;
    await sim!.press(KEY.ITEMS[0]);
    expect(pro!.commands).toEqual([]);
    await sim!.press(KEY.ITEMS[1]); // another key disarms the first
    await sim!.press(KEY.ITEMS[0]);
    expect(pro!.commands).toEqual([]);
    await sim!.press(KEY.ITEMS[0]);
    expect(pro!.commands).toEqual([{ method: 'GET', path: `/v1/macro/${pro!.macros[0].uuid}/trigger` }]);
  });

  it('arming lapses after 3 seconds', async () => {
    await start();
    await sim!.press(KEY.CLEAR_SLIDE);
    expect(sim!.keys[KEY.CLEAR_SLIDE]).toMatchObject({ sublabel: 'PRESS AGAIN' });
    await until(() => sim!.keys[KEY.CLEAR_SLIDE]?.sublabel !== 'PRESS AGAIN', 4500);
    await sim!.press(KEY.CLEAR_SLIDE);
    expect(pro!.commands).toEqual([]);
  });

  it('looks match by name and show which is on', async () => {
    await start();
    expect(sim!.keys[KEY.ITEMS[2]]).toMatchObject({ label: 'Live strea', sublabel: 'LOOK' });
    await sim!.press(KEY.ITEMS[2]);
    await sim!.press(KEY.ITEMS[2]);
    expect(pro!.commands.at(-1)!.path).toBe(`/v1/look/${pro!.looks[1].uuid}/trigger`);
    await until(() => sim!.keys[KEY.ITEMS[2]]?.sublabel === 'LOOK · ON');
  });

  it('timer keys show time left and start or stop', async () => {
    await start();
    expect(sim!.keys[KEY.TIMERS[0]]).toMatchObject({ label: 'Service' });
    expect(sim!.keys[KEY.TIMERS[0]]!.sublabel).toMatch(/^0[34]:\d\d ▶$/);
    expect(sim!.keys[KEY.TIMERS[1]]).toMatchObject({ label: 'Sermon', sublabel: '30:00' });
    // Six timers: key 10 pages.
    expect(sim!.keys[KEY.TIMERS[4]]).toMatchObject({ label: 'TIMERS ▶', sublabel: 'page 1/2' });
    await sim!.press(KEY.TIMERS[1]);
    await sim!.press(KEY.TIMERS[1]);
    expect(pro!.commands.at(-1)!.path).toBe(`/v1/timer/${pro!.timers[1].id.uuid}/start`);
    await until(() => sim!.keys[KEY.TIMERS[1]]?.sublabel?.endsWith('▶') === true);
    await sim!.press(KEY.TIMERS[4]);
    expect(sim!.state.timerPage).toBe(1);
    expect(sim!.keys[KEY.TIMERS[0]]).toMatchObject({ label: 'Doors' });
  });

  it('the stage key shows the picked message, then hides it', async () => {
    await start({ state: { computer: 'a', itemPage: 0, timerPage: 0, message: 1 } });
    expect(sim!.keys[KEY.STAGE]).toMatchObject({ label: 'STAGE MSG', sublabel: 'Five minutes' });
    await sim!.press(KEY.STAGE);
    await sim!.press(KEY.STAGE);
    expect(pro!.commands.at(-1)).toEqual({ method: 'PUT', path: '/v1/stage/message', body: 'Five minutes' });
    await until(() => sim!.keys[KEY.STAGE]?.label === 'HIDE MSG');
    await sim!.press(KEY.STAGE);
    await sim!.press(KEY.STAGE);
    expect(pro!.commands.at(-1)).toEqual({ method: 'DELETE', path: '/v1/stage/message' });
    await until(() => last()?.stageMessage === '');
  });

  it('with Allow controls off, keys say VIEW ONLY and nothing is sent from anywhere', async () => {
    await start({ config: { allowControls: false } });
    expect(sim!.keys[KEY.NEXT]).toMatchObject({ sublabel: 'VIEW ONLY' });
    expect(sim!.keys[KEY.CLEAR_ALL]).toMatchObject({ sublabel: 'VIEW ONLY' });
    for (const k of [KEY.NEXT, KEY.PREV, KEY.CLEAR_ALL, KEY.CLEAR_ALL, KEY.ITEMS[0], KEY.ITEMS[0], KEY.STAGE, KEY.STAGE]) await sim!.press(k);
    await sim!.sendUi({ type: 'control', cmd: { action: 'next' } });
    await sim!.sendUi({ type: 'control', cmd: { action: 'slide', index: 4 } });
    await wait(100);
    expect(pro!.commands).toEqual([]);
    expect(sim!.notifications.at(-1)!.text).toMatch(/Allow controls/);
  });

  it('UI commands are checked and sent', async () => {
    await start();
    await sim!.sendUi({ type: 'control', cmd: { action: 'slide', index: 'x' } });
    await sim!.sendUi({ type: 'control', cmd: { action: 'reboot' } });
    expect(pro!.commands).toEqual([]);
    await sim!.sendUi({ type: 'control', cmd: { action: 'slide', index: 7 } });
    await until(() => last()?.slideIndex === 7);
    const pl = last().activePlaylist.playlist.uuid;
    await sim!.sendUi({ type: 'control', cmd: { action: 'item', playlist: pl, item: 7, slide: 2 } });
    await until(() => last()?.presentation?.name === 'Announcements' && last()?.slideIndex === 2);
    const t = pro!.timers[2];
    await sim!.sendUi({ type: 'control', cmd: { action: 'countdown', uuid: t.id.uuid, seconds: 450 } });
    expect(pro!.commands.at(-1)).toEqual({ method: 'PUT', path: `/v1/timer/${t.id.uuid}`, body: { id: { name: 'Walk-in' }, allows_overrun: true, countdown: { duration: 450 } } });
    await until(() => last()?.timers.find((x: any) => x.uuid === t.id.uuid)?.duration === 450);
    expect(sim!.logs.some((l) => /Show slide 8/.test(l.text))).toBe(true);
  });

  it('sends thumbnails one message each, and browses playlists', async () => {
    await start();
    const uuid = last().presentation.uuid;
    await sim!.sendUi({ type: 'thumbs', uuid, cues: [0, 1, 2], quality: 240 }, 'web1');
    await until(() => sim!.uiMessages.filter((m) => m.message?.type === 'thumb').length === 3);
    const t = sim!.uiMessages.find((m) => m.message?.type === 'thumb')!;
    expect(t.clientId).toBe('web1');
    expect(t.message.url).toMatch(/^data:image\/svg\+xml;base64,/);
    const pl = last().playlists.find((p: any) => p.id.name === 'Midweek');
    await sim!.sendUi({ type: 'items', uuid: pl.id.uuid }, 'web1');
    await until(() => sim!.uiMessages.some((m) => m.message?.type === 'items'));
    const items = sim!.uiMessages.find((m) => m.message?.type === 'items')!.message.items;
    expect(items.map((i: any) => i.name)).toEqual(['Welcome', 'How Great Is Our God']);
    await sim!.sendUi({ type: 'slides', uuid: items[0].presentation }, 'web1');
    await until(() => sim!.uiMessages.some((m) => m.message?.type === 'slides'));
    expect(sim!.uiMessages.find((m) => m.message?.type === 'slides')!.message.slides).toHaveLength(4);
    expect(pro!.commands).toEqual([]);
  });

  it('keeps settings: computers, key items, stage messages, Allow controls', async () => {
    await start({ config: { allowControls: false } });
    await sim!.sendUi({ type: 'add', host: 'not a host!' });
    expect(sim!.config.computers).toHaveLength(1);
    pro2 = new SimProPresenter();
    const port2 = await pro2.listen(0);
    await sim!.sendUi({ type: 'add', host: '127.0.0.1', port: port2, label: 'Backup' });
    expect(sim!.config.computers).toHaveLength(2);
    await sim!.sendUi({ type: 'add', host: '10.0.0.9' });
    expect(sim!.config.computers).toHaveLength(2); // up to 2
    const b = sim!.config.computers[1];
    await sim!.sendUi({ type: 'computer', id: b.id });
    expect(sim!.state.computer).toBe(b.id);
    await until(() => last()?.ready && last()?.computer === b.id);
    await sim!.sendUi({ type: 'messages', messages: ['  One ', '', 'Two', 42] });
    expect(sim!.config.stageMessages).toEqual(['One', 'Two']);
    await sim!.sendUi({ type: 'key-items', items: [{ kind: 'look', uuid: 'x', name: 'Default' }, { kind: 'bogus' }] });
    expect(sim!.config.keyItems).toEqual([{ kind: 'look', uuid: 'x', name: 'Default' }]);
    await sim!.sendUi({ type: 'allow', on: true });
    expect(sim!.config.allowControls).toBe(true);
    await sim!.sendUi({ type: 'remove', id: b.id });
    expect(sim!.config.computers).toHaveLength(1);
    expect(pro!.commands).toEqual([]);
    expect(pro2.commands).toEqual([]);
    // Nothing read from ProPresenter is saved.
    expect(JSON.stringify(sim!.state)).not.toMatch(/Grace|Service/);
    expect(JSON.stringify(sim!.config)).not.toMatch(/Grace|Sunday/);
  });

  it('pages key items past five', async () => {
    await start({ config: { keyItems: [] } });
    const items = pro!.macros.map((m) => ({ kind: 'macro' as const, uuid: m.uuid, name: m.name }));
    await sim!.sendUi({ type: 'key-items', items });
    expect(sim!.keys[KEY.ITEMS[4]]).toMatchObject({ label: 'MORE ▶', sublabel: 'page 1/2' });
    await sim!.press(KEY.ITEMS[4]);
    expect(sim!.state.itemPage).toBe(1);
    expect(sim!.keys[KEY.ITEMS[0]]).toMatchObject({ label: 'Outro' });
  });

  it('every key face fits', async () => {
    await start();
    for (const k of sim!.keys) {
      if (!k) continue;
      expect([...(k.label ?? '')].length).toBeLessThanOrEqual(LABEL_MAX);
      expect([...(k.sublabel ?? '')].length).toBeLessThanOrEqual(SUBLABEL_MAX);
    }
  });

  it('lays out a larger deck', async () => {
    const L = layout({ columns: 8, rows: 4 });
    expect(L.items).toHaveLength(16);
    expect(L.timers).toHaveLength(8);
    expect([L.computer, L.clearAll, L.clearSlide, L.stage, L.prev, L.next]).toEqual([24, 27, 28, 29, 30, 31]);
    expect(layout({ columns: 5, rows: 3 })).toMatchObject({ items: [...KEY.ITEMS], timers: [...KEY.TIMERS], computer: null, clearAll: KEY.CLEAR_ALL, next: KEY.NEXT });
    await start({ deck: { columns: 8, rows: 4 } });
    expect(sim!.keys[31]).toMatchObject({ label: 'NEXT ▶' });
    expect(sim!.keys[16]).toMatchObject({ label: 'Service' });
    await sim!.setDeck(5, 3);
    await until(() => sim!.keys[KEY.NEXT]?.label === 'NEXT ▶');
  });
});
