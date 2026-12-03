// Copyright (C) 2026 Circuit Center Inc
// SPDX-License-Identifier: GPL-3.0-or-later
// tool-start-i: tool.start starts a tool by name through the engine's
// kicadStartTool (as KiCad's toolbar button, with no position), never
// kicadRunAction (as a key, at the pointer), behind the cap toolStart.
import { describe, expect, it, vi } from 'vitest';
import type { Frame } from '../../src/types';
import type { ResponderCtx } from './contract';
import { REGISTRY } from './registry';
import unit, { toolStart, TOOL_START, TOOL_START_CAP } from './tool-start-i';

const ROUTE = 'pcbnew.InteractiveRouter.SingleTrack';
const ans = (code: string, message: string = TOOL_START) => ({ ok: false, code, message });

function ctxOf(frame: Frame, mod: Record<string, unknown>, o: { caps?: string[]; doc?: boolean; busy?: boolean; blocked?: boolean; hanging?: boolean; held?: Array<{ action: string; frames: Frame[]; cap: string }> } = {}) {
  return {
    frame,
    mod: () => mod,
    caps: () => o.caps ?? [TOOL_START_CAP],
    heldRows: () => o.held ?? [],
    hasDocument: () => o.doc !== false,
    engineBusy: () => o.busy === true,
    keysBlocked: () => o.blocked === true,
    placeHanging: () => o.hanging === true,
  } as unknown as ResponderCtx;
}
const engine = (answer = 0) => ({ kicadStartTool: vi.fn(() => answer), kicadRunAction: vi.fn(() => 0) });

describe('tool-start-i in the registry', () => {
  it('loads with no problem, adds tool.start queued, and claims the cap toolStart', () => {
    // The whole registry: the symbol, footprint and drawing sheet frames are other units' to define.
    expect(REGISTRY.problems).toEqual([]);
    expect(REGISTRY.ops.get(TOOL_START)?.unit).toBe('tool-start-i');
    expect(REGISTRY.ops.get(TOOL_START)?.op.now).toBeUndefined();
    expect(REGISTRY.capNames.get(TOOL_START_CAP)).toBe('tool-start-i');
    expect(unit.capNames).toEqual([TOOL_START_CAP]);
  });

  it('lists the cap in every editor frame of an engine with kicadStartTool, and on no older engine', () => {
    for (const f of ['sch', 'pcb', 'symedit', 'fpedit', 'ds'] as const) expect(unit.caps(engine(), f), f).toEqual([TOOL_START_CAP]);
    expect(unit.caps({ kicadRunAction: () => 0 }, 'pcb')).toEqual([]);
  });
});

describe('tool.start', () => {
  it('starts the tool through kicadStartTool, never the run that carries the pointer', () => {
    const mod = engine();
    expect(toolStart({ name: ROUTE }, ctxOf('pcb', mod))).toEqual({ ok: true, result: {} });
    expect(mod.kicadStartTool).toHaveBeenCalledWith(ROUTE);
    expect(mod.kicadRunAction).not.toHaveBeenCalled();
  });

  it('refuses closed args, a held action before the engine, an engine without the export, and no document', () => {
    const mod = engine();
    expect(toolStart({ name: 'no' }, ctxOf('pcb', mod))).toEqual(ans('bad_args'));
    expect(toolStart({ name: ROUTE, at: 1 }, ctxOf('pcb', mod))).toEqual(ans('bad_args'));
    expect(toolStart(undefined, ctxOf('pcb', mod))).toEqual(ans('bad_args'));
    const held = [{ action: ROUTE, frames: ['pcb' as Frame], cap: 'x' }];
    expect(toolStart({ name: ROUTE }, ctxOf('pcb', mod, { caps: ['x'], held }))).toEqual(ans('held', ROUTE));
    expect(mod.kicadStartTool).not.toHaveBeenCalled();
    expect(toolStart({ name: ROUTE }, ctxOf('pcb', { kicadRunAction: () => 0 }))).toEqual(ans('unsupported', 'kicadStartTool'));
    expect(toolStart({ name: ROUTE }, ctxOf('pcb', mod, { doc: false }))).toEqual(ans('not_ready'));
  });

  it('answers busy while a load runs, keys are blocked or an item hangs, and maps the engine\'s codes', () => {
    for (const o of [{ busy: true }, { blocked: true }, { hanging: true }]) expect(toolStart({ name: ROUTE }, ctxOf('pcb', engine(), o))).toEqual(ans('busy'));
    expect(toolStart({ name: ROUTE }, ctxOf('pcb', engine(1)))).toEqual(ans('unknown_action', ROUTE));
    expect(toolStart({ name: ROUTE }, ctxOf('pcb', engine(3)))).toEqual(ans('busy'));
    expect(toolStart({ name: ROUTE }, ctxOf('pcb', engine(4)))).toEqual(ans('not_ready'));
    expect(toolStart({ name: ROUTE }, ctxOf('pcb', engine(9)))).toMatchObject({ code: 'island_error' });
    expect(toolStart({ name: ROUTE }, ctxOf('pcb', { kicadStartTool: () => { throw new Error('x'); } }))).toEqual(ans('island_error'));
  });
});
