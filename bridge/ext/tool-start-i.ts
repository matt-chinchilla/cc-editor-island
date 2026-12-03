// Copyright (C) 2026 Circuit Center Inc
// SPDX-License-Identifier: GPL-3.0-or-later
// tool.start (PROTOCOL.md): one of KiCad's tool actions started by name as
// KiCad's own toolbar button starts it, with no position. A host's tool
// button that sends the tool's key instead (key.press) starts it as the key
// does: KiCad gives a key's action the cursor's place, and a tool that primes
// on a place (the router, the wire and line tools) begins at once wherever the
// pointer last stood on the drawing. A reader who pressed a button of the
// host's own had the pointer nowhere near where they meant to start, so the
// tool grabbed whatever lay there (found on the board's Track tool,
// 2026-12-03). The engine export is kicadStartTool (engine build T19c).
import { ACTION_RE, heldTaken } from '../held';
import { fail, hasAll, isObj, ok, onlyKeys, type Answer, type ExtUnit, type ResponderCtx } from './contract';
import { doorOf } from './m1-i/doors';

export const TOOL_START = 'tool.start';
export const TOOL_START_CAP = 'toolStart';
export const TOOL_START_EXPORTS = ['kicadStartTool'] as const;
/** The frames with tools a host starts from buttons of its own. */
export const TOOL_START_FRAMES = ['sch', 'pcb', 'symedit', 'fpedit', 'ds'] as const;

const code = (v: unknown): number => (typeof v === 'number' && Number.isInteger(v) ? v : -1);

/** tool.start: the checks of action.run, in its order, then the engine. */
export function toolStart(args: unknown, ctx: ResponderCtx): Answer {
  if (!isObj(args) || !onlyKeys(args, ['name']) || typeof args.name !== 'string' || !ACTION_RE.test(args.name)) return fail('bad_args', TOOL_START);
  const name = args.name;
  // The engine never asks whether an action is held when it starts one by name: the island refuses first.
  if (heldTaken(name, ctx.frame, ctx.caps(), ctx.heldRows())) return fail('held', name);
  if (!hasAll(ctx.mod(), TOOL_START_EXPORTS)) return fail('unsupported', TOOL_START_EXPORTS[0]);
  if (!ctx.hasDocument()) return fail('not_ready', TOOL_START);
  if (doorOf(name, ctx.frame, ctx.caps(), ctx.heldRows()) == null) return fail('unsupported', `${name} opens a window of KiCad's with no door in this frame`);
  if (ctx.engineBusy() || ctx.keysBlocked() || ctx.placeHanging()) return fail('busy', TOOL_START);
  let r: number;
  try { r = code((ctx.mod()?.kicadStartTool as (n: string) => unknown)(name)); } catch { return fail('island_error', TOOL_START); }
  switch (r) {
    case 0: return ok();
    case 1: return fail('unknown_action', name);
    case 3: return fail('busy', TOOL_START);
    case 4: return fail('not_ready', TOOL_START);
    default: return fail('island_error', `${TOOL_START}: the engine answered ${r}`);
  }
}

export default {
  unit: 'tool-start-i',
  frames: [...TOOL_START_FRAMES],
  frameRefusal: 'tool.start runs in an editor frame',
  // Queued, as key.press and action.run are.
  ops: { [TOOL_START]: { run: toolStart } },
  capNames: [TOOL_START_CAP],
  caps: (mod, frame) => ((TOOL_START_FRAMES as readonly string[]).includes(frame) && hasAll(mod, TOOL_START_EXPORTS) ? [TOOL_START_CAP] : []),
} satisfies ExtUnit;
