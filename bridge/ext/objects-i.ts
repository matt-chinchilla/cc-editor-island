// Copyright (C) 2026 Circuit Center Inc
// SPDX-License-Identifier: GPL-3.0-or-later
// objects.get, objects.set and objects.light (PROTOCOL.md): what KiCad's
// Appearance panel holds on its Objects and Nets tabs, for a host's own panel
// (the island never shows KiCad's). Each visibility item's box and, for the
// six classes KiCad gives one, its opacity; the board's nets; the nets lit.
//
// Every op runs on three engine exports of train 19 (lane e14):
// kicadBoardObjectsGet answers the whole state as JSON, kicadBoardObjectsSet
// takes the whole change of one press (every item it names, applied in one
// coroutine run with one refresh), kicadBoardNetsHighlight lights the nets it
// names (none clears), as KiCad's own Nets panel does. A set is answered with
// the state read once the engine's apply queue is empty, so the host has the
// engine's own word in one round trip.
//
// The drawing sheet is the one visibility item no host reaches: the island
// stages it hidden (src/stage.ts VISIBLE_ITEMS, HIDDEN_ITEM), as the site's
// viewer draws no page frame, and objects.set refuses its name.
import { fail, hasAll, isObj, noArgs, ok, onlyKeys, refused, type Answer, type ExtUnit, type ResponderCtx } from './contract';

/** The engine exports the three ops call. */
export const OBJECTS_EXPORTS = ['kicadBoardObjectsGet', 'kicadBoardObjectsSet', 'kicadBoardNetsHighlight'] as const;
export const OBJECTS_CAP = 'objects';
export const OBJECTS_GET = 'objects.get';
export const OBJECTS_SET = 'objects.set';
export const OBJECTS_LIGHT = 'objects.light';
/** How long a set or a light waits for the engine's apply queue when the bridge names no objectsMs. */
export const OBJECTS_MS = 3000;
/** At most this many nets lit at once, each name at most this long. */
export const MAX_LIT = 64;
export const MAX_NET_NAME = 1024;

/**
 * The items a host may name: KiCad's visibility items in its own order, the
 * drawing sheet left out. The same list as src/stage.ts VISIBLE_ITEMS (the
 * test holds them equal); not imported from there: the registry loads every
 * unit eagerly, and a unit importing src/stage.ts (which imports the loader's
 * open flow) failed 164 of the responder's tests on 2026-12-03 (project.open
 * answered nothing_to_open), with no other change.
 */
export const ITEMS: readonly string[] = Object.freeze([
  'tracks', 'vias', 'pads', 'zones', 'shapes', 'bitmaps',
  'footprints_front', 'footprints_back', 'footprint_values', 'footprint_references', 'footprint_text', 'footprint_anchors',
  'ly_points', 'ratsnest', 'drc_warnings', 'drc_errors', 'drc_exclusions',
  'locked_item_shadows', 'conflict_shadows', 'board_outline_area', 'grid',
]);

/** The items KiCad gives an opacity (its panel's sliders). */
export const OPACITY_ITEMS: readonly string[] = Object.freeze(['tracks', 'vias', 'pads', 'zones', 'shapes', 'bitmaps']);
/** The one item KiCad's panel gives no box: Filled Shapes has a slider alone. */
export const NO_BOX_ITEMS: readonly string[] = Object.freeze(['shapes']);

/** One item as the host sends it or the engine answers it. */
export interface ItemState { visible?: boolean; opacity?: number }
export interface NetRow { code: number; name: string }
export interface ObjectsState { items: Record<string, ItemState>; nets: NetRow[]; lit: string[] }

const opacityIn = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;

/**
 * One item's value read closed: an object of the keys that item takes, at
 * least one of them: `visible` (a boolean) for every item but shapes,
 * `opacity` (0 to 1) for the six KiCad gives a slider. Null for any other.
 */
export function readItem(name: string, value: unknown): ItemState | null {
  if (!ITEMS.includes(name) || !isObj(value) || Object.keys(value).length === 0) return null;
  const keys = [...(NO_BOX_ITEMS.includes(name) ? [] : ['visible']), ...(OPACITY_ITEMS.includes(name) ? ['opacity'] : [])];
  if (!onlyKeys(value, keys)) return null;
  const out: ItemState = {};
  if ('visible' in value) {
    if (typeof value.visible !== 'boolean') return null;
    out.visible = value.visible;
  }
  if ('opacity' in value) {
    if (!opacityIn(value.opacity)) return null;
    out.opacity = value.opacity;
  }
  return out;
}

/** objects.set's args read closed: exactly `{ items }`, a non-empty map of items, each read by readItem. Undefined for args it refuses. */
export function parseSet(args: unknown): Record<string, ItemState> | undefined {
  if (!isObj(args) || Object.getPrototypeOf(args) !== Object.prototype || !onlyKeys(args, ['items']) || !isObj(args.items)) return undefined;
  const entries = Object.entries(args.items);
  if (entries.length === 0) return undefined;
  const items: Record<string, ItemState> = {};
  for (const [name, value] of entries) {
    const item = readItem(name, value);
    if (item == null) return undefined;
    items[name] = item;
  }
  return items;
}

/** objects.light's args read closed: exactly `{ nets }`, the names (none clears), each a non-empty string, no more than MAX_LIT. Undefined for args it refuses. */
export function parseLight(args: unknown): string[] | undefined {
  if (!isObj(args) || Object.getPrototypeOf(args) !== Object.prototype || !onlyKeys(args, ['nets']) || !Array.isArray(args.nets)) return undefined;
  const nets = args.nets as unknown[];
  if (nets.length > MAX_LIT || !nets.every((n): n is string => typeof n === 'string' && n !== '' && n.length <= MAX_NET_NAME)) return undefined;
  return [...new Set(nets)];
}

/**
 * The engine's answer read: the items a host may see (the drawing sheet left
 * out, an item of a shape this island does not know dropped), the nets above
 * zero, the lit names. Null for an answer that is no state.
 */
export function readState(text: unknown): ObjectsState | null {
  if (typeof text !== 'string' || text === '') return null;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObj(json) || !isObj(json.items) || !Array.isArray(json.nets) || !Array.isArray(json.lit)) return null;
  const items: Record<string, ItemState> = {};
  for (const name of ITEMS) {
    const item = readItem(name, json.items[name]);
    if (item != null) items[name] = item;
  }
  const nets = (json.nets as unknown[]).flatMap((n): NetRow[] =>
    isObj(n) && Number.isInteger(n.code) && (n.code as number) > 0 && typeof n.name === 'string' ? [{ code: n.code as number, name: n.name }] : []);
  const lit = (json.lit as unknown[]).filter((n): n is string => typeof n === 'string' && n !== '');
  return { items, nets, lit };
}

function stateAnswer(mod: Record<string, unknown>, op: string): Answer {
  let text: unknown;
  try {
    text = (mod.kicadBoardObjectsGet as () => unknown).call(mod);
  } catch {
    return fail('island_error', op);
  }
  const state = readState(text);
  return state == null ? fail('island_error', `${op}: the engine's state could not be read`) : ok({ items: state.items, nets: state.nets, lit: state.lit });
}

/** objects.get: the state now. */
export function objectsGet(args: unknown, ctx: ResponderCtx): Answer {
  if (!noArgs(args)) return fail('bad_args', OBJECTS_GET);
  const g = ctx.boardGate(OBJECTS_GET, OBJECTS_EXPORTS);
  if (refused(g)) return g;
  return stateAnswer(g.mod, OBJECTS_GET);
}

/** One engine call that queues an apply, then the state once the queue is empty. */
async function applyThen(op: string, ctx: ResponderCtx, call: (mod: Record<string, unknown>) => unknown, refusal: string): Promise<Answer> {
  const g = ctx.boardGate(op, OBJECTS_EXPORTS);
  if (refused(g)) return g;
  let taken: unknown;
  try {
    taken = call(g.mod);
  } catch {
    return fail('not_applied', op);
  }
  if (taken !== true) return fail('not_applied', `${op}: ${refusal}`);
  if (!(await ctx.applyIdle(ctx.timing.objectsMs ?? OBJECTS_MS))) return fail('not_applied', `${op}: the engine did not apply the change in time`);
  if (ctx.closed()) return fail('not_applied', op);
  return stateAnswer(g.mod, op);
}

/** objects.set: the items' boxes and opacities, the whole press in one engine call. */
export function objectsSet(args: unknown, ctx: ResponderCtx): Promise<Answer> | Answer {
  const items = parseSet(args);
  if (items === undefined) return fail('bad_args', OBJECTS_SET);
  const patch = JSON.stringify(items);
  return applyThen(OBJECTS_SET, ctx, (mod) => (mod.kicadBoardObjectsSet as (p: string) => unknown).call(mod, patch), 'the engine refused the change');
}

/** objects.light: the nets named lit, the others dimmed; none clears. */
export function objectsLight(args: unknown, ctx: ResponderCtx): Promise<Answer> | Answer {
  const nets = parseLight(args);
  if (nets === undefined) return fail('bad_args', OBJECTS_LIGHT);
  const names = JSON.stringify(nets);
  return applyThen(OBJECTS_LIGHT, ctx, (mod) => (mod.kicadBoardNetsHighlight as (n: string) => unknown).call(mod, names), 'a net this board does not have');
}

export default {
  unit: 'objects-i',
  frames: ['pcb'],
  frameRefusal: 'objects.get, objects.set and objects.light run in a pcb frame',
  ops: {
    [OBJECTS_GET]: { run: objectsGet, passesCheck: true },
    [OBJECTS_SET]: { run: objectsSet },
    [OBJECTS_LIGHT]: { run: objectsLight },
  },
  capNames: [OBJECTS_CAP],
  caps: (mod, frame) => (frame === 'pcb' && hasAll(mod, OBJECTS_EXPORTS) ? [OBJECTS_CAP] : []),
} satisfies ExtUnit;
