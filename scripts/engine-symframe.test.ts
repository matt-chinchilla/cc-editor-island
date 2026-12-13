// Copyright (C) 2026 Circuit Center Inc
// SPDX-License-Identifier: GPL-3.0-or-later
// The pinned engine's symbol editor frame frees a host symbol's screen ONCE
// (engine build T20). Before it, SYMBOL_EDIT_FRAME's destructor ran KiCad's own
// branch for a placed symbol first: that branch freed the screen and left the
// frame naming it, and the host block after it read the freed screen back from
// GetScreen() and freed it again. The second free called through the freed
// object's vtable, so each time the host let go of a frame holding a placed
// symbol the engine raised "RuntimeError: table index is out of bounds", or,
// where the freed memory had not been used again, ran whatever that slot held
// and said nothing (tests/e2e/symedit.spec.ts passes on such an engine, so it
// cannot guard this alone).
//
// So this reads the destructor at the KiCad commit PIN.json pins, from the
// clone the engine is built from (CC_ENGINE_ROOT), and fails unless the host
// block stands before KiCad's own. Skipped where that clone is not at hand.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const pin = JSON.parse(readFileSync(new URL('../PIN.json', import.meta.url), 'utf8')) as { engine: { build?: { kicad?: string } } };
const kicad = pin.engine.build?.kicad ?? null;
const clone = join(process.env.CC_ENGINE_ROOT ?? '/home/matthew/cc-engine', 'kicad-source-mirror');

function sourceAtPin(path: string): string | null {
  if (kicad == null || !existsSync(clone)) return null;
  try {
    return execFileSync('git', ['-C', clone, 'show', `${kicad}:${path}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

describe('the pinned engine: the symbol editor frame as it goes', () => {
  const source = sourceAtPin('eeschema/symbol_editor/symbol_edit_frame.cpp');

  it.skipIf(source == null)('frees a host symbol\'s screen once: the host block runs before KiCad\'s own branch for a placed symbol', () => {
    const text = source ?? '';
    const start = text.indexOf('SYMBOL_EDIT_FRAME::~SYMBOL_EDIT_FRAME()');
    expect(start).toBeGreaterThan(0);
    const body = text.slice(start, text.indexOf('\n}\n', start));
    const host = body.indexOf('if( m_ccHost )');
    const own = body.indexOf('if( IsSymbolFromSchematic() )');
    expect(host).toBeGreaterThan(0);
    expect(own).toBeGreaterThan(0);
    // The host block first, and it ends the placed state, so KiCad's branch never runs after it.
    expect(host).toBeLessThan(own);
    const hostBlock = body.slice(host, own);
    expect(hostBlock).toContain('m_isSymbolFromSchematic = false;');
    // The frame stops naming the screen before it is freed.
    expect(hostBlock.indexOf('SetScreen( m_dummyScreen );')).toBeGreaterThan(0);
    expect(hostBlock.indexOf('SetScreen( m_dummyScreen );')).toBeLessThan(hostBlock.indexOf('delete screen;'));
  });
});
