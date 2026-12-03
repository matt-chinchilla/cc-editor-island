// Copyright (C) 2026 Circuit Center Inc
// SPDX-License-Identifier: GPL-3.0-or-later
// objects-i: objects.get, objects.set and objects.light in a pcb frame, the
// cap objects feature detected, the args read closed, the drawing sheet out
// of reach, one engine call per request and the engine's state in the answer.
import { describe, expect, it } from 'vitest';
import { fail, type Answer, type ResponderCtx } from './contract';
import { buildRegistry } from './registry';
import unit, { ITEMS, MAX_LIT, OBJECTS_CAP, OBJECTS_EXPORTS, objectsGet, objectsLight, objectsSet, parseLight, parseSet, readItem, readState } from './objects-i';
import { HIDDEN_ITEM, VISIBLE_ITEMS } from '../../src/stage';

/** The engine's state as the fake module holds it, KiCad's names. */
function engineState() {
  const items: Record<string, Record<string, unknown>> = {};
  for (const name of [...VISIBLE_ITEMS, HIDDEN_ITEM]) items[name] = name === 'shapes' ? { opacity: 1 } : { visible: true };
  for (const name of ['tracks', 'vias', 'pads', 'zones', 'bitmaps']) items[name].opacity = 1;
  items[HIDDEN_ITEM].visible = false;
  return { items, nets: [{ code: 1, name: 'GND' }, { code: 2, name: '+3V3' }], lit: [] as string[] };
}

/**
 * A ctx with only what the ops read, over a fake engine whose set and
 * highlight change its state when the apply queue drains (`idle`).
 */
function ctxOf(o: { gate?: Answer; idle?: boolean; takes?: boolean; closed?: boolean } = {}) {
  const state = engineState();
  const calls: { name: string; arg?: string }[] = [];
  let queued: (() => void) | null = null;
  const mod: Record<string, unknown> = {
    kicadBoardObjectsGet: () => { calls.push({ name: 'get' }); return JSON.stringify(state); },
    kicadBoardObjectsSet: (patch: string) => {
      calls.push({ name: 'set', arg: patch });
      if (o.takes === false) return false;
      queued = () => { for (const [k, v] of Object.entries(JSON.parse(patch) as Record<string, object>)) Object.assign(state.items[k], v); };
      return true;
    },
    kicadBoardNetsHighlight: (names: string) => {
      calls.push({ name: 'light', arg: names });
      const list = JSON.parse(names) as string[];
      if (!list.every((n) => state.nets.some((m) => m.name === n))) return false;
      queued = () => { state.lit = list; };
      return true;
    },
  };
  const ctx = {
    frame: 'pcb',
    timing: { objectsMs: 50 },
    closed: () => o.closed === true,
    boardGate: (_op: string, exports: readonly string[]) => o.gate ?? (exports.every((n) => typeof mod[n] === 'function') ? { w: { Module: mod }, mod } : fail('unsupported', exports.find((n) => typeof mod[n] !== 'function') ?? '')),
    applyIdle: async () => {
      if (o.idle === false) return false;
      queued?.();
      queued = null;
      return true;
    },
  } as unknown as ResponderCtx;
  return { ctx, mod, calls, state };
}

describe('objects-i in the registry', () => {
  it('loads with no problem, adds the three ops, and claims the cap objects', () => {
    const reg = buildRegistry({ './objects-i.ts': { default: unit } }, {}, {});
    expect(reg.problems).toEqual([]);
    expect([...reg.ops.keys()].sort()).toEqual(['objects.get', 'objects.light', 'objects.set']);
    expect(unit.capNames).toEqual([OBJECTS_CAP]);
  });

  it('lists the cap only in a pcb frame of an engine with all three exports', () => {
    const all = Object.fromEntries(OBJECTS_EXPORTS.map((n) => [n, () => undefined]));
    expect(unit.caps(all, 'pcb')).toEqual([OBJECTS_CAP]);
    expect(unit.caps(all, 'sch')).toEqual([]);
    expect(unit.caps({ kicadBoardObjectsGet: () => undefined, kicadBoardObjectsSet: () => undefined }, 'pcb')).toEqual([]);
  });
});

describe('the items a host may name', () => {
  it('are the island\'s staged visibility items, the drawing sheet left out', () => {
    expect(ITEMS).toEqual(VISIBLE_ITEMS);
    expect(ITEMS).not.toContain(HIDDEN_ITEM);
  });
});

describe('an item\'s value', () => {
  it('takes visible for every item but shapes, and opacity for the six KiCad gives a slider', () => {
    expect(readItem('tracks', { visible: false, opacity: 0.4 })).toEqual({ visible: false, opacity: 0.4 });
    expect(readItem('ratsnest', { visible: false })).toEqual({ visible: false });
    expect(readItem('shapes', { opacity: 0 })).toEqual({ opacity: 0 });
    expect(readItem('shapes', { visible: true })).toBeNull();
    expect(readItem('ratsnest', { opacity: 0.5 })).toBeNull();
    expect(readItem('bitmaps', { opacity: 1 })).toEqual({ opacity: 1 });
  });

  it('refuses the drawing sheet, an unknown name, an empty value, a stray key and a value out of range', () => {
    expect(readItem(HIDDEN_ITEM, { visible: true })).toBeNull();
    expect(readItem('holes', { visible: true })).toBeNull();
    expect(readItem('tracks', {})).toBeNull();
    expect(readItem('tracks', { visible: true, color: '#fff' })).toBeNull();
    expect(readItem('tracks', { opacity: 1.01 })).toBeNull();
    expect(readItem('tracks', { opacity: -0.01 })).toBeNull();
    expect(readItem('tracks', { opacity: Number.NaN })).toBeNull();
    expect(readItem('tracks', { visible: 'yes' })).toBeNull();
  });
});

describe('objects.set\'s args', () => {
  it('are exactly { items }, at least one item, each read closed', () => {
    expect(parseSet({ items: { tracks: { opacity: 0.5 }, ratsnest: { visible: false } } })).toEqual({ tracks: { opacity: 0.5 }, ratsnest: { visible: false } });
    expect(parseSet({ items: {} })).toBeUndefined();
    expect(parseSet({ items: { tracks: { opacity: 0.5 } }, more: 1 })).toBeUndefined();
    expect(parseSet({ items: { tracks: { opacity: 0.5 }, drawing_sheet: { visible: true } } })).toBeUndefined();
    expect(parseSet(undefined)).toBeUndefined();
    expect(parseSet([])).toBeUndefined();
  });
});

describe('objects.light\'s args', () => {
  it('are exactly { nets }, names, none to clear, a name given twice once', () => {
    expect(parseLight({ nets: [] })).toEqual([]);
    expect(parseLight({ nets: ['GND', 'GND', '+3V3'] })).toEqual(['GND', '+3V3']);
    expect(parseLight({ nets: [''] })).toBeUndefined();
    expect(parseLight({ nets: [3] })).toBeUndefined();
    expect(parseLight({ nets: Array.from({ length: MAX_LIT + 1 }, (_, i) => `N${i}`) })).toBeUndefined();
    expect(parseLight({ nets: ['GND'], all: true })).toBeUndefined();
  });
});

describe('the engine\'s state as read', () => {
  it('keeps the items a host may see, the nets above zero and the lit names', () => {
    const state = engineState();
    state.nets.push({ code: 0, name: '' });
    state.lit = ['GND'];
    const read = readState(JSON.stringify(state));
    expect(read?.items[HIDDEN_ITEM]).toBeUndefined();
    expect(Object.keys(read?.items ?? {})).toEqual([...VISIBLE_ITEMS]);
    expect(read?.items.shapes).toEqual({ opacity: 1 });
    expect(read?.nets).toEqual([{ code: 1, name: 'GND' }, { code: 2, name: '+3V3' }]);
    expect(read?.lit).toEqual(['GND']);
  });

  it('is none for an empty answer, text that is no JSON, or JSON of another shape', () => {
    expect(readState('')).toBeNull();
    expect(readState('not json')).toBeNull();
    expect(readState(JSON.stringify({ items: {} }))).toBeNull();
    expect(readState(undefined)).toBeNull();
  });
});

describe('objects.get', () => {
  it('answers the state with one engine read', () => {
    const { ctx, calls } = ctxOf();
    const a = objectsGet(undefined, ctx);
    expect(a.ok).toBe(true);
    expect(calls).toEqual([{ name: 'get' }]);
    if (a.ok) expect((a.result.nets as unknown[]).length).toBe(2);
  });

  it('refuses args and passes on the gate\'s refusal', () => {
    expect(objectsGet({ x: 1 }, ctxOf().ctx)).toMatchObject({ ok: false, code: 'bad_args' });
    expect(objectsGet(undefined, ctxOf({ gate: fail('busy', 'objects.get') }).ctx)).toMatchObject({ ok: false, code: 'busy' });
  });
});

describe('objects.set', () => {
  it('sends the whole press in ONE engine call and answers the state read after the apply', async () => {
    const { ctx, calls } = ctxOf();
    const a = await objectsSet({ items: { tracks: { visible: false }, vias: { opacity: 0.3 }, ratsnest: { visible: false } } }, ctx);
    expect(calls.map((c) => c.name)).toEqual(['set', 'get']);
    expect(JSON.parse(calls[0].arg ?? '')).toEqual({ tracks: { visible: false }, vias: { opacity: 0.3 }, ratsnest: { visible: false } });
    expect(a.ok).toBe(true);
    if (a.ok) {
      const items = a.result.items as Record<string, { visible?: boolean; opacity?: number }>;
      expect(items.tracks.visible).toBe(false);
      expect(items.vias.opacity).toBe(0.3);
      expect(items.ratsnest.visible).toBe(false);
    }
  });

  it('sends nothing for args it refuses', async () => {
    const { ctx, calls } = ctxOf();
    expect(await objectsSet({ items: { drawing_sheet: { visible: true } } }, ctx)).toMatchObject({ ok: false, code: 'bad_args' });
    expect(calls).toEqual([]);
  });

  it('answers not_applied when the engine refuses, or its queue does not empty in time', async () => {
    expect(await objectsSet({ items: { tracks: { visible: false } } }, ctxOf({ takes: false }).ctx)).toMatchObject({ ok: false, code: 'not_applied' });
    expect(await objectsSet({ items: { tracks: { visible: false } } }, ctxOf({ idle: false }).ctx)).toMatchObject({ ok: false, code: 'not_applied' });
  });

  it('answers unsupported on an engine without the exports', async () => {
    const { ctx, mod } = ctxOf();
    delete mod.kicadBoardObjectsSet;
    expect(await objectsSet({ items: { tracks: { visible: false } } }, ctx)).toMatchObject({ ok: false, code: 'unsupported' });
  });
});

describe('objects.light', () => {
  it('lights the nets named in one engine call and answers them lit', async () => {
    const { ctx, calls } = ctxOf();
    const a = await objectsLight({ nets: ['GND'] }, ctx);
    expect(calls.map((c) => c.name)).toEqual(['light', 'get']);
    expect(a.ok && a.result.lit).toEqual(['GND']);
    const b = await objectsLight({ nets: [] }, ctx);
    expect(b.ok && b.result.lit).toEqual([]);
  });

  it('answers not_applied for a net the board does not have', async () => {
    expect(await objectsLight({ nets: ['NOPE'] }, ctxOf().ctx)).toMatchObject({ ok: false, code: 'not_applied' });
  });
});
