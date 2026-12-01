// Copyright (C) 2026 Circuit Center Inc
// SPDX-License-Identifier: GPL-3.0-or-later
// view.get and view.set (PROTOCOL.md): the part of the board a pcb frame
// shows, as a box in millimeters, read and shown again. They are what a
// host's saved viewports stand on (KiCad's Viewports, the list at the foot of
// its Appearance panel, which the island never shows): the host reads the box
// when the reader saves a viewport and sets it when the reader goes back.
//
// Both run on engine exports that ship since the collaboration work (pcbjam's
// presence): kicadCollabGetViewport answers the view's center in the board's
// internal units (nm), its scale in CSS px per unit and the drawing's size in
// CSS px, and kicadCollabFitViewport(cx, cy, halfW, halfH) fits a box, whole,
// its zoom worked out from this frame's own drawing. Measured on the local
// pair (2026-12-01, a 2.25 density screen): the box a read answers is exact at
// any screen density (size and scale are both in CSS px), a fit lands on the
// engine's next turn (not yet at 0 ms, there by 40 ms) with the center exact,
// and a set of the box a get answered leaves the view as it was.
import { fail, hasAll, isObj, noArgs, ok, onlyKeys, refused, type Answer, type ExtUnit, type ResponderCtx } from './contract';
import { readViewport, type Viewport, type ViewWindow } from '../view';

/** The engine exports the two ops call. */
export const VIEW_EXPORTS = ['kicadCollabGetViewport', 'kicadCollabFitViewport'] as const;
export const VIEW_CAP = 'viewBox';
export const VIEW_GET = 'view.get';
export const VIEW_SET = 'view.set';
/** A board's internal units in a millimeter. */
const NM_PER_MM = 1e6;
/** How long view.set waits for the engine to show the box when the bridge names no viewSetMs. */
export const VIEW_SET_MS = 1500;
/** How often it reads the view meanwhile. */
const POLL_MS = 20;
/** A box's corner lies within this many mm of the origin, either way (KiCad's own board holds about 2,147 mm). */
export const MAX_AT_MM = 5000;
/** A box's sides, in mm. */
export const MIN_SIDE_MM = 0.001;
export const MAX_SIDE_MM = 10_000;

/** A part of the board: left, top, width and height in mm. */
export interface ViewBox { x: number; y: number; w: number; h: number }

/** The box a viewport shows, null for one that shows nothing (a drawing of no size). */
export function boxOf(v: Viewport): ViewBox | null {
  const w = v.w / v.scale / NM_PER_MM;
  const h = v.h / v.scale / NM_PER_MM;
  if (!(w > 0) || !(h > 0) || !Number.isFinite(w) || !Number.isFinite(h)) return null;
  return { x: v.cx / NM_PER_MM - w / 2, y: v.cy / NM_PER_MM - h / 2, w, h };
}

const within = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;

/** view.set's args read closed: exactly `{ x, y, w, h }`, each a number in its range. Undefined for args it refuses. */
export function parseBox(args: unknown): ViewBox | undefined {
  if (!isObj(args) || Object.getPrototypeOf(args) !== Object.prototype || !onlyKeys(args, ['x', 'y', 'w', 'h'])) return undefined;
  const { x, y, w, h } = args;
  if (!within(x, -MAX_AT_MM, MAX_AT_MM) || !within(y, -MAX_AT_MM, MAX_AT_MM) || !within(w, MIN_SIDE_MM, MAX_SIDE_MM) || !within(h, MIN_SIDE_MM, MAX_SIDE_MM)) return undefined;
  return { x, y, w, h };
}

/** view.get: the box the frame shows now. */
export function viewGet(args: unknown, ctx: ResponderCtx): Answer {
  if (!noArgs(args)) return fail('bad_args', VIEW_GET);
  const g = ctx.boardGate(VIEW_GET, VIEW_EXPORTS);
  if (refused(g)) return g;
  const v = readViewport(g.w as unknown as ViewWindow);
  const box = v == null ? null : boxOf(v);
  return box == null ? fail('not_applied', `${VIEW_GET}: the view could not be read`) : ok({ x: box.x, y: box.y, w: box.w, h: box.h });
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** view.set: the box in view, whole and centered; answered once the engine shows it. */
export async function viewSet(args: unknown, ctx: ResponderCtx): Promise<Answer> {
  const box = parseBox(args);
  if (box === undefined) return fail('bad_args', VIEW_SET);
  const g = ctx.boardGate(VIEW_SET, VIEW_EXPORTS);
  if (refused(g)) return g;
  const w = g.w as unknown as ViewWindow;
  const cx = (box.x + box.w / 2) * NM_PER_MM;
  const cy = (box.y + box.h / 2) * NM_PER_MM;
  const halfW = (box.w / 2) * NM_PER_MM;
  const halfH = (box.h / 2) * NM_PER_MM;
  try {
    (g.mod.kicadCollabFitViewport as (cx: number, cy: number, halfW: number, halfH: number) => unknown).call(g.mod, cx, cy, halfW, halfH);
  } catch {
    return fail('not_applied', VIEW_SET);
  }
  // The host steered: a fit that was holding would fit the drawing again at the next resize.
  ctx.steered();
  // The fit lands on the engine's next turn: the answer waits until the view's
  // center is the box's, within a thousandth of the box's longer half side.
  const near = Math.max(halfW, halfH) * 1e-3;
  const ms = ctx.timing.viewSetMs ?? VIEW_SET_MS;
  for (let waited = 0; ; waited += POLL_MS) {
    if (ctx.closed()) return fail('not_applied', VIEW_SET);
    const v = readViewport(w);
    if (v != null && Math.abs(v.cx - cx) <= near && Math.abs(v.cy - cy) <= near) return ok();
    if (waited >= ms) return fail('not_applied', `${VIEW_SET}: the view did not move`);
    await sleep(POLL_MS);
  }
}

export default {
  unit: 'view-i',
  frames: ['pcb'],
  frameRefusal: 'view.get and view.set run in a pcb frame',
  ops: {
    [VIEW_GET]: { run: viewGet, passesCheck: true },
    [VIEW_SET]: { run: viewSet },
  },
  capNames: [VIEW_CAP],
  caps: (mod, frame) => (frame === 'pcb' && hasAll(mod, VIEW_EXPORTS) ? [VIEW_CAP] : []),
} satisfies ExtUnit;
