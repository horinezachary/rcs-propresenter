// Reading ProPresenter's answers, including the shapes older versions and Planning Center playlists send.
import { describe, expect, it } from 'vitest';
import { readActivePlaylist, readColor, readPlaylistItems, readPresentation, readSlideIndex, readTimers, readTimersCurrent, secondsToTime, timeToSeconds } from '../src/pro/model.js';
import { clock, commandOf } from '../src/index.js';

const pres = {
  presentation: {
    id: { uuid: 'P', name: 'Song', index: 0 },
    groups: [
      { uuid: 'G1', name: 'Verse', color: { red: 0, green: 0, blue: 1, alpha: 1 }, slides: [{ text: 'a' }, { text: 'b', label: 'B' }] },
      { uuid: 'G2', name: 'Chorus', color: { red: 1, green: 0, blue: 0, alpha: 1 }, slides: [{ text: 'c', enabled: false }] }
    ],
    arrangements: [
      { id: { uuid: 'A1', name: 'Live', index: 0 }, groups: ['G1', 'G2', 'G2'] },
      { id: { uuid: 'A0', name: 'Empty', index: 1 }, groups: [] }
    ],
    current_arrangement: ''
  }
};

describe('model', () => {
  it('lays slides out in Master order without an arrangement', () => {
    const p = readPresentation(pres)!;
    expect(p.arrangement).toBe('');
    expect(p.slides.map((s) => [s.index, s.cue, s.group, s.text])).toEqual([
      [0, 0, 'Verse', 'a'],
      [1, 1, 'Verse', 'b'],
      [2, 2, 'Chorus', 'c']
    ]);
    expect(p.slides[0].color).toBe('#0000ff');
    expect(p.slides[2].enabled).toBe(false);
  });

  it('follows an arrangement, and falls back to Master for an empty one', () => {
    expect(readPresentation(pres, 'A1')!.slides.map((s) => s.cue)).toEqual([0, 1, 2, 2]);
    expect(readPresentation(pres, 'A1')!.arrangement).toBe('Live');
    expect(readPresentation(pres, 'A0')!.slides).toHaveLength(3);
    expect(readPresentation(pres, 'missing')!.slides).toHaveLength(3);
    expect(readPresentation({ presentation: null })).toBeNull();
    expect(readPresentation({ presentation: { id: { uuid: 'X', name: 'Bare' } } })!.slides).toEqual([]);
  });

  it('reads slide index, playlists and timers', () => {
    expect(readSlideIndex({ presentation_index: { index: 3, presentation_id: { uuid: 'P', name: 'Song', index: 0 } } })).toEqual({ index: 3, presentation: { uuid: 'P', name: 'Song', index: 0 } });
    expect(readSlideIndex({ presentation_index: null })).toBeNull();
    expect(readActivePlaylist({ presentation: { playlist: { uuid: 'L', name: 'Sun', index: 0 }, playlist_item: { uuid: 'I', name: 'Song', index: 2 } } }).item?.index).toBe(2);
    expect(readActivePlaylist({})).toEqual({ playlist: null, item: null });
    expect(readPlaylistItems({ items: [{ id: { uuid: 'I', name: 'x', index: 0 }, type: 'header', header_color: { red: 1, green: 1, blue: 0, alpha: 1 } }] })[0]).toMatchObject({ type: 'header', color: '#ffff00', presentation: null });
    const timers = readTimers([{ id: { uuid: 'T', name: 'Count', index: 0 }, allows_overrun: true, countdown: { duration: 300 } }, { id: { uuid: 'E', name: 'Up', index: 1 }, elapsed: {} }]);
    expect(timers.map((t) => [t.kind, t.duration])).toEqual([
      ['countdown', 300],
      ['elapsed', null]
    ]);
    expect(readTimersCurrent([{ id: { uuid: 'T' }, time: '-00:00:12', state: 'overrunning' }])[0]).toMatchObject({ time: '-00:00:12', state: 'overrunning' });
    expect(readColor({ red: 0, green: 0, blue: 0, alpha: 0 })).toBeNull();
  });

  it('reads and writes times', () => {
    expect(timeToSeconds('00:04:32')).toBe(272);
    expect(timeToSeconds('-00:00:12')).toBe(-12);
    expect(timeToSeconds('05:00')).toBe(300);
    expect(secondsToTime(3725)).toBe('01:02:05');
    expect(clock('00:04:32')).toBe('04:32');
    expect(clock('01:04:32')).toBe('1:04:32');
    expect(clock('-00:00:12')).toBe('-00:12');
  });

  it('checks UI commands field by field', () => {
    expect(commandOf({ action: 'slide', index: 2 })).toEqual({ action: 'slide', index: 2 });
    expect(commandOf({ action: 'slide', index: -1 })).toBeNull();
    expect(commandOf({ action: 'stage', text: '  hi ' })).toEqual({ action: 'stage', text: 'hi' });
    expect(commandOf({ action: 'stage', text: 'x'.repeat(201) })).toBeNull();
    expect(commandOf({ action: 'timer', uuid: 'T', op: 'explode' })).toBeNull();
    expect(commandOf({ action: 'countdown', uuid: 'T', seconds: 0 })).toBeNull();
    expect(commandOf({ action: 'item', playlist: 'L', item: 1 })).toEqual({ action: 'item', playlist: 'L', item: 1 });
    expect(commandOf({ action: 'clear', what: 'everything' })).toBeNull();
  });
});
