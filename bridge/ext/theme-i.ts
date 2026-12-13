// Copyright (C) 2026 Circuit Center Inc
// SPDX-License-Identifier: GPL-3.0-or-later
// theme.set (PROTOCOL.md): the running frame repaints in the canvas colors the
// host sends, live, with the document and the view kept. The host sends a
// whole KiCad color theme (the shape of theme/colors/circuitcenter.json); the
// island writes it into the engine's colors folder under a fresh name and
// switches to it through the engine's kicadSetColorTheme, the path KiCad's own
// Preferences dialog takes (pcbjam wasm/bindings/pcbjam_theme.h: the frame's
// app settings take the name, then CommonSettingsChanged reloads the colors
// into the painter and recaches the view). KiCad loads a theme it has not met
// from its file on demand (SETTINGS_MANAGER::GetColorSettings) and keeps it by
// name, and the engine skips a switch to the name it holds, so every set takes
// a name of its own; the file before it is removed once the new one shows.
// null brings the palette back (the seeded circuitcenter theme).
//
// Whether a frame takes the switch is one rule, switchesIn, read from the
// engine the island is built with. Engine build T18b's switch reaches the
// schematic and board editors only (kicad_editor_embind.cpp setColorTheme:
// pcbFrame() and schFrame() are the top window as PCB_EDIT_FRAME or
// SCH_EDIT_FRAME); from build T18c it reaches the symbol, footprint and
// drawing sheet editors too, and no longer flips the chrome's light or dark look. The switch has the same export name on both, so
// the engine says which it is only through its build: PIN.json's
// engine.build.pcbjam, compiled in (vite.config.ts __ENGINE_PCBJAM__), read
// against the two lists below (a unit test fails while the pinned build is in
// neither). A frame the switch does not reach answers theme_frame. Every set
// that applied is kept on the island's origin (theme/kept.ts) and every frame
// boots in the kept colors (theme/seeds.ts).
//
// The drawing sheet editor wears its own palette, the sheet theme
// (theme/sheet-theme.ts): a set there lays the sheet color over the colors
// received, and null brings back the sheet theme over the palette, under a
// fresh name like any set (the name circuitcenter-sheet may hold kept colors
// from the boot, and the engine skips a switch to the name it holds).
//
// A burst (a color picker) is coalesced: the op is answered off the request
// queue, every set joins one wait, and the island applies the newest set only,
// one switch at a time; every set that waited is answered with that switch's
// outcome.
import { fail, hasAll, isObj, ok, onlyKeys, type Answer, type ExtUnit, type ResponderCtx } from './contract';
import type { Frame } from '../../src/types';
import { KEPT_THEME, keepTheme, readTheme, themeFileText, type ThemeJson } from '../../theme/kept';
import { sheetThemeOf } from '../../theme/sheet-theme';
import paletteText from '../../theme/colors/circuitcenter.json?raw';

/** PIN.json engine.build.pcbjam of the engine the island is built with ('' for none), compiled in by vite.config.ts. */
declare const __ENGINE_PCBJAM__: string;
export const ENGINE_PCBJAM: string = typeof __ENGINE_PCBJAM__ === 'string' ? __ENGINE_PCBJAM__ : '';
/** The engine build switchesIn reads when it is given none: the compiled in one (the unit tests set another). */
export const THEME_ENGINE: { build: string } = { build: ENGINE_PCBJAM };

export { MAX_THEME_BYTES, themeFileText, type ThemeJson } from '../../theme/kept';
/** The engine exports theme.set calls: the switch, and the apply queue it waits on. */
export const THEME_EXPORTS = ['kicadSetColorTheme', 'kicadCollabBusy'] as const;
export const THEME_CAP = 'theme';
export const THEME_OP = 'theme.set';
/** The frames whose editor every engine's switch reaches: the schematic and board editors. */
export const SWITCH_FRAMES: readonly string[] = ['sch', 'pcb'];
/** The frames whose editor the switch reaches on an engine of EVERY_FRAME_BUILDS. */
export const EVERY_FRAME: readonly string[] = ['sch', 'pcb', 'symedit', 'fpedit', 'ds'];
/** The engine builds (pcbjam commit) whose switch reaches every frame: the theme build (T18c, pcbjam 51b0706), whose switch also keeps the chrome's light or dark look, and the builds made from it (T19b, pcbjam 27ca938: the layer bridge's one pass and the board's objects; T19c, pcbjam 98d8194: a tool started with no position and the router's Allow DRC violations; T19d, pcbjam 96823c9: the WASM drag thresholds; T19g, pcbjam ed38ddd: the router's press and drag; T20, pcbjam 5407069: the symbol editor frame's close and the bitmaps' readback). */
export const EVERY_FRAME_BUILDS: readonly string[] = ['51b07066fde786f3ca1ffef337c419fdbbb4c61c', '27ca9389d6bf0d93d5aa0c22ac2e32b3c748f9d1', '98d819485357f701da9efb7d99ec6eb30bd8b717', '96823c930000ecc05a704b29e6dedf6edcda0f46', 'ed38ddd233cfcb5f45a4eafbd6315a56b235760d', '540706967ce6cbc0eae66cf3011fb738afecd77b'];
/** The engine builds known to switch the schematic and board editors only: T18b. Any build in neither list is taken as this. */
export const SCH_PCB_BUILDS: readonly string[] = ['01c552e7a89beca3ebd9907707c0fb760b7c8ebe'];
/** The drawing sheet editor's frame. */
const DS_FRAME = 'ds';
/** The seeded palette's name (theme/seeds.ts colorTheme): what null brings back. */
export const PALETTE_THEME = 'circuitcenter';
/** The stem of every theme the host sent: `<stem><n>.json` under the colors folder (n 0 is the kept theme a boot selects). */
export const LIVE_STEM = 'cc-host-theme-';
/** The engine's apply queue is waited for at most this long when the bridge names no themeMs. */
export const THEME_MS = 15_000;
/** The answer of a set that applied (the contract's shape). */
const THEME_OK = { ok: true };
/** After the switch the answer waits this long at most for the engine's frame to paint. */
const PAINT_MS = 250;

/** The one rule: this engine (its exports, and its build) switches the canvas colors of a running frame of this kind. */
export function switchesIn(mod: Record<string, unknown> | null | undefined, frame: Frame | string, build: string = THEME_ENGINE.build): boolean {
  const frames = EVERY_FRAME_BUILDS.includes(build) ? EVERY_FRAME : SWITCH_FRAMES;
  return frames.includes(frame) && hasAll(mod, THEME_EXPORTS);
}

/**
 * theme.set's args read closed: `{ colors }`, where colors is null or a theme
 * (theme/kept.ts readTheme). Answers the colors (null for the palette), or
 * undefined for args it refuses.
 */
export function parseThemeArgs(args: unknown): ThemeJson | null | undefined {
  if (!isObj(args) || Object.getPrototypeOf(args) !== Object.prototype || !onlyKeys(args, ['colors']) || !Object.prototype.hasOwnProperty.call(args, 'colors')) return undefined;
  if (args.colors === null) return null;
  return readTheme(args.colors) ?? undefined;
}

interface Waiter { resolve(a: Answer): void }
interface Pending { colors: ThemeJson | null; waiters: Waiter[] }
interface ThemeState {
  /** The set waiting for its switch (the newest one; every older one waiting joined it). */
  pending: Pending | null;
  /** A switch runs now. */
  running: boolean;
  /** The frame shows the host's colors (a set, or the kept colors it booted in). */
  host: boolean;
  /** The island's theme file the frame's theme name is (removed when the frame leaves it), null for a seeded name. */
  file: string | null;
  /** The text of the theme file the frame shows while it shows the host's colors (what it booted in, or the
   *  last set applied); null when it shows the palette or the text is not known (a ds frame's sheet theme). */
  shown: string | null;
  /** The last fresh number given. */
  seq: number;
}

const STATES = new WeakMap<ResponderCtx, ThemeState>();
/** The frame's state, made at its first set: a frame that booted in the kept theme shows the host's colors. */
async function stateOf(ctx: ResponderCtx): Promise<ThemeState> {
  let s = STATES.get(ctx);
  if (s == null) {
    let booted = false;
    let shown: string | null = null;
    try {
      const kept = `${await colorsDir()}/${KEPT_THEME}.json`;
      booted = ctx.fs()?.analyzePath(kept).exists === true;
      // What the boot seeded and the frame started in (theme/seeds.ts): a set of the same colors has nothing to switch.
      if (booted && ctx.frame !== DS_FRAME) {
        const text = (ctx.fs() as unknown as { readFile(p: string, o: { encoding: 'utf8' }): unknown }).readFile(kept, { encoding: 'utf8' });
        shown = typeof text === 'string' ? text : null;
      }
    } catch { shown = null; }
    // In a ds frame the kept colors are under the seeded sheet theme's name, never the island's file.
    s = STATES.get(ctx) ?? { pending: null, running: false, host: booted, file: booted && ctx.frame !== DS_FRAME ? KEPT_THEME : null, shown, seq: 0 };
    STATES.set(ctx, s);
  }
  return s;
}

const themeMs = (ctx: ResponderCtx): number => ctx.timing.themeMs ?? THEME_MS;

/** The engine's colors folder (the loader's config dir), read at request time: the loader's constants reach src/frames.ts. */
async function colorsDir(): Promise<string> {
  const { KICAD_CONFIG_DIR } = await import('../../loader/src/wasm/constants');
  return `${KICAD_CONFIG_DIR}/colors`;
}

/** Two frames of the engine's window, at most PAINT_MS: the switch's repaint reaches the screen. */
async function painted(ctx: ResponderCtx): Promise<void> {
  const w = ctx.win() as unknown as { requestAnimationFrame?: (fn: () => void) => number } | null;
  const raf = w?.requestAnimationFrame;
  if (typeof raf !== 'function') return;
  const frame = () => new Promise<void>((r) => { try { raf.call(w, () => r()); } catch { r(); } });
  await ctx.withTimeout(frame().then(frame), PAINT_MS);
}

/** Waits until no request on the queue is in flight, at most `ms`: false when one still is. */
async function queueIdle(ctx: ResponderCtx, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  const poll = ctx.timing.applyPollMs ?? 20;
  while (ctx.inFlight() > 0) {
    if (ctx.closed() || Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, poll));
  }
  return true;
}

/**
 * One switch: the checks that need the engine now (busy while a request on
 * the queue stays in flight past the time limit, a load is parked, an import
 * or a check runs, or a popup menu or a dialog is up),
 * then the file, the engine's switch, its apply queue emptied and a paint.
 */
async function applyOne(colors: ThemeJson | null, ctx: ResponderCtx, s: ThemeState): Promise<Answer> {
  const op = THEME_OP;
  if (ctx.closed()) return fail('not_ready', op);
  const mod = ctx.mod();
  const fs = ctx.fs();
  if (mod == null || fs == null || !ctx.ready()) return fail('not_ready', op);
  const missing = THEME_EXPORTS.find((n) => typeof mod[n] !== 'function');
  if (missing != null) return fail('unsupported', missing);
  // The colors the frame already shows (it booted in them, or they were the last set applied): nothing to
  // switch. The host sends its theme at every ready, and a switch rebuilds KiCad's hidden menus, toolbars and
  // Appearance pane (measured 2026-12-03: 0.75 s in a board frame, 0.3 s in a schematic frame, at every start).
  if (colors != null && ctx.frame !== DS_FRAME && s.host && s.shown != null && s.shown === themeFileText(colors)) {
    keepTheme(colors);
    return ok(THEME_OK);
  }
  // Behind every request on the queue that came before it (a set sent after an open shows on the opened drawing).
  if (!(await queueIdle(ctx, themeMs(ctx)))) return fail('busy', op);
  if (ctx.engineBusy() || ctx.importing() || ctx.checking() || ctx.keysBlocked()) return fail('busy', op);
  // The palette while it shows: nothing to switch (a switch would only rebuild KiCad's hidden menus).
  if (colors == null && !s.host) {
    keepTheme(null);
    return ok(THEME_OK);
  }
  const ds = ctx.frame === DS_FRAME;
  // The file to write and the name to switch to: a fresh file for colors, and for the drawing sheet editor's palette.
  let text: string | null = null;
  if (colors != null) text = ds ? sheetThemeOf(themeFileText(colors)) : themeFileText(colors);
  else if (ds) text = sheetThemeOf(paletteText);
  let name = PALETTE_THEME;
  let dir = '';
  try {
    dir = await colorsDir();
    if (text != null) {
      s.seq += 1;
      name = `${LIVE_STEM}${s.seq}`;
      fs.mkdirTree(dir);
      fs.writeFile(`${dir}/${name}.json`, text);
    }
  } catch (err) {
    return fail('island_error', err instanceof Error ? err.message : String(err));
  }
  const t0 = Date.now();
  try {
    (mod.kicadSetColorTheme as (n: string) => unknown)(name);
  } catch (err) {
    return fail('island_error', err instanceof Error ? err.message : String(err));
  }
  if (!(await ctx.applyIdle(themeMs(ctx)))) return fail('not_applied', op);
  const before = s.file;
  s.file = text == null ? null : name;
  s.host = colors != null;
  s.shown = colors != null && !ds ? text : null;
  // Kept for every frame's next boot; null forgets it.
  keepTheme(colors);
  await painted(ctx);
  // The theme before this one is in KiCad's memory by name; its file is no longer read.
  if (before != null && before !== s.file) {
    try {
      if (fs.analyzePath(`${dir}/${before}.json`).exists) fs.unlink(`${dir}/${before}.json`);
    } catch { /* a file left behind is only a file */ }
  }
  ctx.log('[theme]', colors == null ? 'palette' : name, `${Date.now() - t0} ms`);
  return ok(THEME_OK);
}

/** Runs the newest waiting set until none waits; one runner at a time. */
async function drain(ctx: ResponderCtx, s: ThemeState): Promise<void> {
  if (s.running) return;
  s.running = true;
  try {
    while (s.pending != null) {
      const p = s.pending;
      s.pending = null;
      let answer: Answer;
      try { answer = await applyOne(p.colors, ctx, s); } catch (err) { answer = fail('island_error', err instanceof Error ? err.message : String(err)); }
      for (const w of p.waiters) w.resolve(answer);
    }
  } finally {
    s.running = false;
  }
}

/**
 * theme.set: the args first (bad_args), then the engine (not_ready before
 * ev.ready, unsupported naming the first missing export), then the frame
 * (theme_frame where the engine's switch does not reach). The set then waits
 * for its switch: a set that arrives while another waits replaces it, and
 * both are answered with the newest one's outcome.
 */
export async function themeSet(args: unknown, ctx: ResponderCtx): Promise<Answer> {
  const op = THEME_OP;
  const colors = parseThemeArgs(args);
  if (colors === undefined) return fail('bad_args', op);
  if (!ctx.ready()) return fail('not_ready', op);
  const mod = ctx.mod();
  const missing = THEME_EXPORTS.find((n) => mod == null || typeof mod[n] !== 'function');
  if (missing != null) return fail('unsupported', missing);
  if (!switchesIn(mod, ctx.frame)) return fail('theme_frame', `the canvas colors of a ${ctx.frame} frame change at its next boot`);
  const s = await stateOf(ctx);
  return new Promise<Answer>((resolve) => {
    const waiters = s.pending?.waiters ?? [];
    waiters.push({ resolve });
    s.pending = { colors, waiters };
    void drain(ctx, s);
  });
}

export default {
  unit: 'theme-i',
  capNames: [THEME_CAP],
  caps: (mod, frame) => (switchesIn(mod, frame) ? [THEME_CAP] : []),
  ops: {
    // Off the request queue: a burst must be seen whole to keep only its newest set.
    [THEME_OP]: { run: themeSet, now: true },
  },
} satisfies ExtUnit;
