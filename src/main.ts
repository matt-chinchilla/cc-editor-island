// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (c) 2026 Chirichella Inc.
// The island entry (spec section 4): refuse to boot at top level or on an
// unknown host, post cc.hello BEFORE the engine boots, wrap window.open
// BEFORE wx.js loads, probe the browser (the library mirror's manifest is
// read meanwhile, libs.ts), boot the one frame, wait for the engine's frame,
// then hand the window to the responder. The engine is released by the
// shutdown op or on pagehide (teardown.ts).
//
// OOM: the loader's createOomWatch is deliberately NOT started. Its recovery
// reloads this frame in place with ?oomRetry=N (or opens a new tab under
// ?oomStrategy=newtab) behind the host's back, and it keys its retry chain on
// localStorage, which a cross-origin frame gets partitioned. An out-of-memory
// here ends at the fatal screen with ev.state {phase:'fatal', detail:'memory'};
// the host owns the frame and decides whether to reload it.
import { probeCapabilities } from '../loader/src/preflight/capabilities';
import { looksLikeOom } from '../loader/src/recovery/oom-watch';
import { bootKicadTool } from '../loader/src/wasm/boot';
import { PROJECT_FOLDER, startResponder } from '../bridge/responder';
import { seedsFor } from '../theme/seeds';
import { readKept } from '../theme/kept';
import { engineBase } from './assets';
import { parentOriginFor, parseBoot } from './cc-config';
import { createFatalGate } from './fatal';
import { cleanDetail, hideScreens, showScreen } from './screens';
import { statusFatal } from './status';
import type { Frame } from './types';
import { framePickKind, framePicks, frameForToolName, frameToken, frameTool, hostToolFor } from './frames';
import { installQuitHandler } from './quit';
import { installEngineTeardown, isShutdownError, teardownOnPagehide } from './teardown';
import { bootHeartbeat } from './boot-heartbeat';
import { installUnloadQuiet } from './unload-quiet';
import { installWindowOpenWrapper } from './window-open';
import { capturePointerOnPress, focusCanvas, focusFrameOnPress } from './keys';
import { islandLibs, warmUpOnEnumerate, type LibsChoice } from './libs';
import { quietWarmUp } from './picker';
import { createProjectLibs, withProjectLibs } from './project-libs';
import { installSimService } from './sim-service';
import { bootsCanvasOnly, hideChromeThenReveal, setBootInput, watchStageGl, watchStagePaint } from './reveal';
import { hostToolSlot, type HostToolWindow } from '../bridge/hostTool';

declare const __ISLAND_TAG__: string;      // define'd by vite.config.ts from PIN.json
declare const __KICAD_VERSION__: string;   // define'd by vite.config.ts
declare const __LIBS_TAG__: string;        // define'd by vite.config.ts from PIN.json libs.tag
declare const __SIM_WASM_BYTES__: number;   // define'd by vite.config.ts from PIN.json (0: no simulator service)
declare const __OCC_WASM_BYTES__: number;   // define'd by vite.config.ts from PIN.json (0: no 3D service)

/**
 * The 3D service's installer (src/occ-service.ts, wave unit 3d-i1, the
 * sim-service pattern), read by glob so this file builds before that unit
 * lands: no file, no installer, no service.
 */
const OCC_SERVICE = import.meta.glob<{ installOccService?: (opts: { base: string; wasmBytes: number; log: (m: string) => void }) => unknown }>('./occ-service.ts', { eager: true })['./occ-service.ts'];

/** How long the engine may take, after its scripts ran, to show its editor frame. */
const ENGINE_UP_TIMEOUT_MS = 180_000;

/**
 * kicadWebOpenTool receives a tool name, sometimes a path, sometimes with
 * .exe; a wave unit's frame adds its own names, and a unit's host tool (one
 * that boots no frame, as pcb_calculator) its host name (src/frames.ts).
 */
function frameForTool(raw: string): Frame | string | null {
  return frameForToolName(raw) ?? hostToolFor(raw);
}

/**
 * The WebGL canvas the frame shows: wx.js parents KiCad's GL canvases under
 * #window-container, the drawing's laid over the whole stage once the chrome
 * is hidden, the others hidden or empty.
 */
function isGlStage(canvas: unknown): boolean {
  if (!(canvas instanceof HTMLCanvasElement) || !canvas.isConnected || canvas.closest('#window-container') == null) return false;
  const style = getComputedStyle(canvas);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  const r = canvas.getBoundingClientRect();
  return r.width * r.height >= 0.5 * window.innerWidth * window.innerHeight;
}

/** The runtime is initialized and a KiCad frame is on screen (the open flow's own readiness test). */
async function engineUp(win: ToolWindow, timeoutMs: number, canceled: () => boolean): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    if (canceled()) return false;
    const frames = win.wxElementRegistry?.findAll({ visible: true }) ?? [];
    if (win.FS != null && frames.some((e) => /Frame$/.test(e.typeName) || e.name.endsWith('Frame'))) return true;
    if (performance.now() >= deadline) return false;
    // A short look: at 200 ms a frame that was up waited a tenth of a second more at every start, on the average.
    await new Promise((r) => setTimeout(r, 30));
  }
}

async function main(): Promise<void> {
  if (window.top === window) { showScreen('toplevel'); return; }
  const parent = parentOriginFor(location.hostname, location.port);
  if (parent == null) { showScreen('toplevel'); return; }
  const { frame, theme, grid } = parseBoot(location.search);
  document.documentElement.classList.toggle('dark', theme === 'night');

  // Before the engine's scripts load: every park of its scheduler also waits on
  // the teardown's kill switch, so the frame's realm can be released (teardown.ts).
  const teardown = installEngineTeardown(window);
  // The library warm-up (libs.ts) stops when the engine is released or the frame goes.
  const libsWarmUp = new AbortController();
  window.addEventListener('pagehide', () => libsWarmUp.abort());
  const libsLog = (m: string): void => console.info('[editor]', m);
  // The design's own libraries (PROTOCOL.md project.libs): served from the project
  // folder ahead of the mirror, through the source boot is given (below).
  const projectLibs = createProjectLibs({ root: PROJECT_FOLDER, fs: () => window.FS, log: libsLog });
  // Hello goes out now, before anything heavy; events queue until the port connects.
  // The responder also takes KiCad's place keys from here on (ev.pick, src/picker.ts),
  // so its listeners run before the engine's own.
  // The simulator service (PROTOCOL.md sim.*): its provider installed before the engine
  // boots, in a schematic frame when the island serves its files; its worker is made
  // only on the engine's first simulator request.
  const sim = frame === 'sch' ? installSimService({ base: engineBase(), wasmBytes: __SIM_WASM_BYTES__, log: (m) => console.info('[editor]', m) }) : null;
  // The 3D service (3d-i1), the simulator's twin: installed in a pcb frame when its unit has landed; no fetch until its first request.
  if (frame === 'pcb') OCC_SERVICE?.installOccService?.({ base: engineBase(), wasmBytes: __OCC_WASM_BYTES__, log: (m) => console.info('[editor]', m) });
  const responder = startResponder({
    parentOrigin: parent,
    page: window,
    onShutdown: () => { libsWarmUp.abort(); return teardown.shutdown(); },
    // An import's call trapped (its answer is already out): the fatal screen, and no
    // ev.state fatal (src/fatal.ts), so a host mid hand-off is not interrupted.
    onEngineStopped: (why) => gate.importStopped(why),
    projectLibs,
    sim,
  });
  const popups = installWindowOpenWrapper(
    window,
    (topic) => responder.emit({ type: 'ev.help', topic }),
    (attempts) => responder.popupBlocked(attempts),
  );

  const gate = createFatalGate({
    started: () => teardown.started(),
    show: (code) => showScreen('fatal', code),
    emit: (code) => responder.emit({ type: 'ev.state', phase: 'fatal', detail: code }),
    oom: looksLikeOom,
    log: (raw) => console.error('[editor] fatal', raw),
  });
  const die = gate.die;
  const loaderStatus = (text: string): void => {
    const code = statusFatal(text);
    if (code != null) die(code, text);
    else console.debug('[status]', text);
  };
  const onUncaught = (text: string): void => gate.uncaught(text);
  window.addEventListener('error', (e) => isShutdownError(e.error) || onUncaught(e.error instanceof Error ? e.error.message : String(e.message ?? '')));
  window.addEventListener('unhandledrejection', (e) => isShutdownError(e.reason) || onUncaught(e.reason instanceof Error ? e.reason.message : String(e.reason ?? '')));
  let closed = false;
  const closing = (): void => {
    if (closed) return;
    closed = true;
    responder.emit({ type: 'ev.closing' });
  };
  window.addEventListener('pagehide', closing);
  // Then the frame lets go of the engine (ev.closing above is already on the port).
  teardownOnPagehide(window, teardown);
  window.addEventListener('pagehide', (e) => { if (!e.persisted) responder.close(); });
  // File > Quit destroyed the editor's frame: tell the host, show the fatal
  // screen, navigate nowhere. Installed before the engine's own unload handler.
  installQuitHandler(window, () => {
    // The teardown's unwinding destroys the editor's frame too: that is no Quit.
    if (teardown.started()) return;
    closing();
    if (!gate.latch()) return;
    showScreen('fatal');
  });
  // After the quit latch (it must still see an unload) and before the engine's
  // scripts load: while the responder says the host is about to reload the frame
  // (just after its own save, or after a forget), the engine's leave prompt is stopped.
  installUnloadQuiet(window);
  // The tool KiCad holds (build T17, bridge/hostTool.ts): the slot is taken before
  // the engine boots, so a change told while it starts is kept; bridge/ext/t17-i.ts
  // listens from engineReady on. An older engine never calls it.
  hostToolSlot(window as unknown as HostToolWindow);

  // The library mirror's manifest is read beside the browser probe; boot waits
  // for it (or for the example library it falls back to) before the engine's
  // fetch, since the lib tables are written from it.
  const libs = islandLibs(__LIBS_TAG__, libsLog);

  showScreen('preflight');
  responder.emit({ type: 'ev.state', phase: 'preflight' });
  const report = probeCapabilities();
  if (report.fatal.length > 0) {
    // The screen explains in the probe's own sentences; the host gets the stable codes.
    showScreen('blocked', cleanDetail(report.fatal.map((i) => `${i.title}. ${i.detail}`).join(' ')));
    responder.emit({ type: 'ev.state', phase: 'blocked', detail: report.fatal.map((i) => i.code).join(' ') });
    return;
  }

  showScreen('loading');
  responder.emit({ type: 'ev.state', phase: 'booting' });
  // While the engine loads, booting repeats with the whole percent as its
  // detail (one event every 2 s at most): the host's ready bound restarts on each.
  const heartbeat = bootHeartbeat();
  // KiCad's own Switch items ask for the other frame; the page decides, the frame never navigates.
  window.kicadWebOpenTool = (toolName: string) => {
    const f = frameForTool(toolName);
    if (f == null) return false;
    responder.emit({ type: 'ev.openTool', frame: f });
    return true;
  };

  // The engine's start-up input (src/reveal.ts): an engine from run 15 boots
  // every frame with KiCad's chrome already hidden, so it is never painted.
  // An older engine never reads it.
  setBootInput(window);

  // wx.js addresses the stage by id: #main-window is its top-level window (it
  // owns the canvas) and #window-container parents every child window.
  const container = document.getElementById('main-window');
  if (container == null) { die('no_container'); return; }
  let choice: LibsChoice | null = null;
  try {
    const chosen = await libs;
    const { mirror } = chosen;
    // The project libraries first, by id; the mirror's (or the example library's) items as before.
    const libsSource = withProjectLibs(chosen.source, projectLibs);
    choice = { source: libsSource, mirror };
    await bootKicadTool({
      tool: frameTool(frame),
      base: engineBase(),
      container,
      frame: frameToken(frame),
      dark: theme === 'night',
      // The host's canvas colors, when the island keeps them (theme.set), in place of the palette.
      seeds: seedsFor(theme, readKept(), grid),
      libsSource,
      // Lazy (LIBRARY.md "The client"): a chooser's first enumerate of a kind
      // starts that kind's warm-up; no bundle is fetched before KiCad asks.
      enumerateGate: mirror ? warmUpOnEnumerate(mirror, libsLog, libsWarmUp.signal) : undefined,
      log: (m) => console.debug('[editor]', m),
      // Loader and engine status lines stay in the console; the loading animation
      // and the booting heartbeat are fed by onProgress alone. The one line that
      // means the editor is gone (WebGL context lost) becomes the closed fatal
      // code; its text is still only logged.
      onStatus: (text) => loaderStatus(text),
      onProgress: (loaded, total) => {
        if (gate.isFatal() || teardown.started() || !(total > 0)) return;
        showScreen('loading', undefined, loaded / total);
        const detail = heartbeat(loaded, total, performance.now());
        if (detail != null) responder.emit({ type: 'ev.state', phase: 'booting', detail });
      },
      onAbort: (what) => die(looksLikeOom(what) ? 'memory' : 'boot_failed', what),
    });
    if (!(await engineUp(window as ToolWindow, ENGINE_UP_TIMEOUT_MS, () => teardown.started()))) die('engine_timeout');
  } catch (err) {
    die('boot_failed', err instanceof Error ? err.message : String(err));
  }
  if (gate.isFatal() || teardown.started()) return;
  // The editor wears the viewer (spec D16): KiCad's menu bar, toolbars, panes
  // and status bar never show; the page owns the chrome. An engine that booted
  // canvas only (its marker) waits out no chrome: the screen stays for an
  // opened document's first drawn frame, else lifts on the empty stage. For an older
  // engine: kicadSetChrome lays the frame out again before it returns, but the
  // engine paints that layout on a later turn of its loop, so the loading screen stays until it has
  // (src/reveal.ts): hidden in this task, it showed KiCad's chrome as last
  // painted for as long as the open or a second engine's boot held the loop.
  // With the hide, one synthetic click on the canvas, as a reader's first click
  // would be, so wx keyboard focus sits on the drawing and the first hotkey is
  // not lost.
  const tool = window as ToolWindow;
  const stage = document.getElementById('canvas');
  void hideChromeThenReveal({
    chromeShown: () => (typeof tool.Module?.kicadChromeShown === 'function' ? tool.Module.kicadChromeShown() === true : null),
    canvasOnly: () => bootsCanvasOnly(tool.Module),
    hideChrome: () => {
      try { tool.Module?.kicadSetChrome?.(false); } catch { /* chrome stays; the page can still send chrome.show */ }
      focusCanvas(document);
    },
    watchPaint: (painted) => watchStagePaint(stage instanceof HTMLCanvasElement ? stage.getContext('2d') : null, painted),
    watchGl: (drew) => watchStageGl([globalThis.WebGL2RenderingContext?.prototype, globalThis.WebGLRenderingContext?.prototype], isGlStage, drew),
    hasDocument: () => responder.hasDocument(),
    busy: () => responder.busy(),
    // A held frame (the second engine, laid out at opacity 0) may get its
    // animation frames late: a timer stands in, and either way the hide is
    // drawn with the picture it waited for, at the next rendering.
    nextFrame: (cb) => {
      let ran = false;
      const once = (): void => { if (!ran) { ran = true; cb(); } };
      requestAnimationFrame(once);
      setTimeout(once, 250);
    },
    timer: (cb, ms) => { const t = setTimeout(cb, ms); return () => clearTimeout(t); },
    now: () => performance.now(),
    reveal: () => { if (!gate.isFatal() && !teardown.started()) hideScreens(); },
  }).then((way) => console.debug('[editor]', `stage shown: ${way}`));
  // From now on a real press in the frame gives it the browser's keyboard
  // focus, so the hotkeys reach KiCad and not the page (after the synthetic
  // click above, which must not take focus from the page).
  focusFrameOnPress(window);
  // A real press on the drawing keeps its moves and its release there while
  // the pointer is outside the frame (src/keys.ts).
  capturePointerOnPress(window, () => document.getElementById('canvas'));
  responder.engineReady(tool, { tag: __ISLAND_TAG__, kicad: __KICAD_VERSION__ }, popups, choice);
  // The quiet warm-up (PICKER.md): once the frame has been idle for a moment,
  // the frame's search index and the common libraries of its kind, at low
  // priority, nothing shown and nothing sent. KiCad's own chooser keeps its
  // first-enumerate warm-up above.
  // A symedit frame places nothing, so it warms nothing (spec 2026-11-16, section 6.1);
  // nor does a frame a wave unit adds unless its descriptor says it picks.
  if (framePicks(frame) && choice?.mirror != null) void quietWarmUp({ frame, pickKind: framePickKind(frame) ?? undefined, mirror: choice.mirror, signal: libsWarmUp.signal, busy: () => responder.busy(), log: libsLog });
}

void main();
