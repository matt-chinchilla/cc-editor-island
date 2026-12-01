// Copyright (C) 2026 Circuit Center Inc
// SPDX-License-Identifier: GPL-3.0-or-later
// view-i: view.get and view.set in a pcb frame, the cap viewBox feature
// detected, the box in millimeters, and a set that ends a holding fit.
import { describe, expect, it } from 'vitest';
import { fail, type Answer, type ResponderCtx } from './contract';
import { buildRegistry } from './registry';
import unit, { boxOf, parseBox, viewGet, viewSet, VIEW_CAP, VIEW_EXPORTS } from './view-i';

/** The engine's view as the fake module holds it: the center in nm, CSS px per nm, the drawing's size in CSS px. */
interface Held { cx: number; cy: number; scale: number; w: number; h: number }

/**
 * A ctx of this test's own with only what the two ops read. The fake engine
 * answers its view as JSON, and a fit lands `lag` reads later (the real one
 * lands on its next turn), contained in the drawing as the engine's is.
 */
function ctxOf(over: Partial<Record<string, unknown>> = {}, o: { lag?: number; gate?: Answer; view?: Held | null; moves?: boolean } = {}) {
  let view: Held | null = o.view === undefined ? { cx: 90e6, cy: 95.5e6, scale: 1176 / 83.375e6, w: 1176, h: 841 } : o.view;
  let due: { at: number; next: Held } | null = null;
  let reads = 0;
  const fits: number[][] = [];
  let steered = 0;
  const mod: Record<string, unknown> = {
    kicadCollabGetViewport: () => {
      reads++;
      if (due != null && reads >= due.at) { view = due.next; due = null; }
      return view == null ? 'null' : JSON.stringify(view);
    },
    kicadCollabFitViewport: (cx: number, cy: number, halfW: number, halfH: number) => {
      fits.push([cx, cy, halfW, halfH]);
      if (view == null || o.moves === false) return;
      const scale = Math.min(view.w / (2 * halfW), view.h / (2 * halfH));
      due = { at: reads + (o.lag ?? 2), next: { ...view, cx, cy, scale } };
    },
  };
  const ctx = {
    frame: 'pcb',
    timing: { viewSetMs: 120 },
    closed: () => false,
    boardGate: (_op: string, exports: readonly string[]) => o.gate ?? (exports.every((n) => typeof mod[n] === 'function') ? { w: { Module: mod }, mod } : fail('unsupported', exports.find((n) => typeof mod[n] !== 'function') ?? '')),
    steered: () => { steered++; },
    ...over,
  } as unknown as ResponderCtx;
  return { ctx, mod, fits, steers: () => steered, view: () => view };
}

describe('view-i in the registry', () => {
  it('loads with no problem, adds view.get and view.set, and claims the cap viewBox', () => {
    const reg = buildRegistry({ './view-i.ts': { default: unit } }, {}, {});
    expect(reg.problems).toEqual([]);
    expect([...reg.ops.keys()].sort()).toEqual(['view.get', 'view.set']);
    expect(unit.capNames).toEqual([VIEW_CAP]);
  });

  it('lists the cap only in a pcb frame of an engine with both exports', () => {
    const both = Object.fromEntries(VIEW_EXPORTS.map((n) => [n, () => undefined]));
    expect(unit.caps(both, 'pcb')).toEqual([VIEW_CAP]);
    expect(unit.caps(both, 'sch')).toEqual([]);
    expect(unit.caps({ kicadCollabGetViewport: () => undefined }, 'pcb')).toEqual([]);
  });
});

describe('the box a viewport shows', () => {
  it('is the drawing\'s size over the scale, around the center, in millimeters', () => {
    // 1176 by 841 CSS px at 14.1 px per mm, centered on (90, 95.5) mm: measured on Glasgow, fitted.
    const box = boxOf({ cx: 90e6, cy: 95.5e6, scale: 1176 / 83.375e6, w: 1176, h: 841 });
    expect(box?.w).toBeCloseTo(83.375, 6);
    expect(box?.h).toBeCloseTo(59.6248, 3);
    expect(box?.x).toBeCloseTo(90 - 83.375 / 2, 6);
    expect(box?.y).toBeCloseTo(95.5 - 59.6248 / 2, 3);
  });

  it('is none for a drawing of no size', () => {
    expect(boxOf({ cx: 0, cy: 0, scale: 1e-5, w: 0, h: 841 })).toBeNull();
  });
});

describe('view.set\'s args', () => {
  it('are exactly x, y, w and h, each a number in its range', () => {
    expect(parseBox({ x: 10, y: -20, w: 40, h: 30 })).toEqual({ x: 10, y: -20, w: 40, h: 30 });
    for (const bad of [undefined, null, [], { x: 1, y: 2, w: 3 }, { x: 1, y: 2, w: 3, h: 4, zoom: 2 }, { x: '1', y: 2, w: 3, h: 4 }, { x: 1, y: 2, w: 0, h: 4 }, { x: 1, y: 2, w: -3, h: 4 }, { x: Number.NaN, y: 2, w: 3, h: 4 }, { x: 5001, y: 2, w: 3, h: 4 }, { x: 1, y: 2, w: 3, h: 10_001 }]) {
      expect(parseBox(bad)).toBeUndefined();
    }
  });
});

describe('view.get', () => {
  it('answers the box in view', () => {
    const { ctx } = ctxOf();
    const a = viewGet(undefined, ctx);
    expect(a.ok).toBe(true);
    const r = (a as { result: Record<string, number> }).result;
    expect(Object.keys(r).sort()).toEqual(['h', 'w', 'x', 'y']);
    expect(r.w).toBeCloseTo(83.375, 6);
    expect(r.x + r.w / 2).toBeCloseTo(90, 6);
    expect(r.y + r.h / 2).toBeCloseTo(95.5, 6);
  });

  it('takes no args, passes the board\'s gate, and says when the engine reports no view', () => {
    expect(viewGet({ x: 1 }, ctxOf().ctx)).toEqual(fail('bad_args', 'view.get'));
    expect(viewGet({}, ctxOf({}, { gate: fail('busy', 'view.get') }).ctx)).toEqual(fail('busy', 'view.get'));
    expect(viewGet({}, ctxOf({}, { view: null }).ctx)).toEqual(fail('not_applied', 'view.get: the view could not be read'));
  });
});

describe('view.set', () => {
  it('fits the box by its center and half sides in nanometers, ends a holding fit, and answers once the engine shows it', async () => {
    const { ctx, fits, steers, view } = ctxOf({}, { lag: 3 });
    const a = await viewSet({ x: 130, y: 85, w: 40, h: 30 }, ctx);
    expect(a).toEqual({ ok: true, result: {} });
    expect(fits).toEqual([[150e6, 100e6, 20e6, 15e6]]);
    expect(steers()).toBe(1);
    expect([view()?.cx, view()?.cy]).toEqual([150e6, 100e6]);
  });

  it('leaves the view as it was for the box a get answered', async () => {
    const { ctx, view } = ctxOf();
    const before = view();
    const got = (viewGet({}, ctx) as { result: Record<string, number> }).result;
    expect((await viewSet(got, ctx)).ok).toBe(true);
    expect(view()?.cx).toBeCloseTo(before!.cx, 3);
    expect(view()?.cy).toBeCloseTo(before!.cy, 3);
    expect(view()?.scale).toBeCloseTo(before!.scale, 12);
  });

  it('refuses other args before the gate, and passes the gate\'s refusal on', async () => {
    const { ctx, fits } = ctxOf();
    expect(await viewSet({ x: 1, y: 2, w: 3 }, ctx)).toEqual(fail('bad_args', 'view.set'));
    expect(fits).toEqual([]);
    const busy = ctxOf({}, { gate: fail('busy', 'view.set') });
    expect(await viewSet({ x: 1, y: 2, w: 3, h: 4 }, busy.ctx)).toEqual(fail('busy', 'view.set'));
    expect(busy.fits).toEqual([]);
    expect(busy.steers()).toBe(0);
  });

  it('answers not_applied when the engine never shows the box', async () => {
    const { ctx } = ctxOf({}, { moves: false });
    expect(await viewSet({ x: 130, y: 85, w: 40, h: 30 }, ctx)).toEqual(fail('not_applied', 'view.set: the view did not move'));
  });
});
