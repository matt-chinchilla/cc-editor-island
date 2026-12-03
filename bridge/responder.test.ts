// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (c) 2026 Chirichella Inc.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { memfsProjectDir } from '../loader/src/wasm/constants';
import { emptySheet, importCall, importTarget, importable, reportLines, SCHEMATIC_ISSUES_LINE, tapEngineLog } from './import';
import { describeError, PROJECT_FOLDER, startResponder, timing } from './responder';
import { createProjectLibs } from '../src/project-libs';
import { createFatalGate, type FatalGate } from '../src/fatal';
import { VISIBLE_ITEMS } from '../src/stage';
import { isQuiet, resetUnloadQuietForTest } from '../src/unload-quiet';

const PARENT = 'http://localhost';
const ROOT = memfsProjectDir('cc');
const settle = (ms = 20) => new Promise((r) => setTimeout(r, ms));
/** Runs `body` with the chrome watch lasting `ms` (read every `pollMs`), then puts the shortened waits back. */
const withWatchWindow = async (ms: number, body: () => Promise<void>, pollMs?: number): Promise<void> => {
  const was = { chromeSettleMs: timing.chromeSettleMs, chromePollMs: timing.chromePollMs };
  Object.assign(timing, { chromeSettleMs: ms, chromePollMs: pollMs ?? was.chromePollMs });
  try { await body(); } finally { Object.assign(timing, was); }
};

// The chrome watch behind an open's answer, the save-all's and the import's
// waits, shortened: the watch runs for 30 ms after an open answered, and a
// save-all answers about 25 ms after its last file.
beforeAll(() => {
  Object.assign(timing, { chromeSettleMs: 30, chromePollMs: 5, firstSaveMs: 60, saveSettleMs: 10, saveQuietMs: 40, saveAllMs: 300, savePollMs: 2, dismissMs: 5 });
  // An import's dialogs are read every 5 ms, pressed 10 ms apart, and it ends 20 ms after the last one went.
  Object.assign(timing, { importPollMs: 5, importQuietMs: 20, importStepMs: 10, importRefusedMs: 60, importCloseMs: 200 });
  // The view is read every 2 ms and fitted once its size has held 15 ms.
  Object.assign(timing, { viewPollMs: 2, viewStableMs: 15, viewSettleMs: 300 });
  // ev.edited reads the undo depth every 5 ms.
  Object.assign(timing, { editPollMs: 5 });
  // A place reads the selection every 2 ms for 100 ms; a hanging one is read every 5 ms.
  Object.assign(timing, { placePollMs: 2, placeMs: 100, placeWatchMs: 5, placeCancelMs: 50 });
  // sheet.enter with a file waits 40 ms for each switch.
  Object.assign(timing, { sheetStepMs: 40 });
  // A selection is sent once it held 10 ms; select reads the selection every 2 ms for 100 ms.
  Object.assign(timing, { selectSettleMs: 10, selectPullMs: 5, selectPollMs: 2, selectMs: 100 });
});
// No DOM in this suite: a KeyboardEvent stand-in that keeps every init field (key, code, ctrlKey, ...).
beforeEach(() => {
  vi.stubGlobal('KeyboardEvent', class extends Event {
    constructor(type: string, init: Record<string, unknown> = {}) {
      const { bubbles, cancelable, composed, ...rest } = init as EventInit & Record<string, unknown>;
      super(type, { bubbles, cancelable, composed });
      Object.assign(this, rest);
    }
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

function fakePage(search = '?frame=sch&theme=day') {
  const listeners = new Map<string, Set<(e: unknown) => void>>();
  const parent = { postMessage: vi.fn() };
  const page = {
    parent,
    top: {},
    location: { search },
    addEventListener: (t: string, h: (e: unknown) => void) => { const s = listeners.get(t) ?? new Set(); s.add(h); listeners.set(t, s); },
    removeEventListener: (t: string, h: (e: unknown) => void) => listeners.get(t)?.delete(h),
    dispatch: (t: string, e: unknown) => { for (const h of listeners.get(t) ?? []) h(e); },
  };
  return { page: page as unknown as Window & { dispatch: (t: string, e: unknown) => void }, parent };
}

function connect(page: Window & { dispatch: (t: string, e: unknown) => void }, nonce: string) {
  const ch = new MessageChannel();
  const got: Array<Record<string, unknown>> = [];
  ch.port1.onmessage = (m) => got.push(m.data);
  page.dispatch('message', { origin: PARENT, source: page.parent, data: { type: 'cc.connect', nonce }, ports: [ch.port2] });
  return { port: ch.port1, got };
}

/** A MEMFS stand-in with the calls the island makes. */
function fakeFs() {
  const dirs = new Set<string>(['/']);
  /** Directories MEMFS refuses to remove (EBUSY): the engine's working directory. */
  const busy = new Set<string>();
  /** Directories whose removal fails some other way: errno per path. */
  const broken = new Map<string, number>();
  /** Files whose unlink leaves them in place, so their folder stays non-empty. */
  const pinned = new Set<string>();
  const files = new Map<string, Uint8Array>();
  const parentOf = (p: string) => p.slice(0, p.lastIndexOf('/')) || '/';
  const FS = {
    mkdirTree(p: string) { let acc = ''; for (const s of p.split('/').filter(Boolean)) { acc += `/${s}`; dirs.add(acc); } },
    writeFile(p: string, data: Uint8Array | string) {
      if (!dirs.has(parentOf(p))) throw new Error(`ENOENT ${p}`);
      files.set(p, typeof data === 'string' ? new TextEncoder().encode(data) : data.slice());
    },
    readFile(p: string) { const f = files.get(p); if (!f) throw new Error(`ENOENT ${p}`); return f.slice(); },
    analyzePath(p: string) { return { exists: files.has(p) || dirs.has(p) }; },
    unlink(p: string) { if (!pinned.has(p)) files.delete(p); },
    readdir(p: string) {
      const names = new Set<string>(['.', '..']);
      for (const k of [...files.keys(), ...dirs]) if (k !== p && parentOf(k) === p) names.add(k.slice(p.length + 1));
      return [...names];
    },
    stat(p: string) { return { mode: dirs.has(p) ? 0o040755 : 0o100644 }; },
    isDir(mode: number) { return (mode & 0o170000) === 0o040000; },
    rmdir(p: string) {
      if (busy.has(p)) throw { errno: 10 };   // MEMFS throws an ErrnoError, not an Error
      if (broken.has(p)) throw { name: 'ErrnoError', errno: broken.get(p) };
      if (this.readdir(p).length > 2) throw { name: 'ErrnoError', errno: 55 };   // ENOTEMPTY
      dirs.delete(p);
    },
  };
  return { FS, files, dirs, busy, broken, pinned };
}

/**
 * A booted engine: a visible frame, the programmatic open and the save
 * exports. Its Ctrl+S (a keydown with ctrlKey and KeyS on its window) writes
 * every .kicad_sch and .kicad_pro file of the project a few ms later, each
 * reported to the save hook, as KiCad's own Save does (e2e 2026-10-01).
 */
function fakeEngine() {
  const { FS, files, dirs, busy, broken, pinned } = fakeFs();
  const opened: string[] = [];
  /** The KiCad dialogs the registry reports as visible (key.press answers busy while one is up). */
  const dialogs: Array<{ typeName: string; visible: boolean }> = [];
  /** KiCad's window chrome in the registry: kicadSetChrome(false) removes it, (true) shows the menu bar. */
  const chrome: Array<{ typeName: string; visible: boolean }> = [];
  /**
   * Whether a wx popup menu (.wx-menu-popup) is in the document. A context
   * menu closes on an Escape keydown reaching it (wx-dom.js's capture listener
   * on the document); a menu bar popup (escapeCloses false) does not.
   */
  const ui = { popup: false, escapeCloses: true };
  /**
   * Dialogs as wx.js shows them (an import's): a registry dialog with its parts
   * linked by parentId, a window div with its title bar, and the DOM buttons
   * wx-dom.js makes, whose click() runs the button's `on`. `clicks` records
   * every press as "<title>:<label>" ("<title>:×" for the title bar's close box).
   */
  const modals: FakeModal[] = [];
  const clicks: string[] = [];
  const showModal = (m: FakeModal): FakeModal => { modals.push(m); return m; };
  const hideModal = (m: FakeModal): void => { const i = modals.indexOf(m); if (i >= 0) modals.splice(i, 1); };
  const btnCenter = (m: FakeModal, i: number) => ({ x: m.x + 30 + 60 * i, y: m.y + m.h - 15 });
  const modalElements = () => modals.flatMap((m) => [
    { id: m.id, parentId: 'frame', typeName: 'wxDialog', name: 'dialog', label: '', visible: true, screenX: m.x, screenY: m.y, width: m.w, height: m.h, centerX: m.x + Math.floor(m.w / 2), centerY: m.y + Math.floor(m.h / 2) },
    ...m.buttons.map((b, i) => ({ id: `${m.id}.b${i}`, parentId: m.id, typeName: 'wxButton', name: 'button', label: b.label, visible: true, centerX: btnCenter(m, i).x, centerY: btnCenter(m, i).y })),
    ...(m.texts ?? []).map((t, i) => ({ id: `${m.id}.t${i}`, parentId: m.id, typeName: 'wxStaticText', name: 'staticText', label: t, visible: true })),
    ...(m.gauge ? [{ id: `${m.id}.g`, parentId: m.id, typeName: 'wxGauge', name: 'gauge', label: '', visible: true }] : []),
    ...(m.pane ? [{ id: `${m.id}.p`, parentId: m.id, typeName: 'wxGenericCollapsiblePane', name: 'collapsiblePane', label: '', visible: true }] : []),
    ...(m.html ? [{ id: `${m.id}.h`, parentId: m.id, typeName: 'wxHtmlWindow', name: 'htmlWindow', label: '', visible: true }] : []),
  ]);
  const domButtons = () => modals.flatMap((m) => m.buttons.map((b, i) => ({
    textContent: b.label.replace(/&(.)/g, '$1'),
    getBoundingClientRect: () => ({ left: btnCenter(m, i).x - 25, top: btnCenter(m, i).y - 9, width: 50, height: 18 }),
    click: () => { clicks.push(`${m.title}:${b.label.replace(/&(.)/g, '$1')}`); b.on?.(); },
  })));
  const windowDivs = () => modals.map((m) => ({
    getBoundingClientRect: () => ({ left: m.x, top: m.y, width: m.w, height: m.h }),
    querySelector: (sel: string) => (sel === '.window-titlebar-text' ? { textContent: m.title } : sel === '.window-titlebar-close' ? { click: () => { clicks.push(`${m.title}:×`); (m.onClose ?? (() => hideModal(m)))(); } } : null),
  }));
  /** The frame's console: the engine's log target writes "[wxLog][LEVEL] text" lines to it. */
  const consoleOut: string[] = [];
  const engineConsole = Object.fromEntries((['log', 'info', 'warn', 'error', 'debug'] as const).map((k) => [k, (...a: unknown[]) => { consoleOut.push(`${k}: ${a.map(String).join(' ')}`); }])) as unknown as Console;
  const popupEl = {
    dispatchEvent: vi.fn((e: Event) => {
      if (e.type === 'keydown' && (e as KeyboardEvent).key === 'Escape' && (e as KeyboardEvent).code === 'Escape' && e.bubbles && ui.escapeCloses) ui.popup = false;
      return true;
    }),
  };
  /** The files Ctrl+S writes and reports; by default every sheet and project file in the folder, in staging order. */
  const ctrlSaves = { re: /\.kicad_(sch|pro)$/ };
  const ctrlSFiles = (): string[] => [...files.keys()].filter((p) => ctrlSaves.re.test(p));
  const ctrlS = vi.fn(() => {
    setTimeout(() => {
      for (const p of ctrlSFiles()) {
        FS.writeFile(p, `(saved ${p.slice(p.lastIndexOf('/') + 1)})`);
        win.kicadCollab?.onSave?.(p);
      }
    }, 5);
  });
  const Module = {
    kicadOpenFile: vi.fn((p: string) => { opened.push(p); }),
    kicadOpenFileBusy: () => false,
    kicadSaveSchematic: vi.fn((p: string) => { FS.writeFile(p, '(kicad_sch saved)'); }),
    kicadSaveBoard: vi.fn((p: string): unknown => { FS.writeFile(p, '(kicad_pcb saved)'); return undefined; }),
    kicadSheetsGetTree: vi.fn(() => JSON.stringify({ current: '/', sheets: [{ depth: 0, file: `${ROOT}/blink.kicad_sch`, name: 'blink', page: '1', parent: '', path: '/' }] })),
    kicadSheetsEnter: vi.fn((p: string) => p === '/' || p === '/00000000-0000-0000-0000-00005c7b59b0/'),
    kicadLayersGetState: vi.fn(() => JSON.stringify({ active: 0, layers: [
      { canonical: 'F.Cu', color: 'rgb(200, 52, 52)', copper: true, id: 0, name: 'F.Cu', visible: true },
      { canonical: 'B.Cu', color: 'rgb(77, 127, 196)', copper: true, id: 2, name: 'B.Cu', visible: true },
    ] })),
    kicadLayersSetVisible: vi.fn((id: number) => id === 0 || id === 2),
    kicadLayersSetActive: vi.fn((id: number) => id === 0 || id === 2),
    kicadSetChrome: vi.fn((on: boolean) => {
      chrome.length = 0;
      if (on) chrome.push({ typeName: 'wxMenuBar', visible: true });
      return true;
    }),
    kicadSetReadOnly: vi.fn(async () => true),
    notAnExport: 1,
  };
  const win = {
    FS,
    Module,
    wxElementRegistry: {
      findAll: (f: { type?: string; visible?: boolean } = {}) => [{ id: 'frame', typeName: 'SCH_EDIT_FRAME', name: 'SchematicFrame', visible: true }, ...dialogs, ...chrome, ...modalElements()]
        .filter((e) => (f.type == null || e.typeName === f.type) && (f.visible !== true || e.visible)),
      findByLabel: () => [],
    },
    document: {
      querySelector: (sel: string) => (ui.popup && sel === '.wx-menu-popup' ? popupEl : null),
      querySelectorAll: (sel: string) => (sel === 'button.wx-dom-control' ? domButtons() : sel === '[id^="window-"]' ? windowDivs() : []),
    },
    console: engineConsole,
    dispatchEvent: (e: Event) => {
      const k = e as KeyboardEvent;
      if (e.type === 'keydown' && k.ctrlKey && k.code === 'KeyS') ctrlS();
      return true;
    },
  } as unknown as ToolWindow & { kicadCollab?: { onSave?: (p: string) => void } };
  return { win, files, dirs, busy, broken, pinned, opened, Module, dialogs, chrome, ui, popupEl, ctrlS, ctrlSaves, modals, clicks, showModal, hideModal, consoleOut, engineConsole };
}

/** A dialog the fake engine shows: its box, its title, its buttons (in order), its static texts. */
interface FakeModal {
  id: string;
  title: string;
  x: number; y: number; w: number; h: number;
  buttons: Array<{ label: string; on?: () => void }>;
  texts?: string[];
  /** A gauge (KiCad's progress reporter shows one beside its Cancel). */
  gauge?: boolean;
  /** A collapsible details pane (a wxLog report of several lines, or the details of KiCad's error box). */
  pane?: boolean;
  /** An HTML box (KiCad's DIALOG_HTML_REPORTER draws its lines in one, on a canvas: no static text). */
  html?: boolean;
  /** What the title bar's close box does; by default the dialog goes. */
  onClose?: () => void;
}

const b = (s: string) => new TextEncoder().encode(s);

describe('startResponder', () => {
  it('posts hello to the parent origin with a nonce and accepts one connect carrying it', () => {
    const { page, parent } = fakePage();
    startResponder({ parentOrigin: PARENT, page });
    expect(parent.postMessage).toHaveBeenCalledTimes(1);
    const [hello, target] = parent.postMessage.mock.calls[0];
    expect(hello).toMatchObject({ type: 'cc.hello', proto: 1 });
    expect(Object.keys(hello).sort()).toEqual(['island', 'nonce', 'proto', 'type']);
    expect(typeof hello.nonce).toBe('string');
    expect(target).toBe(PARENT);
    const ch = new MessageChannel();
    const got: unknown[] = [];
    ch.port1.onmessage = (m) => got.push(m.data);
    page.dispatch('message', { origin: 'https://evil.example', source: page.parent, data: { type: 'cc.connect', nonce: hello.nonce }, ports: [ch.port2] });
    page.dispatch('message', { origin: PARENT, source: {}, data: { type: 'cc.connect', nonce: hello.nonce }, ports: [ch.port2] });
    page.dispatch('message', { origin: PARENT, source: page.parent, data: { type: 'cc.connect', nonce: 'wrong' }, ports: [ch.port2] });
    page.dispatch('message', { origin: PARENT, source: page.parent, data: { type: 'cc.connect', nonce: hello.nonce }, ports: [ch.port2] });
    ch.port1.postMessage({ id: 1, op: 'project.forget' });
    return new Promise<void>((r) => setTimeout(() => { expect(got).toEqual([{ id: 1, ok: true, result: {} }]); r(); }, 20));
  });

  it('never adopts a port from the wrong origin, the wrong source or the wrong nonce', async () => {
    const { page, parent } = fakePage();
    startResponder({ parentOrigin: PARENT, page });
    const nonce = parent.postMessage.mock.calls[0][0].nonce;
    const attempts = [
      { origin: 'https://evil.example', source: page.parent, nonce },
      { origin: PARENT, source: {}, nonce },
      { origin: PARENT, source: page.parent, nonce: 'wrong' },
    ];
    const heard: unknown[][] = [];
    for (const a of attempts) {
      const ch = new MessageChannel();
      const got: unknown[] = [];
      heard.push(got);
      ch.port1.onmessage = (m) => got.push(m.data);
      page.dispatch('message', { origin: a.origin, source: a.source, data: { type: 'cc.connect', nonce: a.nonce }, ports: [ch.port2] });
      ch.port1.postMessage({ id: 1, op: 'project.forget' });
    }
    const good = connect(page, nonce);
    good.port.postMessage({ id: 2, op: 'project.forget' });
    await settle();
    expect(heard).toEqual([[], [], []]);
    expect(good.got).toEqual([{ id: 2, ok: true, result: {} }]);
  });

  it('refuses a connect with an extra key and ignores every connect after the first', async () => {
    const { page, parent } = fakePage();
    startResponder({ parentOrigin: PARENT, page });
    const nonce = parent.postMessage.mock.calls[0][0].nonce;
    const extra = new MessageChannel();
    const extraGot: unknown[] = [];
    extra.port1.onmessage = (m) => extraGot.push(m.data);
    page.dispatch('message', { origin: PARENT, source: page.parent, data: { type: 'cc.connect', nonce, url: 'x' }, ports: [extra.port2] });
    const first = connect(page, nonce);
    const second = connect(page, nonce);
    extra.port1.postMessage({ id: 1, op: 'project.forget' });
    first.port.postMessage({ id: 2, op: 'project.forget' });
    second.port.postMessage({ id: 3, op: 'project.forget' });
    await settle();
    expect(extraGot).toEqual([]);
    expect(first.got).toEqual([{ id: 2, ok: true, result: {} }]);
    expect(second.got).toEqual([]);
  });

  it('answers unknown ops with an error and validates project.open args', async () => {
    const { page, parent } = fakePage();
    startResponder({ parentOrigin: PARENT, page });
    const nonce = parent.postMessage.mock.calls[0][0].nonce;
    const ch = new MessageChannel();
    const got: unknown[] = [];
    ch.port1.onmessage = (m) => got.push(m.data);
    page.dispatch('message', { origin: PARENT, source: page.parent, data: { type: 'cc.connect', nonce }, ports: [ch.port2] });
    ch.port1.postMessage({ id: 2, op: 'nope' });
    ch.port1.postMessage({ id: 3, op: 'project.open', args: { name: 'x', files: 'not-an-array' } });
    await new Promise((r) => setTimeout(r, 20));
    expect(got).toEqual([
      { id: 2, ok: false, error: { code: 'unknown_op', message: 'nope' } },
      { id: 3, ok: false, error: { code: 'bad_args', message: 'project.open' } },
    ]);
  });

  it('rejects unknown fields on requests and args, and answers not_ready before boot', async () => {
    const { page, parent } = fakePage();
    startResponder({ parentOrigin: PARENT, page });
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    port.postMessage({ id: 1, op: 'readonly', args: { on: true }, extra: 1 });
    port.postMessage({ id: 2, op: 'chrome.show', args: { on: true, url: 'x' } });
    port.postMessage({ id: 3, op: 'project.open', args: { name: 'x', files: [{ path: 'a.kicad_sch', bytes: b('x'), url: 'y' }] } });
    port.postMessage({ id: 4, op: 'project.save', args: { path: 'x' } });
    port.postMessage({ id: 5, op: 'readonly', args: { on: true } });
    port.postMessage({ id: 6, op: 'project.open', args: { name: 'x', files: [] } });
    await settle();
    expect(got).toEqual([
      { id: 1, ok: false, error: { code: 'bad_args', message: 'readonly' } },
      { id: 2, ok: false, error: { code: 'bad_args', message: 'chrome.show' } },
      { id: 3, ok: false, error: { code: 'bad_args', message: 'project.open' } },
      { id: 4, ok: false, error: { code: 'bad_args', message: 'project.save' } },
      { id: 5, ok: false, error: { code: 'not_ready', message: 'readonly' } },
      { id: 6, ok: false, error: { code: 'not_ready', message: 'project.open' } },
    ]);
  });

  it('queues events until the port connects and sends each with exactly its keys', async () => {
    const { page, parent } = fakePage();
    const r = startResponder({ parentOrigin: PARENT, page });
    r.emit({ type: 'ev.state', phase: 'preflight' });
    r.emit({ type: 'ev.state', phase: 'booting', detail: 'Compiling' });
    r.emit({ type: 'ev.help', topic: 'getting_started_in_kicad' });
    const { got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    r.emit({ type: 'ev.closing' });
    await settle();
    expect(got).toEqual([
      { type: 'ev.state', phase: 'preflight' },
      { type: 'ev.state', phase: 'booting', detail: 'Compiling' },
      { type: 'ev.help', topic: 'getting_started_in_kicad' },
      { type: 'ev.closing' },
    ]);
    expect(Object.keys(got[0])).toEqual(['type', 'phase']);
  });

  it('stages under the project root, opens, saves as events and forgets', async () => {
    const { page, parent } = fakePage('?frame=sch&theme=night');
    const r = startResponder({ parentOrigin: PARENT, page });
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    r.engineReady(eng.win, { tag: 'v0.2.3-cc1', kicad: '10.0' }, { attempts: () => 2 });
    await settle();
    expect(got).toEqual([
      { type: 'ev.state', phase: 'booting', detail: '2 popup attempts blocked' },
      { type: 'ev.ready', caps: ['hostKeys', 'kicadLayersGetState', 'kicadLayersSetActive', 'kicadLayersSetVisible', 'kicadOpenFile', 'kicadOpenFileBusy', 'kicadSaveBoard', 'kicadSaveSchematic', 'kicadSetChrome', 'kicadSetReadOnly', 'kicadSheetsEnter', 'kicadSheetsGetTree', 'observeKeys', 'write'], engine: { tag: 'v0.2.3-cc1', kicad: '10.0' } },
    ]);
    got.length = 0;

    port.postMessage({ id: 1, op: 'project.open', args: { name: 'Blink', files: [
      { path: 'blink.kicad_pro', bytes: b('{}') },
      { path: 'sub/power.kicad_sch', bytes: b('(kicad_sch power)') },
      { path: 'blink.kicad_sch', bytes: b('(kicad_sch)') },
      { path: '../../../../.config/kicad/kicad/10.0/kicad_common.json', bytes: b('{}') },
    ] } });
    await settle(100);
    expect(got).toEqual([
      { type: 'ev.state', phase: 'staging' },
      { type: 'ev.state', phase: 'opening' },
      { id: 1, ok: true, result: { opened: 'blink.kicad_sch', dropped: ['../../../../.config/kicad/kicad/10.0/kicad_common.json'], chrome: false } },
    ]);
    expect(eng.opened).toEqual([`${ROOT}/blink.kicad_sch`]);
    expect([...eng.files.keys()].every((k) => k.startsWith(`${ROOT}/`))).toBe(true);
    got.length = 0;

    // The host's save is KiCad's own Save (Ctrl+S): every sheet and the project
    // file arrive as ev.saved, and only then the answer, which lists them.
    port.postMessage({ id: 2, op: 'project.save' });
    await settle(100);
    expect(eng.ctrlS).toHaveBeenCalledTimes(1);
    expect(eng.Module.kicadSaveSchematic).not.toHaveBeenCalled();
    expect(got).toEqual([
      { type: 'ev.saved', path: 'blink.kicad_pro', bytes: b('(saved blink.kicad_pro)') },
      { type: 'ev.saved', path: 'sub/power.kicad_sch', bytes: b('(saved power.kicad_sch)') },
      { type: 'ev.saved', path: 'blink.kicad_sch', bytes: b('(saved blink.kicad_sch)') },
      { id: 2, ok: true, result: { path: 'blink.kicad_sch', saved: ['blink.kicad_pro', 'sub/power.kicad_sch', 'blink.kicad_sch'] } },
    ]);
    expect(got[0].bytes).toBeInstanceOf(Uint8Array);
    got.length = 0;

    // Ctrl+S inside the editor: the fork's chokepoint calls kicadCollab.onSave(absPath).
    eng.files.set(`${ROOT}/sub/power.kicad_sch`, b('(kicad_sch power edited)'));
    eng.win.kicadCollab?.onSave?.(`${ROOT}/sub/power.kicad_sch`);
    eng.win.kicadCollab?.onSave?.('/home/kicad/.config/kicad/kicad/10.0/kicad_common.json');
    await settle();
    expect(got).toEqual([{ type: 'ev.saved', path: 'sub/power.kicad_sch', bytes: b('(kicad_sch power edited)') }]);
    got.length = 0;

    port.postMessage({ id: 3, op: 'readonly', args: { on: true } });
    port.postMessage({ id: 4, op: 'chrome.show', args: { on: false } });
    port.postMessage({ id: 5, op: 'project.forget' });
    await settle();
    expect(eng.Module.kicadSetReadOnly).toHaveBeenCalledWith(true);
    expect(eng.Module.kicadSetChrome).toHaveBeenCalledWith(false);
    expect(got).toEqual([
      { id: 3, ok: true, result: {} },
      { id: 4, ok: true, result: {} },
      { id: 5, ok: true, result: {} },
    ]);
    expect([...eng.files.keys()]).toEqual([]);
    expect(eng.dirs.has(ROOT)).toBe(false);
  });

  it('stages KiCad\'s display settings beside the opened file before the load, never over the host\'s own, and never reports them as saved', async () => {
    const { page, parent } = fakePage('?frame=sch&theme=day');
    const r = startResponder({ parentOrigin: PARENT, page });
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    const prl = `${ROOT}/blink.kicad_prl`;
    /** The settings file as KiCad's load finds it, per open. */
    const atLoad: Array<string | null> = [];
    eng.Module.kicadOpenFile.mockImplementation((p: string) => {
      eng.opened.push(p);
      const f = eng.files.get(prl);
      atLoad.push(f == null ? null : new TextDecoder().decode(f));
    });
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    await settle();
    const files = [{ path: 'blink.kicad_pro', bytes: b('{}') }, { path: 'blink.kicad_sch', bytes: b('(kicad_sch)') }];
    port.postMessage({ id: 1, op: 'project.open', args: { name: 'Blink', files } });
    await settle(100);
    expect(got.at(-1)).toEqual({ id: 1, ok: true, result: { opened: 'blink.kicad_sch', dropped: [], chrome: false } });
    // Written before the load, named after the opened file: every display opacity at 1.
    expect(JSON.parse(atLoad[0]!)).toEqual({ board: { opacity: { images: 1, pads: 1, shapes: 1, tracks: 1, vias: 1, zones: 1 }, visible_items: [...VISIBLE_ITEMS] }, meta: { filename: 'blink.kicad_prl', version: 5 } });
    got.length = 0;

    // KiCad rewrites its local settings on every save. Were a save of them reported,
    // it would reach neither an ev.saved nor the answer's saved.
    eng.ctrlSaves.re = /\.kicad_(sch|pro|prl)$/;
    port.postMessage({ id: 2, op: 'project.save' });
    await settle(100);
    expect(got).toEqual([
      { type: 'ev.saved', path: 'blink.kicad_pro', bytes: b('(saved blink.kicad_pro)') },
      { type: 'ev.saved', path: 'blink.kicad_sch', bytes: b('(saved blink.kicad_sch)') },
      { id: 2, ok: true, result: { path: 'blink.kicad_sch', saved: ['blink.kicad_pro', 'blink.kicad_sch'] } },
    ]);
    got.length = 0;
    eng.win.kicadCollab?.onSave?.(prl);
    await settle();
    expect(got).toEqual([]);

    // The host's own settings stand: nothing is written over them, and the next open starts clean.
    eng.ctrlSaves.re = /\.kicad_(sch|pro)$/;
    port.postMessage({ id: 3, op: 'project.open', args: { name: 'Blink', files: [...files, { path: 'blink.kicad_prl', bytes: b('{"host":true}') }] } });
    await settle(100);
    expect(got.at(-1)).toEqual({ id: 3, ok: true, result: { opened: 'blink.kicad_sch', dropped: [], chrome: false } });
    expect(atLoad[1]).toBe('{"host":true}');
  });

  it('opens over an opened project and forgets it while the engine holds the folder as its working directory', async () => {
    const { page, parent } = fakePage();
    const r = startResponder({ parentOrigin: PARENT, page });
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    port.postMessage({ id: 1, op: 'project.open', args: { name: 'a', files: [
      { path: 'a.kicad_sch', bytes: b('(kicad_sch a)') }, { path: 'lib/a.kicad_sym', bytes: b('(kicad_symbol_lib)') },
    ] } });
    await settle(100);
    // KiCad changed into the opened project's folder, and wrote its lock file there.
    eng.busy.add(ROOT);
    eng.files.set(`${ROOT}/~a.kicad_sch.lck`, b('lock'));
    got.length = 0;
    port.postMessage({ id: 2, op: 'project.open', args: { name: 'b', files: [{ path: 'b.kicad_sch', bytes: b('(kicad_sch b)') }] } });
    await settle(100);
    expect(got.at(-1)).toEqual({ id: 2, ok: true, result: { opened: 'b.kicad_sch', dropped: [], chrome: false } });
    // Only the second project's file, and the display settings staged for it.
    expect([...eng.files.keys()]).toEqual([`${ROOT}/b.kicad_sch`, `${ROOT}/b.kicad_prl`]);
    expect(eng.dirs.has(`${ROOT}/lib`)).toBe(false);
    got.length = 0;
    port.postMessage({ id: 3, op: 'project.forget' });
    await settle();
    expect(got).toEqual([{ id: 3, ok: true, result: {} }]);
    expect([...eng.files.keys()]).toEqual([]);
  });

  it('answers busy to project.open and project.save while the engine is still loading a file', async () => {
    const { page, parent } = fakePage();
    const r = startResponder({ parentOrigin: PARENT, page });
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    port.postMessage({ id: 1, op: 'project.open', args: { name: 'x', files: [{ path: 'blink.kicad_sch', bytes: b('(kicad_sch)') }] } });
    await settle(100);
    got.length = 0;
    const mod = eng.Module as { kicadOpenFileBusy: () => boolean };
    mod.kicadOpenFileBusy = () => true;
    port.postMessage({ id: 2, op: 'project.save' });
    port.postMessage({ id: 3, op: 'project.open', args: { name: 'y', files: [{ path: 'other.kicad_sch', bytes: b('(kicad_sch other)') }] } });
    port.postMessage({ id: 4, op: 'project.forget' });
    await settle();
    expect(got).toEqual([
      { id: 2, ok: false, error: { code: 'busy', message: 'the engine is busy' } },
      { id: 3, ok: false, error: { code: 'busy', message: 'the engine is busy' } },
      { id: 4, ok: true, result: {} },
    ]);
    expect(eng.Module.kicadSaveSchematic).not.toHaveBeenCalled();
    expect(eng.opened).toEqual([`${ROOT}/blink.kicad_sch`]);
    // Once the load settles the same requests go through.
    mod.kicadOpenFileBusy = () => false;
    got.length = 0;
    port.postMessage({ id: 5, op: 'project.open', args: { name: 'y', files: [{ path: 'other.kicad_sch', bytes: b('(kicad_sch other)') }] } });
    await settle(100);
    expect(got.at(-1)).toEqual({ id: 5, ok: true, result: { opened: 'other.kicad_sch', dropped: [], chrome: false } });
  });

  it('quiets the engine leave prompt after a host save that emitted ev.saved, and after forget until the next successful open', async () => {
    resetUnloadQuietForTest();
    const { page, parent } = fakePage();
    const r = startResponder({ parentOrigin: PARENT, page });
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    port.postMessage({ id: 1, op: 'project.open', args: { name: 'x', files: [{ path: 'blink.kicad_sch', bytes: b('(kicad_sch)') }] } });
    await settle(100);
    expect(isQuiet()).toBe(false);
    // A save that wrote nothing emits no ev.saved and leaves the prompt alone.
    eng.ctrlS.mockImplementationOnce(() => undefined);
    port.postMessage({ id: 2, op: 'project.save' });
    await settle(150);
    expect(got.at(-1)).toMatchObject({ id: 2, ok: false });
    expect(isQuiet()).toBe(false);
    // Ctrl+S inside the editor is the user's save, not the host's: no quiet either.
    eng.win.kicadCollab?.onSave?.(`${ROOT}/blink.kicad_sch`);
    await settle();
    expect(isQuiet()).toBe(false);
    port.postMessage({ id: 3, op: 'project.save' });
    await settle(100);
    expect(got.at(-1)).toEqual({ id: 3, ok: true, result: { path: 'blink.kicad_sch', saved: ['blink.kicad_sch'] } });
    expect(isQuiet()).toBe(true);
    expect(isQuiet(Date.now() + 9_000)).toBe(true);
    expect(isQuiet(Date.now() + 10_001)).toBe(false);
    port.postMessage({ id: 4, op: 'project.forget' });
    await settle();
    expect(isQuiet(Date.now() + 3_600_000)).toBe(true);
    // An open that fails leaves the quiet in place; a successful one clears it,
    // so the reopened document's edits get the engine's prompt again.
    port.postMessage({ id: 5, op: 'project.open', args: { name: 'y', files: [{ path: 'notes.txt', bytes: b('x') }] } });
    await settle(100);
    expect(got.at(-1)).toMatchObject({ id: 5, ok: false, error: { code: 'nothing_to_open' } });
    expect(isQuiet(Date.now() + 3_600_000)).toBe(true);
    port.postMessage({ id: 6, op: 'project.open', args: { name: 'y', files: [{ path: 'blink.kicad_sch', bytes: b('(kicad_sch)') }] } });
    await settle(100);
    expect(got.at(-1)).toEqual({ id: 6, ok: true, result: { opened: 'blink.kicad_sch', dropped: [], chrome: false } });
    expect(isQuiet()).toBe(false);
    resetUnloadQuietForTest();
  });

  it('ends the Ctrl+S hook on forget: a later save emits nothing until the next open registers a fresh hook', async () => {
    const { page, parent } = fakePage();
    const r = startResponder({ parentOrigin: PARENT, page });
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    // Before any open there is no hook: the engine's callback slot is empty.
    expect(eng.win.kicadCollab?.onSave).toBeUndefined();
    port.postMessage({ id: 1, op: 'project.open', args: { name: 'x', files: [{ path: 'blink.kicad_sch', bytes: b('(kicad_sch)') }] } });
    await settle(100);
    const firstHook = eng.win.kicadCollab?.onSave;
    expect(typeof firstHook).toBe('function');
    port.postMessage({ id: 2, op: 'project.forget' });
    await settle();
    expect(eng.win.kicadCollab?.onSave).toBeUndefined();
    got.length = 0;
    // The engine still shows the document; Ctrl+S writes it back under the wiped root.
    eng.files.set(`${ROOT}/blink.kicad_sch`, b('(kicad_sch after forget)'));
    firstHook?.(`${ROOT}/blink.kicad_sch`);
    eng.win.kicadCollab?.onSave?.(`${ROOT}/blink.kicad_sch`);
    await settle();
    expect(got).toEqual([]);
    // The next open registers a fresh hook, and Ctrl+S emits again.
    port.postMessage({ id: 3, op: 'project.open', args: { name: 'y', files: [{ path: 'blink.kicad_sch', bytes: b('(kicad_sch y)') }] } });
    await settle(100);
    expect(eng.win.kicadCollab?.onSave).not.toBe(firstHook);
    got.length = 0;
    eng.files.set(`${ROOT}/blink.kicad_sch`, b('(kicad_sch y edited)'));
    eng.win.kicadCollab?.onSave?.(`${ROOT}/blink.kicad_sch`);
    await settle();
    expect(got).toEqual([{ type: 'ev.saved', path: 'blink.kicad_sch', bytes: b('(kicad_sch y edited)') }]);
  });

  it('emits ev.saved only for paths under the staged root: a bare Save-As file in the projects home is ignored', async () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    const { page, parent } = fakePage();
    const r = startResponder({ parentOrigin: PARENT, page });
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    port.postMessage({ id: 1, op: 'project.open', args: { name: 'x', files: [{ path: 'blink.kicad_sch', bytes: b('(kicad_sch)') }] } });
    await settle(100);
    got.length = 0;
    const home = ROOT.slice(0, ROOT.lastIndexOf('/'));
    eng.files.set(`${home}/copy.kicad_sch`, b('(kicad_sch copy)'));
    eng.win.kicadCollab?.onSave?.(`${home}/copy.kicad_sch`);
    eng.files.set(`${ROOT}2/blink.kicad_sch`, b('(kicad_sch sibling)'));
    eng.win.kicadCollab?.onSave?.(`${ROOT}2/blink.kicad_sch`);
    await settle();
    expect(got).toEqual([]);
    expect(debug.mock.calls.some((c) => String(c[1]) === `${home}/copy.kicad_sch`)).toBe(true);
    eng.win.kicadCollab?.onSave?.(`${ROOT}/blink.kicad_sch`);
    await settle();
    expect(got).toEqual([{ type: 'ev.saved', path: 'blink.kicad_sch', bytes: b('(kicad_sch)') }]);
    debug.mockRestore();
  });

  it('keeps only the busy working directory: any other rmdir failure answers island_error with its errno', async () => {
    const { page, parent } = fakePage();
    const r = startResponder({ parentOrigin: PARENT, page });
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    port.postMessage({ id: 1, op: 'project.open', args: { name: 'x', files: [
      { path: 'blink.kicad_sch', bytes: b('(kicad_sch)') }, { path: 'lib/a.kicad_sym', bytes: b('(kicad_symbol_lib)') },
    ] } });
    await settle(100);
    got.length = 0;
    eng.broken.set(`${ROOT}/lib`, 63);
    port.postMessage({ id: 2, op: 'project.forget' });
    await settle();
    expect(got).toEqual([{ id: 2, ok: false, error: { code: 'island_error', message: 'ErrnoError errno 63' } }]);
    // The bridge forgot the project even though the wipe failed.
    got.length = 0;
    port.postMessage({ id: 3, op: 'project.save' });
    await settle();
    expect(got).toEqual([{ id: 3, ok: false, error: { code: 'not_ready', message: 'project.save' } }]);
    expect(eng.Module.kicadSaveSchematic).not.toHaveBeenCalled();
    eng.broken.clear();
    got.length = 0;
    port.postMessage({ id: 4, op: 'project.forget' });
    await settle();
    expect(got).toEqual([{ id: 4, ok: true, result: {} }]);
  });

  it('keeps a busy subfolder and its parents when the opened file sits in a subfolder, then forgets and opens again', async () => {
    const { page, parent } = fakePage();
    const r = startResponder({ parentOrigin: PARENT, page });
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    port.postMessage({ id: 1, op: 'project.open', args: { name: 'a', open: 'proj/a.kicad_sch', files: [
      { path: 'proj/a.kicad_sch', bytes: b('(kicad_sch a)') }, { path: 'proj/lib/a.kicad_sym', bytes: b('(kicad_symbol_lib)') },
    ] } });
    await settle(100);
    expect(got.at(-1)).toEqual({ id: 1, ok: true, result: { opened: 'proj/a.kicad_sch', dropped: [], chrome: false } });
    // KiCad changed into the opened file's own folder, below the project root.
    eng.busy.add(`${ROOT}/proj`);
    got.length = 0;
    port.postMessage({ id: 2, op: 'project.forget' });
    await settle();
    expect(got).toEqual([{ id: 2, ok: true, result: {} }]);
    expect([...eng.files.keys()]).toEqual([]);
    expect(eng.dirs.has(`${ROOT}/proj`)).toBe(true);
    expect(eng.dirs.has(`${ROOT}/proj/lib`)).toBe(false);
    got.length = 0;
    port.postMessage({ id: 3, op: 'project.open', args: { name: 'b', files: [{ path: 'b.kicad_sch', bytes: b('(kicad_sch b)') }] } });
    await settle(100);
    expect(got.at(-1)).toEqual({ id: 3, ok: true, result: { opened: 'b.kicad_sch', dropped: [], chrome: false } });
    // Only the second project's file, and the display settings staged for it.
    expect([...eng.files.keys()]).toEqual([`${ROOT}/b.kicad_sch`, `${ROOT}/b.kicad_prl`]);
    got.length = 0;
    port.postMessage({ id: 4, op: 'project.forget' });
    await settle();
    expect(got).toEqual([{ id: 4, ok: true, result: {} }]);
  });

  it('still answers island_error when a folder is not empty and nothing below it is busy', async () => {
    const { page, parent } = fakePage();
    const r = startResponder({ parentOrigin: PARENT, page });
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    port.postMessage({ id: 1, op: 'project.open', args: { name: 'x', files: [{ path: 'blink.kicad_sch', bytes: b('(kicad_sch)') }] } });
    await settle(100);
    eng.pinned.add(`${ROOT}/blink.kicad_sch`);
    got.length = 0;
    port.postMessage({ id: 2, op: 'project.forget' });
    await settle();
    expect(got).toEqual([{ id: 2, ok: false, error: { code: 'island_error', message: 'ErrnoError errno 55' } }]);
  });

  it('describes MEMFS ErrnoErrors by code or name and errno, never as [object Object]', () => {
    expect(describeError(new Error('boom'))).toBe('boom');
    expect(describeError({ name: 'ErrnoError', errno: 44 })).toBe('ErrnoError errno 44');
    expect(describeError({ name: 'ErrnoError', code: 'ENOENT', errno: 44 })).toBe('ENOENT errno 44');
    expect(describeError({ errno: 10 })).toBe('errno 10');
    expect(describeError('plain')).toBe('plain');
    expect(describeError({ some: 'object' })).toBe('[object Object]');
  });

  it('answers save_failed and emits nothing when the board save writes nothing', async () => {
    const { page, parent } = fakePage('?frame=pcb&theme=day');
    const r = startResponder({ parentOrigin: PARENT, page });
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    eng.Module.kicadSaveBoard.mockImplementation(() => undefined);   // the binding swallowed a failure
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    port.postMessage({ id: 1, op: 'project.open', args: { name: 'x', files: [{ path: 'blink.kicad_pcb', bytes: b('(kicad_pcb staged)') }] } });
    await settle(100);
    got.length = 0;
    port.postMessage({ id: 2, op: 'project.save' });
    await settle();
    expect(eng.Module.kicadSaveBoard).toHaveBeenCalledWith(`${ROOT}/blink.kicad_pcb`);
    expect(got).toEqual([{ id: 2, ok: false, error: { code: 'save_failed', message: 'blink.kicad_pcb' } }]);
    // The staged bytes are back where the engine expects its document.
    expect(eng.files.get(`${ROOT}/blink.kicad_pcb`)).toEqual(b('(kicad_pcb staged)'));
    // A save that throws after writing nothing fails the same way.
    eng.Module.kicadSaveBoard.mockImplementation(() => { throw new Error('boom'); });
    got.length = 0;
    port.postMessage({ id: 3, op: 'project.save' });
    await settle();
    expect(got).toEqual([{ id: 3, ok: false, error: { code: 'save_failed', message: 'blink.kicad_pcb' } }]);
    // A save that writes an empty file is a failure too.
    eng.Module.kicadSaveBoard.mockImplementation((p: string) => { eng.win.FS!.writeFile(p, new Uint8Array(0)); return undefined; });
    got.length = 0;
    port.postMessage({ id: 4, op: 'project.save' });
    await settle();
    expect(got).toEqual([{ id: 4, ok: false, error: { code: 'save_failed', message: 'blink.kicad_pcb' } }]);
    expect(eng.files.get(`${ROOT}/blink.kicad_pcb`)).toEqual(b('(kicad_pcb staged)'));
    // A save that never answers fails once the engine call's bound runs out, and the next request is answered.
    const applyMs = timing.applyMs;
    timing.applyMs = 40;
    try {
      eng.Module.kicadSaveBoard.mockImplementation(() => new Promise(() => undefined));
      got.length = 0;
      port.postMessage({ id: 5, op: 'project.save' });
      port.postMessage({ id: 6, op: 'readonly', args: { on: false } });
      await settle(120);
      expect(got).toEqual([
        { id: 5, ok: false, error: { code: 'save_failed', message: 'blink.kicad_pcb' } },
        { id: 6, ok: true, result: {} },
      ]);
    } finally { timing.applyMs = applyMs; }
    // A board save that writes answers the board alone: the frame shows one file.
    eng.Module.kicadSaveBoard.mockImplementation((p: string) => { eng.win.FS!.writeFile(p, '(kicad_pcb saved)'); return undefined; });
    got.length = 0;
    port.postMessage({ id: 7, op: 'project.save' });
    await settle();
    expect(got).toEqual([
      { type: 'ev.saved', path: 'blink.kicad_pcb', bytes: b('(kicad_pcb saved)') },
      { id: 7, ok: true, result: { path: 'blink.kicad_pcb', saved: ['blink.kicad_pcb'] } },
    ]);
    expect(eng.ctrlS).not.toHaveBeenCalled();
  });

  it('a board save and a forget end a popup menu first (KiCad never waits in a menu under them), and a board save refuses under a dialog', async () => {
    const { page, parent } = fakePage('?frame=pcb&theme=day');
    const r = startResponder({ parentOrigin: PARENT, page });
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    port.postMessage({ id: 1, op: 'project.open', args: { name: 'x', files: [{ path: 'blink.kicad_pcb', bytes: b('(kicad_pcb staged)') }] } });
    await settle(100);
    // A popup Escape closes (a context menu, or our parked one): closed, then the board saved.
    eng.ui.popup = true;
    got.length = 0;
    port.postMessage({ id: 2, op: 'project.save' });
    await settle(60);
    expect(eng.ui.popup).toBe(false);
    expect(eng.popupEl.dispatchEvent.mock.invocationCallOrder[0]).toBeLessThan(eng.Module.kicadSaveBoard.mock.invocationCallOrder[0]);
    expect(got.at(-1)).toEqual({ id: 2, ok: true, result: { path: 'blink.kicad_pcb', saved: ['blink.kicad_pcb'] } });
    // A dialog refuses first and nothing is touched: the popup over it stays, the engine is not asked.
    eng.Module.kicadSaveBoard.mockClear();
    eng.popupEl.dispatchEvent.mockClear();
    eng.ui.popup = true;
    eng.dialogs.push({ typeName: 'wxDialog', visible: true });
    got.length = 0;
    port.postMessage({ id: 3, op: 'project.save' });
    await settle();
    expect(got.filter((m) => (m as { id?: number }).id === 3)).toEqual([{ id: 3, ok: false, error: { code: 'busy', message: 'project.save' } }]);
    expect(eng.popupEl.dispatchEvent).not.toHaveBeenCalled();
    expect(eng.Module.kicadSaveBoard).not.toHaveBeenCalled();
    eng.dialogs.length = 0;
    // A menu bar popup takes no Escape: it stays, and the save is refused.
    eng.ui.escapeCloses = false;
    got.length = 0;
    port.postMessage({ id: 4, op: 'project.save' });
    await settle(60);
    expect(got.filter((m) => (m as { id?: number }).id === 4)).toEqual([{ id: 4, ok: false, error: { code: 'busy', message: 'project.save' } }]);
    expect(eng.Module.kicadSaveBoard).not.toHaveBeenCalled();
    // A forget ends the popup before the folder is wiped.
    eng.ui.escapeCloses = true;
    got.length = 0;
    port.postMessage({ id: 5, op: 'project.forget' });
    await settle();
    expect(got.filter((m) => (m as { id?: number }).id === 5)).toEqual([{ id: 5, ok: true, result: {} }]);
    expect(eng.ui.popup).toBe(false);
  });

  it('answers island_error when a handler rejects and still answers the next request', async () => {
    const { page, parent } = fakePage();
    startResponder({ parentOrigin: PARENT, page });
    const nonce = parent.postMessage.mock.calls[0][0].nonce;
    const ch = new MessageChannel();
    const got: unknown[] = [];
    ch.port1.onmessage = (m) => got.push(m.data);
    // The first two answers throw (the reply and the catch's own reply), so the
    // handler itself rejects; later posts go through.
    const real = ch.port2.postMessage.bind(ch.port2);
    let throws = 2;
    ch.port2.postMessage = ((...a: Parameters<MessagePort['postMessage']>) => {
      if (throws > 0) { throws -= 1; throw new Error('clone failed'); }
      return real(...(a as [unknown]));
    }) as MessagePort['postMessage'];
    page.dispatch('message', { origin: PARENT, source: page.parent, data: { type: 'cc.connect', nonce }, ports: [ch.port2] });
    ch.port1.postMessage({ id: 1, op: 'project.forget' });
    ch.port1.postMessage({ id: 2, op: 'project.forget' });
    await settle();
    expect(got).toEqual([
      { id: 1, ok: false, error: { code: 'island_error', message: 'clone failed' } },
      { id: 2, ok: true, result: {} },
    ]);
  });

  it('refuses an explicit open that is not this frame\'s own kind', async () => {
    const { page, parent } = fakePage('?frame=pcb&theme=day');
    const r = startResponder({ parentOrigin: PARENT, page });
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    await settle();
    got.length = 0;
    port.postMessage({ id: 1, op: 'project.open', args: { name: 'x', files: [
      { path: 'blink.kicad_sch', bytes: b('(kicad_sch)') }, { path: 'blink.kicad_pcb', bytes: b('(kicad_pcb)') },
    ], open: 'blink.kicad_sch' } });
    await settle();
    expect(got).toEqual([{ id: 1, ok: false, error: { code: 'bad_args', message: 'project.open' } }]);
    expect(eng.opened).toEqual([]);
    expect(eng.files.size).toBe(0);
  });

  it('reports blocked popups after ev.ready as ev.state popup, and only the booting note before', async () => {
    const { page, parent } = fakePage();
    const r = startResponder({ parentOrigin: PARENT, page });
    const { got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    r.popupBlocked(1);   // before ready: counted into the booting note, no event of its own
    const eng = fakeEngine();
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 1 });
    r.popupBlocked(2);
    r.popupBlocked(3);
    await settle();
    expect(got.map((e) => (e.type === 'ev.ready' ? { type: e.type } : e))).toEqual([
      { type: 'ev.state', phase: 'booting', detail: '1 popup attempts blocked' },
      { type: 'ev.ready' },
      { type: 'ev.state', phase: 'popup', detail: '2 popup attempts blocked' },
      { type: 'ev.state', phase: 'popup', detail: '3 popup attempts blocked' },
    ]);
  });

  /** A connected responder over a booted sch engine with a two-sheet schematic opened; `request` answers its reply. */
  async function twoSheets(eng = fakeEngine()) {
    const { page, parent } = fakePage();
    const r = startResponder({ parentOrigin: PARENT, page });
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    port.postMessage({ id: 1, op: 'project.open', args: { name: 'x', files: [
      { path: 'blink.kicad_sch', bytes: b('(kicad_sch)') }, { path: 'sub/power.kicad_sch', bytes: b('(kicad_sch)') },
    ], open: 'blink.kicad_sch' } });
    await settle(100);
    eng.Module.kicadSheetsGetTree.mockReturnValue(JSON.stringify({ current: '/a/', sheets: [
      { path: '/', file: `${ROOT}/blink.kicad_sch` }, { path: '/a/', file: `${ROOT}/sub/power.kicad_sch` },
    ] }));
    got.length = 0;
    let id = 1;
    const request = async (op: string, args?: unknown, wait = 100) => {
      const n = ++id;
      port.postMessage(args === undefined ? { id: n, op } : { id: n, op, args });
      await settle(wait);
      return got.find((m) => m.id === n);
    };
    return { eng, got, request };
  }

  it('saves every sheet through KiCad\'s own Save, and names the shown sheet in path', async () => {
    const { eng, got, request } = await twoSheets();
    expect(await request('project.save')).toEqual({ id: 2, ok: true, result: { path: 'sub/power.kicad_sch', saved: ['blink.kicad_sch', 'sub/power.kicad_sch'] } });
    // Every ev.saved arrived before the answer.
    expect(got.map((m) => m.type ?? `answer ${m.id}`)).toEqual(['ev.saved', 'ev.saved', 'answer 2']);
    expect(eng.Module.kicadSaveSchematic).not.toHaveBeenCalled();
    // A shown sheet outside the project still saves the project; path falls back to the opened file.
    eng.Module.kicadSheetsGetTree.mockReturnValue(JSON.stringify({ current: '/b/', sheets: [
      { path: '/', file: `${ROOT}/blink.kicad_sch` }, { path: '/b/', file: '/tmp/elsewhere.kicad_sch' },
    ] }));
    expect(await request('project.save')).toEqual({ id: 3, ok: true, result: { path: 'blink.kicad_sch', saved: ['blink.kicad_sch', 'sub/power.kicad_sch'] } });
  });

  it('waits for every sheet file the tree names, even when they arrive apart', async () => {
    const eng = fakeEngine();
    const { got, request } = await twoSheets(eng);
    // The root at 5 ms, the sub-sheet 30 ms later: past the settle pause, inside the quiet pause.
    eng.ctrlS.mockImplementation(() => {
      setTimeout(() => { eng.files.set(`${ROOT}/blink.kicad_sch`, b('(root)')); eng.win.kicadCollab?.onSave?.(`${ROOT}/blink.kicad_sch`); }, 5);
      setTimeout(() => { eng.files.set(`${ROOT}/sub/power.kicad_sch`, b('(power)')); eng.win.kicadCollab?.onSave?.(`${ROOT}/sub/power.kicad_sch`); }, 35);
    });
    expect(await request('project.save', undefined, 150)).toMatchObject({ ok: true, result: { saved: ['blink.kicad_sch', 'sub/power.kicad_sch'] } });
    expect(got.map((m) => m.type ?? 'answer')).toEqual(['ev.saved', 'ev.saved', 'answer']);
  });

  it('without a sheet tree, answers after a quiet pause with whatever KiCad saved', async () => {
    const eng = fakeEngine();
    const { request } = await twoSheets(eng);
    eng.Module.kicadSheetsGetTree.mockReturnValue('');
    const t0 = Date.now();
    expect(await request('project.save', undefined, 150)).toMatchObject({ ok: true, result: { path: 'blink.kicad_sch', saved: ['blink.kicad_sch', 'sub/power.kicad_sch'] } });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(timing.saveQuietMs);
  });

  it('answers save_failed when KiCad saves nothing, and busy (pressing nothing) while a dialog or a popup Escape cannot close is up', async () => {
    const { eng, got, request } = await twoSheets();
    eng.ctrlS.mockImplementationOnce(() => undefined);
    expect(await request('project.save', undefined, 150)).toEqual({ id: 2, ok: false, error: { code: 'save_failed', message: 'the editor saved nothing' } });
    expect(got.filter((m) => m.type === 'ev.saved')).toEqual([]);
    eng.ctrlS.mockClear();
    eng.dialogs.push({ typeName: 'wxGenericMessageDialog', visible: true });
    expect(await request('project.save')).toMatchObject({ ok: false, error: { code: 'busy' } });
    eng.dialogs.length = 0;
    // A menu bar popup (KiCad's menus shown) takes no Escape: it stays, and the save is refused.
    eng.ui.popup = true;
    eng.ui.escapeCloses = false;
    expect(await request('project.save')).toMatchObject({ ok: false, error: { code: 'busy' } });
    expect(eng.ui.popup).toBe(true);
    expect(eng.ctrlS).not.toHaveBeenCalled();
  });

  it('closes a popup menu with Escape before it presses Ctrl+S, and saves (a menu holds no edits)', async () => {
    const { eng, got, request } = await twoSheets();
    eng.ui.popup = true;   // a context menu or KiCad's clarify-selection menu
    eng.Module.kicadSheetsGetTree.mockClear();
    expect(await request('project.save', undefined, 150)).toEqual({ id: 2, ok: true, result: { path: 'sub/power.kicad_sch', saved: ['blink.kicad_sch', 'sub/power.kicad_sch'] } });
    expect(eng.ui.popup).toBe(false);
    expect(eng.Module.kicadSheetsGetTree).toHaveBeenCalledTimes(1);   // the shown sheet and the expected set come from one read
    expect(eng.popupEl.dispatchEvent).toHaveBeenCalledTimes(1);
    expect(eng.ctrlS).toHaveBeenCalledTimes(1);
    expect(eng.popupEl.dispatchEvent.mock.invocationCallOrder[0]).toBeLessThan(eng.ctrlS.mock.invocationCallOrder[0]);
    expect(got.map((m) => m.type ?? 'answer')).toEqual(['ev.saved', 'ev.saved', 'answer']);
    // Under a dialog as well as the popup, the dialog refuses first and NOTHING
    // is pressed: the popup stays as it is (the protocol's promise).
    eng.ui.popup = true;
    eng.dialogs.push({ typeName: 'wxDialog', visible: true });
    eng.ctrlS.mockClear();
    expect(await request('project.save')).toMatchObject({ ok: false, error: { code: 'busy', message: 'project.save' } });
    expect(eng.ctrlS).not.toHaveBeenCalled();
    expect(eng.ui.popup).toBe(true);
  });

  it('a sheet tree that never answers ends as island_error, and the next request is answered', async () => {
    const eng = fakeEngine();
    const { request } = await twoSheets(eng);
    const applyMs = timing.applyMs;
    timing.applyMs = 40;
    try {
      eng.Module.kicadSheetsGetTree.mockImplementation(() => new Promise(() => undefined) as unknown as string);
      expect(await request('sheet.tree')).toMatchObject({ ok: false, error: { code: 'island_error' } });
      expect(await request('readonly', { on: false })).toMatchObject({ ok: true });
      // project.save falls back to the opened file and the quiet pause.
      expect(await request('project.save', undefined, 250)).toMatchObject({ ok: true, result: { path: 'blink.kicad_sch' } });
    } finally { timing.applyMs = applyMs; }
  });

  it('shutdown runs the teardown, answers ok as its last message and closes the port', async () => {
    resetUnloadQuietForTest();
    const { page, parent } = fakePage();
    const order: string[] = [];
    const onShutdown = vi.fn(async () => { order.push('teardown'); await settle(5); order.push('teardown done'); });
    const r = startResponder({ parentOrigin: PARENT, page, onShutdown });
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    port.postMessage({ id: 1, op: 'project.open', args: { name: 'x', files: [{ path: 'blink.kicad_sch', bytes: b('(kicad_sch)') }] } });
    await settle(100);
    expect(typeof eng.win.kicadCollab?.onSave).toBe('function');
    got.length = 0;
    // Requests sent behind the shutdown are never answered.
    port.postMessage({ id: 2, op: 'shutdown' });
    port.postMessage({ id: 3, op: 'project.save' });
    port.postMessage({ id: 4, op: 'nope' });
    await settle(60);
    expect(onShutdown).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['teardown', 'teardown done']);
    expect(got).toEqual([{ id: 2, ok: true, result: {} }]);
    expect(eng.Module.kicadSaveSchematic).not.toHaveBeenCalled();
    // The save hook is gone and the engine's leave prompt stays quiet.
    expect(eng.win.kicadCollab?.onSave).toBeUndefined();
    expect(isQuiet(Date.now() + 3_600_000)).toBe(true);
    // Nothing is emitted any more, and a second connect is never adopted.
    r.emit({ type: 'ev.closing' });
    r.emit({ type: 'ev.state', phase: 'fatal', detail: 'crash' });
    await settle();
    expect(got).toEqual([{ id: 2, ok: true, result: {} }]);
    const again = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    again.port.postMessage({ id: 5, op: 'project.forget' });
    await settle();
    expect(again.got).toEqual([]);
  });

  it('shutdown answers ok without a teardown, and island_error (still closing) when the teardown fails', async () => {
    const plain = fakePage();
    startResponder({ parentOrigin: PARENT, page: plain.page });
    const a = connect(plain.page, plain.parent.postMessage.mock.calls[0][0].nonce);
    a.port.postMessage({ id: 1, op: 'shutdown', args: {} });
    a.port.postMessage({ id: 2, op: 'project.forget' });
    await settle();
    expect(a.got).toEqual([{ id: 1, ok: true, result: {} }]);

    const failing = fakePage();
    startResponder({ parentOrigin: PARENT, page: failing.page, onShutdown: async () => { throw new Error('boom'); } });
    const c = connect(failing.page, failing.parent.postMessage.mock.calls[0][0].nonce);
    c.port.postMessage({ id: 1, op: 'shutdown' });
    c.port.postMessage({ id: 2, op: 'project.forget' });
    await settle();
    expect(c.got).toEqual([{ id: 1, ok: false, error: { code: 'island_error', message: 'boom' } }]);
  });

  it('shutdown with args answers bad_args and keeps the bridge open', async () => {
    const { page, parent } = fakePage();
    const onShutdown = vi.fn(async () => undefined);
    startResponder({ parentOrigin: PARENT, page, onShutdown });
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    port.postMessage({ id: 1, op: 'shutdown', args: { now: true } });
    port.postMessage({ id: 2, op: 'shutdown', extra: 1 });
    port.postMessage({ id: 3, op: 'project.forget' });
    await settle();
    expect(onShutdown).not.toHaveBeenCalled();
    expect(got).toEqual([
      { id: 1, ok: false, error: { code: 'bad_args', message: 'shutdown' } },
      { id: 2, ok: false, error: { code: 'bad_args', message: 'shutdown' } },
      { id: 3, ok: true, result: {} },
    ]);
  });

  it('close() (pagehide) drops queued events, answers nothing more and stops the save hook', async () => {
    const { page, parent } = fakePage();
    const r = startResponder({ parentOrigin: PARENT, page });
    r.emit({ type: 'ev.state', phase: 'booting' });
    r.close();
    r.close();
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    port.postMessage({ id: 1, op: 'project.forget' });
    await settle();
    expect(got).toEqual([]);

    const live = fakePage();
    const r2 = startResponder({ parentOrigin: PARENT, page: live.page });
    const c = connect(live.page, live.parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    r2.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    c.port.postMessage({ id: 1, op: 'project.open', args: { name: 'x', files: [{ path: 'blink.kicad_sch', bytes: b('(kicad_sch)') }] } });
    await settle(100);
    c.got.length = 0;
    r2.emit({ type: 'ev.closing' });
    r2.close();
    eng.win.kicadCollab?.onSave?.(`${ROOT}/blink.kicad_sch`);
    c.port.postMessage({ id: 2, op: 'project.forget' });
    await settle();
    expect(c.got).toEqual([{ type: 'ev.closing' }]);
    expect(eng.win.kicadCollab?.onSave).toBeUndefined();
  });
});

describe('key.press', () => {
  /** A responder whose port is connected; `ready` hands it a booted engine first. */
  function respond(ready: boolean) {
    const { page, parent } = fakePage();
    const r = startResponder({ parentOrigin: PARENT, page });
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    if (ready) r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    let id = 0;
    const request = async (op: string, args?: unknown) => {
      const n = ++id;
      port.postMessage(args === undefined ? { id: n, op } : { id: n, op, args });
      await settle();
      return got.find((m) => m.id === n);
    };
    return { eng, request };
  }

  it('dispatches keydown and keyup on the engine window and answers {}', async () => {
    const { eng, request } = respond(true);
    const seen: string[] = [];
    eng.win.dispatchEvent = vi.fn((e: Event) => { seen.push(`${e.type}:${(e as KeyboardEvent).key}:${(e as KeyboardEvent).code}`); return true; });
    expect(await request('key.press', { key: 'w', code: 'KeyW' })).toEqual({ id: 1, ok: true, result: {} });
    expect(seen).toEqual(['keydown:w:KeyW', 'keyup:w:KeyW']);
  });

  it('presses the punctuation, arrow, Tab and paging keys KiCad binds, and still refuses a code outside the list', async () => {
    const { eng, request } = respond(true);
    const seen: string[] = [];
    eng.win.dispatchEvent = vi.fn((e: Event) => { const k = e as KeyboardEvent; seen.push(`${e.type}:${k.ctrlKey ? 'Ctrl+' : ''}${k.shiftKey ? 'Shift+' : ''}${k.key}:${k.code}`); return true; });
    expect(await request('key.press', { key: ',', code: 'Comma', ctrl: true })).toMatchObject({ ok: true, result: {} });
    expect(await request('key.press', { key: 'ArrowUp', code: 'ArrowUp' })).toMatchObject({ ok: true, result: {} });
    expect(await request('key.press', { key: 'Tab', code: 'Tab', shift: true })).toMatchObject({ ok: true, result: {} });
    expect(await request('key.press', { key: 'PageDown', code: 'PageDown' })).toMatchObject({ ok: true, result: {} });
    expect(seen).toEqual(['keydown:Ctrl+,:Comma', 'keyup:Ctrl+,:Comma', 'keydown:ArrowUp:ArrowUp', 'keyup:ArrowUp:ArrowUp',
      'keydown:Shift+Tab:Tab', 'keyup:Shift+Tab:Tab', 'keydown:PageDown:PageDown', 'keyup:PageDown:PageDown']);
    expect(await request('key.press', { key: '/', code: 'Slash' })).toMatchObject({ ok: false, error: { code: 'bad_args' } });
    expect(eng.win.dispatchEvent).toHaveBeenCalledTimes(8);
  });

  it('answers busy while a KiCad dialog is up, and bad_args outside the grammar', async () => {
    const { eng, request } = respond(true);
    eng.win.dispatchEvent = vi.fn(() => true);
    eng.dialogs.push({ typeName: 'wxDialog', visible: true });
    expect(await request('key.press', { key: 'a', code: 'KeyA' })).toMatchObject({ ok: false, error: { code: 'busy' } });
    eng.dialogs.length = 0;
    expect(await request('key.press', { key: 'a', code: 'Mouse' })).toMatchObject({ ok: false, error: { code: 'bad_args' } });
    expect(await request('key.press')).toMatchObject({ ok: false, error: { code: 'bad_args' } });
    expect(eng.win.dispatchEvent).not.toHaveBeenCalled();
  });

  it('answers busy while a popup menu or any dialog type is up, but not for a progress dialog alone', async () => {
    const { eng, request } = respond(true);
    eng.win.dispatchEvent = vi.fn(() => true);
    eng.ui.popup = true;   // a context menu or KiCad's clarify-selection menu
    expect(await request('key.press', { key: 'a', code: 'KeyA' })).toMatchObject({ ok: false, error: { code: 'busy' } });
    expect(await request('view.fit')).toMatchObject({ ok: false, error: { code: 'busy', message: 'view.fit' } });
    eng.ui.popup = false;
    for (const typeName of ['wxGenericMessageDialog', 'wxRichMessageDialog', 'wxFileDialog', 'wxTextEntryDialog']) {
      eng.dialogs.splice(0, eng.dialogs.length, { typeName, visible: true });
      expect(await request('key.press', { key: 'a', code: 'KeyA' })).toMatchObject({ ok: false, error: { code: 'busy' } });
    }
    expect(eng.win.dispatchEvent).not.toHaveBeenCalled();
    eng.dialogs.splice(0, eng.dialogs.length, { typeName: 'wxGenericProgressDialog', visible: true }, { typeName: 'wxDialog', visible: false });
    expect(await request('key.press', { key: 'w', code: 'KeyW' })).toMatchObject({ ok: true });
    expect(eng.win.dispatchEvent).toHaveBeenCalledTimes(2);
  });

  it('answers not_ready before the engine is up', async () => {
    const { request } = respond(false);
    expect(await request('key.press', { key: 'a', code: 'KeyA' })).toMatchObject({ ok: false, error: { code: 'not_ready' } });
  });
});

describe('the chrome across opens', () => {
  it('hides KiCad\'s chrome again after each open (loading a file shows the menu bar and an infobar), until chrome.show turns it on', async () => {
    const { page, parent } = fakePage();
    const r = startResponder({ parentOrigin: PARENT, page });
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    const open = { name: 'x', files: [{ path: 'blink.kicad_sch', bytes: b('(kicad_sch)') }] };
    port.postMessage({ id: 1, op: 'project.open', args: open });
    await settle(100);
    expect(eng.Module.kicadSetChrome.mock.calls).toEqual([[false]]);
    expect(got.at(-1)).toMatchObject({ id: 1, ok: true });
    port.postMessage({ id: 2, op: 'chrome.show', args: { on: true } });
    port.postMessage({ id: 3, op: 'project.open', args: open });
    await settle(100);
    expect(eng.Module.kicadSetChrome.mock.calls).toEqual([[false], [true]]);
    port.postMessage({ id: 4, op: 'chrome.show', args: { on: false } });
    port.postMessage({ id: 5, op: 'project.open', args: open });
    await settle(100);
    expect(eng.Module.kicadSetChrome.mock.calls).toEqual([[false], [true], [false], [false]]);
    expect(got.filter((m) => m.id != null).map((m) => m.ok)).toEqual([true, true, true, true, true]);
    // With the chrome meant shown, the answer says it is.
    port.postMessage({ id: 6, op: 'chrome.show', args: { on: true } });
    port.postMessage({ id: 7, op: 'project.open', args: open });
    await settle(100);
    expect(got.at(-1)).toMatchObject({ id: 7, ok: true, result: { chrome: true } });
  });

  /** Resolves once the answer to request `id` is in `got` (at most 2 s). */
  const answered = async (got: Array<{ id?: number }>, id: number): Promise<void> => {
    const t0 = Date.now();
    while (got.every((m) => m.id !== id) && Date.now() - t0 < 2_000) await settle(2);
  };
  it('answers once the chrome is hidden, never after the watch: an open is answered well inside the watch\'s window', async () => {
    const { page, parent } = fakePage();
    const r = startResponder({ parentOrigin: PARENT, page });
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    await withWatchWindow(600, async () => {
      const t0 = Date.now();
      port.postMessage({ id: 1, op: 'project.open', args: { name: 'x', files: [{ path: 'blink.kicad_sch', bytes: b('(kicad_sch)') }] } });
      await answered(got, 1);
      expect(got.at(-1)).toEqual({ id: 1, ok: true, result: { opened: 'blink.kicad_sch', dropped: [], chrome: false } });
      expect(Date.now() - t0).toBeLessThan(300);
      r.close();   // the watch ends with the frame
    });
  });

  it('hides the menu bar again when KiCad shows it after the answer: the watch runs on behind it for an engine that does not hold its own chrome', async () => {
    const { page, parent } = fakePage();
    const r = startResponder({ parentOrigin: PARENT, page });
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    await withWatchWindow(250, async () => {
      port.postMessage({ id: 1, op: 'project.open', args: { name: 'x', files: [{ path: 'blink.kicad_sch', bytes: b('(kicad_sch)') }] } });
      await answered(got, 1);
      // Answered with what was visible then: nothing, after the one hide.
      expect(got.at(-1)).toEqual({ id: 1, ok: true, result: { opened: 'blink.kicad_sch', dropped: [], chrome: false } });
      expect(eng.Module.kicadSetChrome.mock.calls).toEqual([[false]]);
      // KiCad shows its menu bar after the answer: the watch hides it.
      eng.chrome.push({ typeName: 'wxMenuBar', visible: true });
      await settle(60);
      expect(eng.Module.kicadSetChrome.mock.calls).toEqual([[false], [false]]);
      expect(eng.chrome).toEqual([]);
      // The window is over: nothing more is read or hidden.
      await settle(300);
      eng.chrome.push({ typeName: 'wxMenuBar', visible: true });
      await settle(100);
      expect(eng.Module.kicadSetChrome.mock.calls).toEqual([[false], [false]]);
      expect(eng.chrome).toEqual([{ typeName: 'wxMenuBar', visible: true }]);
    });
  });

  it('the watch gives way to chrome.show: the menu bar the host asks for right after an open stays', async () => {
    const { page, parent } = fakePage();
    const r = startResponder({ parentOrigin: PARENT, page });
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    await withWatchWindow(250, async () => {
      port.postMessage({ id: 1, op: 'project.open', args: { name: 'x', files: [{ path: 'blink.kicad_sch', bytes: b('(kicad_sch)') }] } });
      port.postMessage({ id: 2, op: 'chrome.show', args: { on: true } });
      await answered(got, 2);
      await settle(120);   // inside the watch's window
      expect(got.filter((m) => m.id != null).map((m) => m.ok)).toEqual([true, true]);
      expect(eng.Module.kicadSetChrome.mock.calls).toEqual([[false], [true]]);
      expect(eng.chrome).toEqual([{ typeName: 'wxMenuBar', visible: true }]);
    });
  });

  it('the watch ends with the frame: nothing is hidden after shutdown', async () => {
    const { page, parent } = fakePage();
    const r = startResponder({ parentOrigin: PARENT, page });
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    await withWatchWindow(250, async () => {
      port.postMessage({ id: 1, op: 'project.open', args: { name: 'x', files: [{ path: 'blink.kicad_sch', bytes: b('(kicad_sch)') }] } });
      port.postMessage({ id: 2, op: 'shutdown' });
      await answered(got, 2);
      expect(got.filter((m) => m.id != null).map((m) => m.ok)).toEqual([true, true]);
      const calls = eng.Module.kicadSetChrome.mock.calls.length;
      eng.chrome.push({ typeName: 'wxMenuBar', visible: true });
      await settle(120);   // inside what the watch's window would have been
      expect(eng.Module.kicadSetChrome.mock.calls.length).toBe(calls);
      expect(eng.chrome).toEqual([{ typeName: 'wxMenuBar', visible: true }]);
    });
  });

  it('an engine that holds its own hidden chrome (kicadChromeShown, our engine from run 9) is hidden once and never watched', async () => {
    const { page, parent } = fakePage();
    const r = startResponder({ parentOrigin: PARENT, page });
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    (eng.win.Module as Record<string, unknown>).kicadChromeShown = () => eng.chrome.length > 0;
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    await withWatchWindow(250, async () => {
      port.postMessage({ id: 1, op: 'project.open', args: { name: 'x', files: [{ path: 'blink.kicad_sch', bytes: b('(kicad_sch)') }] } });
      await answered(got, 1);
      expect(got.filter((m) => m.id === 1)).toEqual([{ id: 1, ok: true, result: { opened: 'blink.kicad_sch', dropped: [], chrome: false } }]);
      // What the real engine never lets a frame see (it hides again inside the same call): a bar after the answer.
      eng.chrome.push({ typeName: 'wxMenuBar', visible: true });
      await settle(120);
      // The one hide before the answer, and no call of the island's own after it.
      expect(eng.Module.kicadSetChrome.mock.calls).toEqual([[false]]);
      r.close();
    });
  });

  it('answers chrome true when the engine will not hide it, so the host sends chrome.show again', async () => {
    const { page, parent } = fakePage();
    const r = startResponder({ parentOrigin: PARENT, page });
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    eng.Module.kicadOpenFile.mockImplementation((p: string) => { eng.opened.push(p); eng.chrome.push({ typeName: 'wxMenuBar', visible: true }); });
    eng.Module.kicadSetChrome.mockImplementation(() => false);
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    port.postMessage({ id: 1, op: 'project.open', args: { name: 'x', files: [{ path: 'blink.kicad_sch', bytes: b('(kicad_sch)') }] } });
    await settle(150);
    expect(got.at(-1)).toEqual({ id: 1, ok: true, result: { opened: 'blink.kicad_sch', dropped: [], chrome: true } });
    // The watch kept trying while the bar stayed up.
    expect(eng.Module.kicadSetChrome.mock.calls.length).toBeGreaterThan(2);
  });

  it('hides the chrome on open_failed too', async () => {
    const { page, parent } = fakePage();
    const r = startResponder({ parentOrigin: PARENT, page });
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    eng.chrome.push({ typeName: 'wxMenuBar', visible: true });
    port.postMessage({ id: 1, op: 'project.open', args: { name: 'x', files: [{ path: 'blink.kicad_sch', bytes: b('(kicad_sch)') }], open: 'missing.kicad_sch' } });
    await settle(150);
    expect(got.at(-1)).toMatchObject({ id: 1, ok: false, error: { code: 'open_failed' } });
    expect(eng.Module.kicadSetChrome).toHaveBeenCalledWith(false);
    expect(eng.chrome).toEqual([]);
  });
});

describe('ev.menu', () => {
  it('reports a popup menu or a dialog opening and the last one closing, and nothing after shutdown', async () => {
    const { page, parent } = fakePage();
    const r = startResponder({ parentOrigin: PARENT, page });
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    const menus = () => got.filter((m) => m.type === 'ev.menu');
    await settle(150);
    expect(menus()).toEqual([]);   // nothing is up: nothing is reported
    eng.ui.popup = true;
    await settle(150);
    expect(menus()).toEqual([{ type: 'ev.menu', open: true }]);
    // A dialog over the menu changes nothing; the menu closing with the dialog still up neither.
    eng.dialogs.push({ typeName: 'wxDialog', visible: true });
    (eng.win.wxElementRegistry as unknown as { version: number }).version = 2;
    eng.ui.popup = false;
    await settle(150);
    expect(menus()).toHaveLength(1);
    eng.dialogs.length = 0;
    (eng.win.wxElementRegistry as unknown as { version: number }).version = 3;
    await settle(150);
    expect(menus()).toEqual([{ type: 'ev.menu', open: true }, { type: 'ev.menu', open: false }]);
    // A progress dialog is drawn over the canvas too.
    eng.dialogs.push({ typeName: 'wxGenericProgressDialog', visible: true });
    (eng.win.wxElementRegistry as unknown as { version: number }).version = 4;
    await settle(150);
    expect(menus().at(-1)).toEqual({ type: 'ev.menu', open: true });
    expect(Object.keys(menus()[0]).sort()).toEqual(['open', 'type']);
    port.postMessage({ id: 1, op: 'shutdown' });
    await settle(30);
    const before = got.length;
    eng.dialogs.length = 0;
    (eng.win.wxElementRegistry as unknown as { version: number }).version = 5;
    await settle(150);
    expect(got.length).toBe(before);
  });
});

describe('ev.chrome', () => {
  type Slot = { kicadChrome?: { onChange?: (shown: unknown) => void } };
  it("says the engine's chrome state after ev.ready and each time the engine reports a flip, once per flip", async () => {
    const { page, parent } = fakePage();
    const r = startResponder({ parentOrigin: PARENT, page });
    const { got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    let shown = false;
    (eng.win.Module as Record<string, unknown>).kicadChromeShown = () => shown;
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    await settle(30);
    const chrome = () => got.filter((m) => m.type === 'ev.chrome');
    const types = got.map((m) => m.type);
    expect(types.indexOf('ev.chrome')).toBeGreaterThan(types.indexOf('ev.ready'));
    expect(chrome()).toEqual([{ type: 'ev.chrome', shown: false }]);
    const slot = (eng.win as unknown as Slot).kicadChrome;
    shown = true;
    slot?.onChange?.(true);
    slot?.onChange?.(true);
    slot?.onChange?.('yes');
    await settle(30);
    expect(chrome()).toEqual([{ type: 'ev.chrome', shown: false }, { type: 'ev.chrome', shown: true }]);
    r.close();
  });

  it('an engine without kicadChromeShown says nothing and leaves the slot alone', async () => {
    const { page, parent } = fakePage();
    const r = startResponder({ parentOrigin: PARENT, page });
    const { got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    await settle(30);
    expect(got.filter((m) => m.type === 'ev.chrome')).toEqual([]);
    expect((eng.win as unknown as Slot).kicadChrome).toBeUndefined();
    r.close();
  });
});

describe('ev.properties', () => {
  type Slot = { kicadProperties?: { onRequest?: (json: unknown) => boolean } };
  const U = '0b9b3c55-6d0e-4c6c-9e86-2f3f1d6f7a01';
  const ask = (eng: { win: unknown }, o: Record<string, unknown>) => (eng.win as Slot).kicadProperties?.onRequest?.(JSON.stringify(o));
  const SYM = { type: 'symbol', uuid: U, sheetPath: '/' };
  const started: Array<{ close: () => void }> = [];
  afterEach(() => { for (const r of started.splice(0)) r.close(); });

  /** A connected responder over a booted engine; `marker` gives it kicadHostProperties. */
  function booted(opts: { search?: string; marker?: boolean } = {}) {
    const { page, parent } = fakePage(opts.search ?? '?frame=sch&theme=day');
    const r = startResponder({ parentOrigin: PARENT, page });
    started.push(r);
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    if (opts.marker !== false) (eng.win.Module as Record<string, unknown>).kicadHostProperties = () => true;
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    let id = 0;
    const request = async (op: string, args?: unknown) => {
      const n = ++id;
      port.postMessage(args === undefined ? { id: n, op } : { id: n, op, args });
      for (let i = 0; i < 100 && !got.some((m) => m.id === n); i++) await settle(5);
      return got.find((m) => m.id === n);
    };
    const props = () => got.filter((m) => m.type === 'ev.properties');
    const open = () => request('project.open', { name: 'x', files: [{ path: 'blink.kicad_sch', bytes: b('(kicad_sch)') }] });
    return { r, eng, got, request, props, open };
  }

  it('takes a symbol request in a sch frame with a document open: true, and ev.properties once with exactly its keys', async () => {
    const s = booted();
    await settle();
    expect(s.got.find((m) => m.type === 'ev.ready')?.caps).toContain('properties');
    expect(await s.open()).toMatchObject({ ok: true });
    expect(ask(s.eng, SYM)).toBe(true);
    await settle();
    expect(s.props()).toEqual([{ type: 'ev.properties', uuids: [U], sheetPath: '/' }]);
    expect(Object.keys(s.props()[0]).sort()).toEqual(['sheetPath', 'type', 'uuids']);
  });

  it('passes the field KiCad named (U, V and F, engine run 12) as field, and only when it named one', async () => {
    const s = booted();
    await settle();
    expect(await s.open()).toMatchObject({ ok: true });
    expect(ask(s.eng, { ...SYM, field: 'Value' })).toBe(true);
    expect(ask(s.eng, { ...SYM, field: 'f'.repeat(129) })).toBe(true);
    await settle();
    expect(s.props()).toEqual([{ type: 'ev.properties', uuids: [U], sheetPath: '/', field: 'Value' }, { type: 'ev.properties', uuids: [U], sheetPath: '/' }]);
  });

  it('refuses before a document opens, for anything but a symbol, and after the close: false, nothing sent', async () => {
    const s = booted();
    await settle();
    expect(ask(s.eng, SYM)).toBe(false);
    expect(await s.open()).toMatchObject({ ok: true });
    expect(ask(s.eng, { ...SYM, type: 'label' })).toBe(false);
    expect(ask(s.eng, { ...SYM, uuid: 'U1' })).toBe(false);
    expect(ask(s.eng, { ...SYM, sheetPath: 'root' })).toBe(false);
    expect((s.eng.win as Slot).kicadProperties?.onRequest?.('{')).toBe(false);
    s.r.close();
    expect(ask(s.eng, SYM)).toBe(false);
    await settle();
    expect(s.props()).toEqual([]);
  });

  it('a pcb frame, or an engine without kicadHostProperties, lists no properties cap and leaves the slot alone', async () => {
    for (const s of [booted({ search: '?frame=pcb&theme=day' }), booted({ marker: false })]) {
      await settle();
      expect(s.got.find((m) => m.type === 'ev.ready')?.caps).not.toContain('properties');
      expect((s.eng.win as Slot).kicadProperties).toBeUndefined();
    }
  });
});

describe('keys.claim and ev.key (island v0.2.3-cc17)', () => {
  const started: Array<{ close: () => void }> = [];
  afterEach(() => { for (const r of started.splice(0)) r.close(); });

  /** A connected responder; `ready` hands it a booted engine. Keys reach the page as the frame's window gets them. */
  function claiming(opts: { ready?: boolean } = {}) {
    const { page, parent } = fakePage();
    const r = startResponder({ parentOrigin: PARENT, page });
    started.push(r);
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    if (opts.ready !== false) r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    let id = 0;
    const request = async (op: string, args?: unknown) => {
      const n = ++id;
      port.postMessage(args === undefined ? { id: n, op } : { id: n, op, args });
      for (let i = 0; i < 100 && !got.some((m) => m.id === n); i++) await settle(5);
      return got.find((m) => m.id === n);
    };
    /** A real key on the frame's window: answers whether it went on to KiCad (not canceled). */
    const fire = (type: string, o: Record<string, unknown>): boolean => {
      const e = new KeyboardEvent(type, { key: 'x', bubbles: true, cancelable: true, ...o } as KeyboardEventInit);
      page.dispatch(type, e);
      return !e.defaultPrevented;
    };
    const keys = () => got.filter((m) => m.type === 'ev.key');
    return { r, eng, page, got, request, fire, keys };
  }

  it('lists the hostKeys cap in ev.ready, sorted with the rest, and keys.claim in ops.json', async () => {
    const s = claiming();
    await settle();
    const caps = s.got.find((m) => m.type === 'ev.ready')?.caps as string[];
    expect(caps).toContain('hostKeys');
    expect(caps).toEqual([...caps].sort());
    expect((await import('./ops.json')).default as string[]).toContain('keys.claim');
  });

  it("answers the count claimed and KiCad's own chords refused; a claimed Alt chord becomes one ev.key with exactly its keys", async () => {
    const s = claiming();
    expect(await s.request('keys.claim', { chords: [{ code: 'KeyM' }, { code: 'Slash', shift: true }, { code: 'KeyS' }, { code: 'Comma', shift: true }] }))
      .toEqual({ id: 1, ok: true, result: { claimed: 2, refused: [{ code: 'KeyS', shift: false }, { code: 'Comma', shift: true }] } });
    expect(s.fire('keydown', { code: 'KeyM', altKey: true })).toBe(false);
    expect(s.fire('keydown', { code: 'KeyM', altKey: true, repeat: true })).toBe(false);
    expect(s.fire('keyup', { code: 'KeyM' })).toBe(false);
    expect(s.fire('keydown', { code: 'Slash', altKey: true, shiftKey: true })).toBe(false);
    expect(s.fire('keyup', { code: 'Slash', altKey: true, shiftKey: true })).toBe(false);
    expect(s.fire('keydown', { code: 'KeyS', altKey: true })).toBe(true);
    expect(s.fire('keydown', { code: 'KeyM' })).toBe(true);
    expect(s.fire('keydown', { code: 'KeyM', altKey: true, ctrlKey: true })).toBe(true);
    await settle();
    expect(s.keys()).toEqual([{ type: 'ev.key', code: 'KeyM', shift: false }, { type: 'ev.key', code: 'Slash', shift: true }]);
    expect(Object.keys(s.keys()[0]).sort()).toEqual(['code', 'shift', 'type']);
  });

  it('a claim replaces the last; an empty claim claims nothing; a bad claim changes nothing', async () => {
    const s = claiming();
    expect(await s.request('keys.claim', { chords: [{ code: 'KeyM' }] })).toMatchObject({ ok: true, result: { claimed: 1, refused: [] } });
    for (const bad of [undefined, {}, { chords: 'KeyM' }, { chords: [{ code: 'F1' }] }, { chords: [{ code: 'KeyN', ctrl: true }] }, { chords: [], x: 1 }, { chords: Array.from({ length: 65 }, () => ({ code: 'KeyN' })) }]) {
      expect(await s.request('keys.claim', bad)).toMatchObject({ ok: false, error: { code: 'bad_args', message: 'keys.claim' } });
    }
    expect(s.fire('keydown', { code: 'KeyM', altKey: true })).toBe(false);
    s.fire('keyup', { code: 'KeyM', altKey: true });
    expect(await s.request('keys.claim', { chords: [{ code: 'KeyN' }] })).toMatchObject({ ok: true, result: { claimed: 1 } });
    expect(s.fire('keydown', { code: 'KeyM', altKey: true })).toBe(true);
    expect(await s.request('keys.claim', { chords: [] })).toMatchObject({ ok: true, result: { claimed: 0, refused: [] } });
    expect(s.fire('keydown', { code: 'KeyN', altKey: true })).toBe(true);
    await settle();
    expect(s.keys()).toEqual([{ type: 'ev.key', code: 'KeyM', shift: false }]);
  });

  it('answers before the engine is up, and the claim holds from then on', async () => {
    const early = claiming({ ready: false });
    expect(await early.request('keys.claim', { chords: [{ code: 'KeyM' }] })).toMatchObject({ ok: true, result: { claimed: 1 } });
    expect(early.fire('keydown', { code: 'KeyM', altKey: true })).toBe(false);
  });

  it("the host's own key.press of a claimed chord still reaches the engine and sends no ev.key", async () => {
    const s = claiming();
    expect(await s.request('keys.claim', { chords: [{ code: 'KeyM' }] })).toMatchObject({ ok: true });
    const engine: string[] = [];
    // The engine window is the frame's window: its dispatch runs the page's listeners, then KiCad's.
    s.eng.win.dispatchEvent = vi.fn((e: Event) => {
      s.page.dispatch(e.type, e);
      if (!e.defaultPrevented) engine.push(`${e.type}:${(e as KeyboardEvent).code}`);
      return true;
    });
    expect(await s.request('key.press', { key: 'm', code: 'KeyM', alt: true })).toMatchObject({ ok: true });
    expect(engine).toEqual(['keydown:KeyM', 'keyup:KeyM']);
    await settle();
    expect(s.keys()).toEqual([]);
  });

  it('lists observeKeys beside hostKeys; a claim that observes Escape sends ev.key observed and still hands it to KiCad (build T17)', async () => {
    const s = claiming();
    await settle();
    expect(s.got.find((m) => m.type === 'ev.ready')?.caps as string[]).toContain('observeKeys');
    expect(await s.request('keys.claim', { chords: [{ code: 'KeyM' }], observe: ['Escape'] })).toEqual({ id: 1, ok: true, result: { claimed: 1, refused: [] } });
    expect(s.fire('keydown', { code: 'Escape', key: 'Escape' })).toBe(true);
    expect(s.fire('keydown', { code: 'Escape', key: 'Escape', repeat: true })).toBe(true);
    expect(s.fire('keydown', { code: 'Escape', key: 'Escape', shiftKey: true })).toBe(true);
    expect(s.fire('keydown', { code: 'KeyM', altKey: true })).toBe(false);
    await settle();
    expect(s.keys()).toEqual([{ type: 'ev.key', code: 'Escape', shift: false, observed: true }, { type: 'ev.key', code: 'KeyM', shift: false }]);
    for (const bad of [{ chords: [], observe: ['KeyM'] }, { chords: [], observe: 'Escape' }]) {
      expect(await s.request('keys.claim', bad)).toMatchObject({ ok: false, error: { code: 'bad_args', message: 'keys.claim' } });
    }
    // A claim without observe stops the reports.
    expect(await s.request('keys.claim', { chords: [] })).toMatchObject({ ok: true });
    expect(s.fire('keydown', { code: 'Escape', key: 'Escape' })).toBe(true);
    await settle();
    expect(s.keys()).toHaveLength(2);
  });

  it('with no claim (an older host) every key goes on to KiCad and no ev.key is ever sent; after the close none either', async () => {
    const s = claiming();
    await settle();
    expect(s.fire('keydown', { code: 'KeyM', altKey: true })).toBe(true);
    expect(await s.request('keys.claim', { chords: [{ code: 'KeyM' }] })).toMatchObject({ ok: true });
    s.r.close();
    expect(s.fire('keydown', { code: 'KeyM', altKey: true })).toBe(true);
    await settle();
    expect(s.keys()).toEqual([]);
  });
});

describe('ev.edited', () => {
  const OPEN = { name: 'x', files: [{ path: 'blink.kicad_sch', bytes: b('(kicad_sch)') }] };
  /** Every responder edits() started: closed after each test, so no 5 ms poll outlives its test. */
  const started: Array<{ close: () => void }> = [];
  afterEach(() => { for (const r of started.splice(0)) r.close(); });

  /**
   * A connected responder over a booted engine whose kicadCollabTestUndoDepth
   * answers `undo.depth`. `exportAt` says when the engine has the export: at
   * boot, or only after ev.ready (an older build, as far as the island can
   * tell at boot). KiCad's load starts a document with an empty undo list, so
   * the fake open sets the depth to 0.
   */
  function edits(search = '?frame=sch&theme=day', exportAt: 'boot' | 'late' = 'boot') {
    const { page, parent } = fakePage(search);
    const r = startResponder({ parentOrigin: PARENT, page });
    started.push(r);
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    const undo = { depth: 0 };
    const depthFn = vi.fn((): unknown => undo.depth);
    eng.Module.kicadOpenFile.mockImplementation((p: string) => { eng.opened.push(p); undo.depth = 0; });
    const mod = eng.Module as Record<string, unknown>;
    if (exportAt === 'boot') mod.kicadCollabTestUndoDepth = depthFn;
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    if (exportAt === 'late') mod.kicadCollabTestUndoDepth = depthFn;
    let id = 0;
    const request = async (op: string, args?: unknown) => {
      const n = ++id;
      port.postMessage(args === undefined ? { id: n, op } : { id: n, op, args });
      await settle(100);
      return got.find((m) => m.id === n);
    };
    const edited = () => got.filter((m) => m.type === 'ev.edited');
    return { r, eng, port, got, undo, depthFn, request, edited };
  }

  it('reads nothing until a document is open, never sends the depth the open left, and sends each change once with exactly its keys', async () => {
    const { undo, depthFn, request, edited } = edits();
    undo.depth = 4;
    await settle(40);
    expect(depthFn).not.toHaveBeenCalled();   // no document: nothing is read
    expect(await request('project.open', OPEN)).toMatchObject({ ok: true });
    await settle(40);
    expect(depthFn).toHaveBeenCalled();
    expect(edited()).toEqual([]);   // the load left 0: the baseline, not an edit
    undo.depth = 1;
    await settle(40);
    expect(edited()).toEqual([{ type: 'ev.edited', depth: 1 }]);
    expect(Object.keys(edited()[0]).sort()).toEqual(['depth', 'type']);
    await settle(40);
    expect(edited()).toHaveLength(1);   // unchanged: nothing more is sent
    undo.depth = 0;   // an undo is a change too
    await settle(40);
    expect(edited()).toEqual([{ type: 'ev.edited', depth: 1 }, { type: 'ev.edited', depth: 0 }]);
  });

  it('takes a re-opened or forgotten document\'s depth as a new baseline, never as an edit', async () => {
    const { undo, depthFn, request, edited } = edits();
    await request('project.open', OPEN);
    undo.depth = 3;
    await settle(40);
    expect(edited()).toEqual([{ type: 'ev.edited', depth: 3 }]);
    // A second open without a forget: the load leaves 0, which is no edit.
    expect(await request('project.open', OPEN)).toMatchObject({ ok: true });
    await settle(40);
    expect(edited()).toEqual([{ type: 'ev.edited', depth: 3 }]);
    // After a forget nothing is read, whatever the engine's list holds.
    expect(await request('project.forget')).toMatchObject({ ok: true });
    const calls = depthFn.mock.calls.length;
    undo.depth = 9;
    await settle(40);
    expect(depthFn.mock.calls.length).toBe(calls);
    expect(edited()).toHaveLength(1);
    // The next open's 0 is its baseline; a later change is sent.
    expect(await request('project.open', OPEN)).toMatchObject({ ok: true });
    await settle(40);
    expect(edited()).toHaveLength(1);
    undo.depth = 2;
    await settle(40);
    expect(edited()).toEqual([{ type: 'ev.edited', depth: 3 }, { type: 'ev.edited', depth: 2 }]);
  });

  it('takes the baseline when a load parked on a KiCad dialog settles, never the depth read while it was parked', async () => {
    const { eng, undo, depthFn, request, edited } = edits();
    expect(await request('project.open', OPEN)).toMatchObject({ ok: true });
    undo.depth = 5;   // the previous document's undo list
    await settle(40);
    expect(edited()).toEqual([{ type: 'ev.edited', depth: 5 }]);
    // An older file: the load parks on KiCad's file-version confirm, so the
    // open answers while the engine is still busy and the previous list stands.
    const mod = eng.Module as { kicadOpenFileBusy: () => boolean };
    let busy = false;
    mod.kicadOpenFileBusy = () => busy;
    eng.Module.kicadOpenFile.mockImplementation((p: string) => {
      eng.opened.push(p);
      busy = true;
      eng.dialogs.push({ typeName: 'wxDialog', visible: true });
    });
    expect(await request('project.open', OPEN)).toMatchObject({ ok: true });
    const calls = depthFn.mock.calls.length;
    await settle(40);
    expect(depthFn.mock.calls.length).toBe(calls);   // the dialog is up: nothing is read
    // The reader answers the dialog; the load runs on, still busy, and nothing is read.
    eng.dialogs.length = 0;
    await settle(40);
    expect(depthFn.mock.calls.length).toBe(calls);
    // The load settles and KiCad starts the document's undo list at 0: the baseline, not an edit.
    undo.depth = 0;
    busy = false;
    await settle(40);
    expect(depthFn.mock.calls.length).toBeGreaterThan(calls);
    expect(edited()).toEqual([{ type: 'ev.edited', depth: 5 }]);
    undo.depth = 1;
    await settle(40);
    expect(edited()).toEqual([{ type: 'ev.edited', depth: 5 }, { type: 'ev.edited', depth: 1 }]);
  });

  it('reads nothing while a dialog is up, a progress dialog included, and sends the change once the last one closes', async () => {
    const { eng, undo, depthFn, request, edited } = edits();
    await request('project.open', OPEN);
    eng.dialogs.push({ typeName: 'wxDialog', visible: true });
    const calls = depthFn.mock.calls.length;
    undo.depth = 2;
    await settle(40);
    expect(depthFn.mock.calls.length).toBe(calls);
    expect(edited()).toEqual([]);
    eng.dialogs.splice(0, eng.dialogs.length, { typeName: 'wxGenericProgressDialog', visible: true });
    await settle(40);
    expect(depthFn.mock.calls.length).toBe(calls);
    expect(edited()).toEqual([]);
    eng.dialogs.length = 0;
    await settle(40);
    expect(edited()).toEqual([{ type: 'ev.edited', depth: 2 }]);
  });

  it('reads nothing while a request is in flight: a change during a slow board save is sent after its answer', async () => {
    const { eng, undo, port, got, request, edited } = edits('?frame=pcb&theme=day');
    expect(await request('project.open', { name: 'x', files: [{ path: 'b.kicad_pcb', bytes: b('(kicad_pcb)') }] })).toMatchObject({ ok: true });
    eng.Module.kicadSaveBoard.mockImplementation(async (p: string) => {
      undo.depth = 1;   // the depth moves while the save runs
      await settle(60);
      eng.files.set(p, b('(kicad_pcb saved)'));
      return undefined;
    });
    port.postMessage({ id: 9, op: 'project.save' });
    await settle(30);
    expect(edited()).toEqual([]);   // the save is still running: nothing is read
    await settle(100);
    const answer = got.findIndex((m) => m.id === 9);
    const sent = got.findIndex((m) => m.type === 'ev.edited');
    expect(got[answer]).toMatchObject({ id: 9, ok: true, result: { path: 'b.kicad_pcb', saved: ['b.kicad_pcb'] } });
    expect(sent).toBeGreaterThan(answer);
    expect(got[sent]).toEqual({ type: 'ev.edited', depth: 1 });
  });

  it('reads the depth after each answered request too: an undo and an edit back to the same depth during back to back requests are each sent', async () => {
    const { eng, undo, port, got, request, edited } = edits('?frame=pcb&theme=day');
    expect(await request('project.open', { name: 'x', files: [{ path: 'b.kicad_pcb', bytes: b('(kicad_pcb)') }] })).toMatchObject({ ok: true });
    undo.depth = 5;
    await settle(40);
    expect(edited()).toEqual([{ type: 'ev.edited', depth: 5 }]);
    // A host whose requests follow each other with no gap: one is always in
    // flight, so the timed read never runs. During the first the reader undoes
    // (5 to 4), during the second makes a new edit (back to 5).
    const steps = [4, 5];
    eng.Module.kicadSaveBoard.mockImplementation(async (p: string) => {
      undo.depth = steps.shift() ?? undo.depth;
      await settle(30);
      eng.files.set(p, b('(kicad_pcb saved)'));
      return undefined;
    });
    port.postMessage({ id: 21, op: 'project.save' });
    port.postMessage({ id: 22, op: 'project.save' });
    for (let i = 0; i < 40 && !got.some((m) => m.id === 22); i++) await settle(5);
    expect(got.find((m) => m.id === 22)).toMatchObject({ ok: true });
    await settle(5);
    expect(edited()).toEqual([{ type: 'ev.edited', depth: 5 }, { type: 'ev.edited', depth: 4 }, { type: 'ev.edited', depth: 5 }]);
    // Each read follows its own request's answer.
    const at = (pred: (m: Record<string, unknown>) => boolean) => got.findIndex(pred);
    expect(at((m) => m.id === 21)).toBeLessThan(at((m) => m.type === 'ev.edited' && m.depth === 4));
    expect(at((m) => m.type === 'ev.edited' && m.depth === 4)).toBeLessThan(at((m) => m.id === 22));
  });

  it('ignores a read that throws or answers anything but a whole number of at least 0', async () => {
    const { undo, depthFn, request, edited } = edits();
    await request('project.open', OPEN);
    for (const bad of [() => -1, () => { throw new Error('no frame'); }, () => 2.5, () => Promise.resolve(3), () => '4']) {
      depthFn.mockImplementation(bad);
      await settle(25);
    }
    expect(edited()).toEqual([]);
    depthFn.mockImplementation(() => undo.depth);
    undo.depth = 1;
    await settle(40);
    expect(edited()).toEqual([{ type: 'ev.edited', depth: 1 }]);
  });

  it('never polls an engine that lacks the export at boot, and answers every request as before', async () => {
    const setSpy = vi.spyOn(globalThis, 'setInterval');
    try {
      const { undo, depthFn, request, edited } = edits('?frame=sch&theme=day', 'late');
      expect(setSpy.mock.calls.some((c) => c[1] === timing.editPollMs)).toBe(false);
      expect(await request('project.open', OPEN)).toMatchObject({ ok: true });
      undo.depth = 5;
      await settle(40);
      expect(depthFn).not.toHaveBeenCalled();
      expect(edited()).toEqual([]);
      expect(await request('project.save')).toMatchObject({ ok: true });
    } finally {
      setSpy.mockRestore();
    }
  });

  it('stops the poll on shutdown and on close', async () => {
    for (const end of ['shutdown', 'close'] as const) {
      const setSpy = vi.spyOn(globalThis, 'setInterval');
      const clearSpy = vi.spyOn(globalThis, 'clearInterval');
      try {
        const { r, undo, depthFn, request, edited } = edits();
        const at = setSpy.mock.calls.findIndex((c) => c[1] === timing.editPollMs);
        expect(at).toBeGreaterThanOrEqual(0);
        const pollTimer = setSpy.mock.results[at].value;
        await request('project.open', OPEN);
        if (end === 'shutdown') expect(await request('shutdown')).toMatchObject({ ok: true });
        else r.close();
        expect(clearSpy).toHaveBeenCalledWith(pollTimer);
        const calls = depthFn.mock.calls.length;
        undo.depth = 6;
        await settle(40);
        expect(depthFn.mock.calls.length).toBe(calls);
        expect(edited()).toEqual([]);
      } finally {
        setSpy.mockRestore();
        clearSpy.mockRestore();
      }
    }
  });
});

describe('sheets, layers and fit', () => {
  /** A connected responder over a booted engine; `request` answers as { ok, result } or { ok: false, code, message }. */
  function booted(eng: ReturnType<typeof fakeEngine>) {
    const { page, parent } = fakePage();
    const r = startResponder({ parentOrigin: PARENT, page });
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    let id = 0;
    return {
      async request(op: string, args?: unknown) {
        const n = ++id;
        port.postMessage(args === undefined ? { id: n, op } : { id: n, op, args });
        await settle();
        const m = got.find((x) => x.id === n) as { ok: boolean; result?: unknown; error?: { code: string; message: string } } | undefined;
        if (m == null) return undefined;
        return m.ok ? { ok: true, result: m.result } : { ok: false, code: m.error?.code, message: m.error?.message };
      },
    };
  }

  it('sheet.tree drops the absolute file path for its base name and keeps the rest', async () => {
    const r = booted(fakeEngine());
    // No document is open: the shown sheet's file is unknown.
    expect(await r.request('sheet.tree')).toEqual({ ok: true, result: { current: '/', currentFile: '', sheets: [{ path: '/', name: 'blink', page: '1', depth: 0, parent: '', file: 'blink.kicad_sch' }] } });
  });
  it('sheet.enter validates the path and relays the engine\'s answer', async () => {
    const eng = fakeEngine();
    const r = booted(eng);
    expect(await r.request('sheet.enter', { path: '/00000000-0000-0000-0000-00005c7b59b0/' })).toEqual({ ok: true, result: {} });
    expect(await r.request('sheet.enter', { path: '/not-a-uuid/' })).toMatchObject({ ok: false, code: 'bad_args' });
    expect(await r.request('sheet.enter', { path: '/11111111-1111-1111-1111-111111111111/' })).toMatchObject({ ok: false, code: 'not_applied' });
    expect(await r.request('sheet.enter', {})).toMatchObject({ ok: false, code: 'bad_args' });
  });

  describe('sheet.enter with a file (KiCad 10 reports every top-level sheet at "/")', () => {
    type Collab = { kicadCollab?: { onSheetChanged?: (p: string) => void; onSheetsState?: (j: string) => void } };
    /**
     * The eDP import as the engine left it (e2e 2026-10-15): two top-level sheets
     * at "/", the root shown. kicadSheetsEnter("/") reaches only the first: on it
     * already, the engine pushes its state inside the call and switches nothing;
     * else the switch follows (5 ms here, about 100 ms in the engine). PgDn is
     * KiCad's Next Sheet, which does nothing on the last sheet. `files` replaces the
     * two sheets; `next` says where a PgDn goes from the shown sheet (null: nowhere,
     * nothing reported); `pressed` runs at each PgDn, before its switch.
     */
    function topLevel(o: { follows?: boolean; files?: string[]; next?: (i: number) => number | null; pressed?: (n: number) => void } = {}) {
      const eng = fakeEngine();
      const files = o.files ?? ['eDP.kicad_sch', 'power.kicad_sch'];
      const shown = { i: 0 };
      const collab = () => (eng.win as unknown as Collab).kicadCollab;
      eng.Module.kicadSheetsGetTree.mockImplementation(() => JSON.stringify({ current: '/', sheets: files.map((f, i) => ({ depth: 0, file: `${ROOT}/${f}`, name: f.slice(0, -'.kicad_sch'.length), page: String(i + 2), parent: '', path: '/' })) }));
      const show = (i: number): void => { setTimeout(() => { shown.i = i; collab()?.onSheetChanged?.(`${ROOT}/${files[i]}`); collab()?.onSheetsState?.('{}'); }, 5); };
      eng.Module.kicadSheetsEnter.mockImplementation((p: string) => {
        if (p !== '/') return false;
        if (shown.i === 0) collab()?.onSheetsState?.('{}');
        else show(0);
        return true;
      });
      const keys: string[] = [];
      (eng.win as unknown as Window).dispatchEvent = vi.fn((e: Event) => {
        const k = e as KeyboardEvent;
        if (e.type !== 'keydown') return true;
        keys.push(k.code);
        if (k.code !== 'PageDown') return true;
        o.pressed?.(keys.length);
        const to = o.follows === false ? null : (o.next ?? ((i: number) => (i < files.length - 1 ? i + 1 : null)))(shown.i);
        if (to != null) show(to);
        return true;
      }) as never;
      const { page, parent } = fakePage();
      const r = startResponder({ parentOrigin: PARENT, page });
      const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
      r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
      let id = 0;
      const request = async (op: string, args?: unknown): Promise<{ ok: boolean; result?: Record<string, unknown>; code?: string } | undefined> => {
        const n = ++id;
        port.postMessage(args === undefined ? { id: n, op } : { id: n, op, args });
        for (const end = Date.now() + 3_000; Date.now() < end; await settle(5)) {
          const m = got.find((x) => x.id === n) as { ok: boolean; result?: Record<string, unknown>; error?: { code: string } } | undefined;
          if (m != null) return m.ok ? { ok: true, result: m.result } : { ok: false, code: m.error?.code };
        }
        return undefined;
      };
      const open = () => request('project.open', { name: 'eDP', files: files.map((f) => ({ path: f, bytes: b(`(kicad_sch ${f})`) })), open: files[0] });
      const currentFile = async () => (await request('sheet.tree'))?.result?.currentFile;
      return { eng, shown, keys, request, open, currentFile };
    }

    it('reaches the second by the enter then KiCad\'s Next Sheet, the first by the enter alone, and sheet.tree names the shown file', async () => {
      const t = topLevel();
      expect(await t.open()).toMatchObject({ ok: true });
      expect(await t.currentFile()).toBe('eDP.kicad_sch');   // KiCad shows the root first
      expect(await t.request('sheet.enter', { path: '/', file: 'power.kicad_sch' })).toEqual({ ok: true, result: {} });
      expect(t.shown.i).toBe(1);
      expect(t.eng.Module.kicadSheetsEnter.mock.calls).toEqual([['/']]);
      expect(t.keys).toEqual(['PageDown']);
      expect(await t.currentFile()).toBe('power.kicad_sch');
      // Shown already: nothing is called or pressed.
      expect(await t.request('sheet.enter', { path: '/', file: 'power.kicad_sch' })).toEqual({ ok: true, result: {} });
      expect(t.eng.Module.kicadSheetsEnter).toHaveBeenCalledTimes(1);
      expect(t.keys).toEqual(['PageDown']);
      // Back to the first: the enter's own switch, awaited, and no key.
      expect(await t.request('sheet.enter', { path: '/', file: 'eDP.kicad_sch' })).toEqual({ ok: true, result: {} });
      expect(t.shown.i).toBe(0);
      expect(t.keys).toEqual(['PageDown']);
      expect(await t.currentFile()).toBe('eDP.kicad_sch');
      // A sheet switch of the reader's own is followed too.
      (t.eng.win as unknown as Collab).kicadCollab?.onSheetChanged?.(`${ROOT}/power.kicad_sch`);
      expect(await t.currentFile()).toBe('power.kicad_sch');
    });

    it('a file that names no sheet at the path, or not in sheet.tree\'s shape, is bad_args; a path with no sheet is not_applied', async () => {
      const t = topLevel();
      expect(await t.open()).toMatchObject({ ok: true });
      expect(await t.request('sheet.enter', { path: '/', file: 'nope.kicad_sch' })).toEqual({ ok: false, code: 'bad_args' });
      for (const file of ['sub/power.kicad_sch', 'power.sch', '.kicad_sch', '', 5, null]) {
        expect(await t.request('sheet.enter', { path: '/', file })).toEqual({ ok: false, code: 'bad_args' });
      }
      expect(await t.request('sheet.enter', { path: '/', file: 'power.kicad_sch', page: '3' })).toEqual({ ok: false, code: 'bad_args' });
      expect(t.eng.Module.kicadSheetsEnter).not.toHaveBeenCalled();
      expect(await t.request('sheet.enter', { path: '/11111111-1111-1111-1111-111111111111/', file: 'power.kicad_sch' })).toEqual({ ok: false, code: 'not_applied' });
      expect(t.keys).toEqual([]);
    });

    it('a switch KiCad never reports is not_applied, and a popup menu up holds the walk back (busy)', async () => {
      const t = topLevel({ follows: false });
      expect(await t.open()).toMatchObject({ ok: true });
      expect(await t.request('sheet.enter', { path: '/', file: 'power.kicad_sch' })).toEqual({ ok: false, code: 'not_applied' });
      expect(t.keys).toEqual(['PageDown']);
      expect(await t.currentFile()).toBe('eDP.kicad_sch');
      t.eng.ui.popup = true;
      expect(await t.request('sheet.enter', { path: '/', file: 'power.kicad_sch' })).toEqual({ ok: false, code: 'busy' });
      expect(t.keys).toEqual(['PageDown']);
    });

    it('presses Next Sheet at most once per row of the tree, then answers not_applied', async () => {
      // Each PgDn is reported as a switch, but never to the file asked for.
      const t = topLevel({ files: ['a.kicad_sch', 'b.kicad_sch', 'c.kicad_sch'], next: () => 1 });
      expect(await t.open()).toMatchObject({ ok: true });
      expect(await t.request('sheet.enter', { path: '/', file: 'c.kicad_sch' })).toEqual({ ok: false, code: 'not_applied' });
      expect(t.keys).toEqual(['PageDown', 'PageDown', 'PageDown']);
      expect(await t.currentFile()).toBe('b.kicad_sch');
    });

    it('a dialog that comes up partway through the walk answers busy, leaving the sheet passed shown; sent again, the walk goes on', async () => {
      const t = topLevel({ files: ['a.kicad_sch', 'b.kicad_sch', 'c.kicad_sch'], pressed: (n) => { if (n === 1) t.eng.dialogs.push({ typeName: 'wxDialog', visible: true }); } });
      expect(await t.open()).toMatchObject({ ok: true });
      expect(await t.request('sheet.enter', { path: '/', file: 'c.kicad_sch' })).toEqual({ ok: false, code: 'busy' });
      expect(t.keys).toEqual(['PageDown']);
      expect(t.shown.i).toBe(1);
      expect(await t.currentFile()).toBe('b.kicad_sch');   // the intermediate sheet stays shown
      t.eng.dialogs.length = 0;
      // Again: the enter goes back to the first sheet, then two presses reach c.
      expect(await t.request('sheet.enter', { path: '/', file: 'c.kicad_sch' })).toEqual({ ok: true, result: {} });
      expect(t.keys).toEqual(['PageDown', 'PageDown', 'PageDown']);
      expect(await t.currentFile()).toBe('c.kicad_sch');
    });
  });
  it('layers.get relays the state; the setters validate the id and relay the answer', async () => {
    const eng = fakeEngine();
    const r = booted(eng);
    const got = await r.request('layers.get');
    expect(got).toMatchObject({ ok: true });
    expect((got as { result: { active: number; layers: unknown[] } }).result.layers).toHaveLength(2);
    expect(await r.request('layers.visible', { id: 2, visible: false })).toEqual({ ok: true, result: {} });
    expect(eng.Module.kicadLayersSetVisible).toHaveBeenCalledWith(2, false);
    expect(await r.request('layers.visible', { id: 99, visible: true })).toMatchObject({ ok: false, code: 'not_applied' });
    expect(await r.request('layers.visible', { id: '2', visible: true })).toMatchObject({ ok: false, code: 'bad_args' });
    expect(await r.request('layers.active', { id: 2 })).toEqual({ ok: true, result: {} });
    expect(await r.request('layers.active', { id: -1 })).toMatchObject({ ok: false, code: 'bad_args' });
  });
  it('layers.visible takes a list and asks the engine for every change in one task', async () => {
    const eng = fakeEngine();
    const r = booted(eng);
    // The engine applies together what is asked before its loop next runs, so no task may fall between two asks.
    let ticked = false;
    const ticks: boolean[] = [];
    eng.Module.kicadLayersSetVisible.mockImplementation((id: number) => {
      ticks.push(ticked);
      queueMicrotask(() => { ticked = true; });
      return id === 0 || id === 2;
    });
    expect(await r.request('layers.visible', { layers: [{ id: 0, visible: false }, { id: 2, visible: true }, { id: 0, visible: true }] })).toEqual({ ok: true, result: {} });
    expect(eng.Module.kicadLayersSetVisible.mock.calls).toEqual([[0, false], [2, true], [0, true]]);
    expect(ticks).toEqual([false, false, false]);
    // One layer the board does not have: the answer says so, the other changes stand.
    eng.Module.kicadLayersSetVisible.mockClear();
    expect(await r.request('layers.visible', { layers: [{ id: 2, visible: false }, { id: 99, visible: true }] })).toMatchObject({ ok: false, code: 'not_applied' });
    expect(eng.Module.kicadLayersSetVisible.mock.calls).toEqual([[2, false], [99, true]]);
    // A list that is not one asks the engine nothing.
    eng.Module.kicadLayersSetVisible.mockClear();
    const many = Array.from({ length: 129 }, (_, i) => ({ id: i % 128, visible: true }));
    for (const bad of [{ layers: [] }, { layers: many }, { layers: [{ id: 2 }] }, { layers: [{ id: 2, visible: true, more: 1 }] }, { layers: [{ id: 2, visible: true }], id: 2 }, { layers: [{ id: 2, visible: true }, { id: '0', visible: true }] }, { layers: 'all' }]) {
      expect(await r.request('layers.visible', bad)).toMatchObject({ ok: false, code: 'bad_args' });
    }
    expect(eng.Module.kicadLayersSetVisible).not.toHaveBeenCalled();
  });
  it('a board frame whose engine sets layers lists the layersMany cap; a schematic frame and an engine without the setter do not', async () => {
    const capsOf = async (search: string, eng: ReturnType<typeof fakeEngine>) => {
      const { page, parent } = fakePage(search);
      const r = startResponder({ parentOrigin: PARENT, page });
      const { got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
      r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
      await settle();
      return got.find((m) => m.type === 'ev.ready')?.caps as string[];
    };
    expect(await capsOf('?frame=pcb&theme=day', fakeEngine())).toContain('layersMany');
    expect(await capsOf('?frame=sch&theme=day', fakeEngine())).not.toContain('layersMany');
    const bare = fakeEngine();
    delete (bare.Module as Record<string, unknown>).kicadLayersSetVisible;
    expect(await capsOf('?frame=pcb&theme=day', bare)).not.toContain('layersMany');
  });
  it('an empty answer from the engine (the other frame) is unsupported', async () => {
    const eng = fakeEngine();
    eng.Module.kicadLayersGetState.mockReturnValue('');
    eng.Module.kicadSheetsGetTree.mockReturnValue('');
    const r = booted(eng);
    expect(await r.request('layers.get')).toMatchObject({ ok: false, code: 'unsupported' });
    expect(await r.request('sheet.tree')).toMatchObject({ ok: false, code: 'unsupported' });
  });
  it('view.fit presses Home', async () => {
    const eng = fakeEngine();
    const seen: string[] = [];
    (eng.win as unknown as Window).dispatchEvent = vi.fn((e: Event) => { seen.push(`${e.type}:${(e as KeyboardEvent).code}`); return true; }) as never;
    const r = booted(eng);
    expect(await r.request('view.fit')).toEqual({ ok: true, result: {} });
    expect(seen).toEqual(['keydown:Home', 'keyup:Home']);
  });
});

describe('project.import', () => {
  /** A connected responder over a booted engine; `send` answers the request's own reply, `got` holds everything. */
  function importer(search = '?frame=pcb&theme=day', eng = fakeEngine(), onEngineStopped?: (why: string) => void) {
    const { page, parent } = fakePage(search);
    const r = startResponder({ parentOrigin: PARENT, page, onEngineStopped });
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    let id = 0;
    const post = (op: string, args?: unknown): number => { const n = ++id; port.postMessage(args === undefined ? { id: n, op } : { id: n, op, args }); return n; };
    const answer = async (n: number, ms = 3_000): Promise<Record<string, unknown> | undefined> => {
      const end = Date.now() + ms;
      while (Date.now() < end) { const m = got.find((x) => x.id === n); if (m != null) return m; await settle(5); }
      return undefined;
    };
    const send = async (op: string, args?: unknown, ms?: number) => answer(post(op, args), ms);
    return { r, eng, port, got, post, answer, send };
  }

  /**
   * KiCad's import as the spike measured it: kicadOpenFile shows the "Load PCB"
   * progress reporter, then (for Eagle, CADSTAR, PADS) the layer mapping, whose
   * OK is refused until Auto-Match Layers ran; the open resolves true, and the
   * log report follows a little later (12 ms here, about 10 ms in the engine),
   * its lines written to the console first.
   */
  function kicadImport(eng: ReturnType<typeof fakeEngine>, o: { mapping?: boolean; report?: string[]; result?: boolean } = {}) {
    let busy = false;
    (eng.Module as { kicadOpenFileBusy: () => boolean }).kicadOpenFileBusy = () => busy;
    eng.Module.kicadOpenFile.mockImplementation((p: string) => {
      eng.opened.push(p);
      busy = true;
      return new Promise<boolean>((resolve) => {
        const finish = (v: boolean): void => {
          eng.hideModal(progress);
          busy = false;
          resolve(v);
          if (v && o.report != null) {
            for (const line of o.report) eng.win.console.info(`[wxLog][INFO] ${line}`);
            eng.win.console.debug('[wxLog][DEBUG] EndModal: 5100');
            setTimeout(() => {
              const rep: FakeModal = eng.showModal({ id: 'rep', title: 'KiCad PCB Editor Warning', x: 396, y: 353, w: 488, h: 94, texts: o.report!.slice(-1), pane: o.report!.length > 1, buttons: [{ label: '&OK', on: () => eng.hideModal(rep) }] });
            }, 12);   // later than one poll (5 ms), within the quiet wait (20 ms)
          }
        };
        const progress: FakeModal = eng.showModal({ id: 'load', title: 'Load PCB', x: 474, y: 334, w: 332, h: 131, gauge: true, texts: ['Elapsed time:'], buttons: [{ label: '&Cancel', on: () => finish(false) }] });
        if (!o.mapping) { setTimeout(() => finish(o.result ?? true), 10); return; }
        let matched = false;
        const map: FakeModal = eng.showModal({ id: 'map', title: 'Edit Mapping of Imported Layers', x: 332, y: 222, w: 616, h: 356, texts: ['Imported Layers', 'KiCad Layers'], buttons: [
          { label: '>' }, { label: '<' }, { label: '<<' },
          { label: 'Auto-Match Layers', on: () => { matched = true; } },
          { label: '&OK', on: () => { if (matched) { eng.hideModal(map); finish(o.result ?? true); } } },
        ] });
      });
    });
  }

  /**
   * KiCad's schematic import as files-io.cpp importFile runs it inside
   * kicadImportSchematic, which parks until it is over: the "Import Schematic"
   * progress reporter (a gauge and Cancel), then, when the importer reported
   * anything, its issues report ("Report", an HTML box over a lone OK, modal
   * inside the call), then true once a sheet holds items. The converted root and
   * sheets are the engine's: written here so the frame's Ctrl+S saves them, and
   * named by the sheet tree.
   */
  function schImport(eng: ReturnType<typeof fakeEngine>, o: { root: string; sheets?: string[]; report?: boolean | { title: string; html: boolean }; result?: boolean }) {
    let busy = false;
    (eng.Module as Record<string, unknown>).kicadOpenFileBusy = () => busy;
    const call = vi.fn((_path: string, _type: string, _props: string) => {
      busy = true;
      return new Promise<boolean>((resolve) => {
        const done = (v: boolean): void => { busy = false; resolve(v); };
        const finish = (v: boolean): void => {
          eng.hideModal(progress);
          if (!v) { done(false); return; }
          const sheets = o.sheets ?? [];
          for (const f of [o.root, ...sheets]) eng.win.FS!.writeFile(`${ROOT}/${f}`, `(kicad_sch ${f})`);
          eng.Module.kicadSheetsGetTree.mockImplementation(() => JSON.stringify({ current: '/', sheets: [
            { depth: 0, file: `${ROOT}/${o.root}`, name: '', page: '1', parent: '', path: '/' },
            ...sheets.map((s, i) => ({ depth: 1, file: `${ROOT}/${s}`, name: s.slice(s.lastIndexOf('/') + 1, -'.kicad_sch'.length), page: String(i + 2), parent: '/', path: `/0000000${i}/` })),
          ] }));
          if (!o.report) { done(true); return; }
          const look = o.report === true ? { title: 'Report', html: true } : o.report;
          const rep: FakeModal = eng.showModal({ id: 'rep', title: look.title, x: 310, y: 190, w: 660, h: 420, html: look.html, buttons: [{ label: '&OK', on: () => { eng.hideModal(rep); done(true); } }] });
        };
        const progress: FakeModal = eng.showModal({ id: 'load', title: 'Import Schematic', x: 474, y: 334, w: 332, h: 131, gauge: true, texts: ['Elapsed time:'], buttons: [{ label: '&Cancel', on: () => finish(false) }] });
        setTimeout(() => finish(o.result ?? true), 10);
      });
    });
    (eng.Module as Record<string, unknown>).kicadImportSchematic = call;
    return call;
  }

  const brd = { path: 'boards/aht20.brd', bytes: b('<?xml version="1.0"?><eagle/>') };
  /** An Altium project as the host stages it: its sheets, its .PrjPcb and a .kicad_pro of KiCad's template named after it. */
  const EDP = [
    { path: 'eDP/power.SchDoc', bytes: b('cfb power') },
    { path: 'eDP/it6251_core.SchDoc', bytes: b('cfb core') },
    { path: 'eDP/eDP_adapter_dvt1.PrjPcb', bytes: b('[Design]') },
    { path: 'eDP/eDP_adapter_dvt1.kicad_pro', bytes: b('{}') },
  ];
  const EDP_ARGS = { name: 'eDP', files: EDP, open: 'eDP/it6251_core.SchDoc', sheets: ['eDP/power.SchDoc', 'eDP/it6251_core.SchDoc'], project: 'eDP/eDP_adapter_dvt1.PrjPcb', format: 'altium' };

  it('a sch frame opens KiCad\'s empty sheet at the target first (the import names the root after the loaded project), then imports the Altium project through kicadImportSchematic: project_file and sch0.. absolute and sorted, the root saved as <project stem>.kicad_sch with its sheets and project file', async () => {
    const eng = fakeEngine();
    const call = schImport(eng, { root: 'eDP/eDP_adapter_dvt1.kicad_sch', sheets: ['eDP/it6251_core.kicad_sch', 'eDP/power.kicad_sch'] });
    const stub = `${ROOT}/eDP/eDP_adapter_dvt1.kicad_sch`;
    let atOpen: string | null = null;
    eng.Module.kicadOpenFile.mockImplementation((p: string) => { eng.opened.push(p); const f = eng.files.get(p); atOpen = f == null ? null : new TextDecoder().decode(f); });
    const { send, got } = importer('?frame=sch', eng);
    const answer = await send('project.import', EDP_ARGS);
    // The stub: KiCad's empty sheet, written at the target and opened through project.open's own open, before the import.
    expect(eng.opened).toEqual([stub]);
    expect(atOpen).toMatch(/^\(kicad_sch\n\t\(version 20231120\)/);
    expect(atOpen).toBe(emptySheet(/\(uuid "([0-9a-f-]{36})"\)/.exec(atOpen!)![1]));
    expect(eng.Module.kicadOpenFile.mock.invocationCallOrder[0]).toBeLessThan(call.mock.invocationCallOrder[0]);
    expect(call).toHaveBeenCalledTimes(1);
    const [path, type, props] = call.mock.calls[0];
    expect(path).toBe('');
    expect(type).toBe('Altium');
    expect(typeof props).toBe('string');
    expect(JSON.parse(props)).toEqual({ project_file: `${ROOT}/eDP/eDP_adapter_dvt1.PrjPcb`, sch0: `${ROOT}/eDP/it6251_core.SchDoc`, sch1: `${ROOT}/eDP/power.SchDoc` });
    expect(eng.Module.kicadSaveBoard).not.toHaveBeenCalled();
    expect(answer).toEqual({ id: 1, ok: true, result: { opened: 'eDP/eDP_adapter_dvt1.kicad_sch', dropped: [], warnings: [], chrome: false } });
    // Every sheet file and the project file arrived through the frame's own Save, before the answer.
    const saved = got.filter((m) => m.type === 'ev.saved');
    expect(saved.map((m) => m.path).sort()).toEqual(['eDP/eDP_adapter_dvt1.kicad_pro', 'eDP/eDP_adapter_dvt1.kicad_sch', 'eDP/it6251_core.kicad_sch', 'eDP/power.kicad_sch']);
    for (const m of saved) expect(got.indexOf(m)).toBeLessThan(got.indexOf(answer!));
    expect(eng.ctrlS).toHaveBeenCalledTimes(1);
    expect(eng.clicks).toEqual([]);
    // The converted schematic is the frame's document, as after project.open: project.save is KiCad's Save again.
    expect(await send('project.save')).toMatchObject({ ok: true, result: { path: 'eDP/eDP_adapter_dvt1.kicad_sch' } });
    expect(eng.ctrlS).toHaveBeenCalledTimes(2);
  });

  it('a lone schematic opens the empty sheet at <stem>.kicad_sch beside it (no .kicad_pro staged: KiCad\'s defaults, as for a board), then imports with KiCad\'s type for its extension and no properties', async () => {
    const eng = fakeEngine();
    const call = schImport(eng, { root: 'sheets/core.kicad_sch' });
    const { send } = importer('?frame=sch', eng);
    expect(await send('project.import', { name: 'x', files: [{ path: 'sheets/core.SchDoc', bytes: b('cfb') }], open: 'sheets/core.SchDoc' })).toEqual({ id: 1, ok: true, result: { opened: 'sheets/core.kicad_sch', dropped: [], warnings: [], chrome: false } });
    expect(eng.opened).toEqual([`${ROOT}/sheets/core.kicad_sch`]);
    expect(call.mock.calls).toEqual([[`${ROOT}/sheets/core.SchDoc`, 'Altium', '{}']]);
  });

  it('a stub open that does not settle (a KiCad dialog holds the load) answers open_failed naming the target, and nothing is imported', async () => {
    const eng = fakeEngine();
    const call = schImport(eng, { root: 'x.kicad_sch' });
    eng.Module.kicadOpenFile.mockImplementation((p: string) => {
      eng.opened.push(p);
      (eng.Module as Record<string, unknown>).kicadOpenFileBusy = () => true;
      eng.showModal({ id: 'ask', title: 'Confirmation', x: 406, y: 334, w: 468, h: 132, texts: ['This file was created by a newer version of KiCad.'], buttons: [{ label: '&Yes' }, { label: '&No' }] });
    });
    const { send } = importer('?frame=sch', eng);
    expect(await send('project.import', { name: 'x', files: [{ path: 'x.SchDoc', bytes: b('cfb') }], open: 'x.SchDoc' })).toEqual({ id: 1, ok: false, error: { code: 'open_failed', message: 'x.kicad_sch' } });
    expect(call).not.toHaveBeenCalled();
  });

  it('a board import treats a "Report" box as any other dialog: only a schematic import\'s issues report is pressed', async () => {
    const eng = fakeEngine();
    let busy = false;
    (eng.Module as { kicadOpenFileBusy: () => boolean }).kicadOpenFileBusy = () => busy;
    eng.Module.kicadOpenFile.mockImplementation(() => {
      busy = true;
      return new Promise<boolean>((resolve) => {
        const rep: FakeModal = eng.showModal({ id: 'rep', title: 'Report', x: 310, y: 190, w: 660, h: 420, html: true, buttons: [{ label: '&OK', on: () => { eng.hideModal(rep); busy = false; resolve(true); } }] });
      });
    });
    const { send } = importer(undefined, eng);
    expect(await send('project.import', { name: 'a', files: [brd], open: brd.path })).toEqual({ id: 1, ok: false, error: { code: 'import_failed', message: 'dialog "Report"' } });
    expect(eng.clicks).toEqual(['Report:OK']);
  });

  it('the import call: each extension names KiCad\'s own importer type, and an Altium project lists its sheets as KiCad\'s project import does', () => {
    const R = '/p';
    expect(importCall('pcb', R, 'b/HiFive1.B01.PcbDoc')).toEqual({ name: 'kicadOpenFile', args: ['/p/b/HiFive1.B01.PcbDoc'] });
    const types: Array<[string, string]> = [['x.SchDoc', 'Altium'], ['x.SCHDOC', 'Altium'], ['x.sch', 'EAGLE'], ['x.csa', 'CADSTAR Schematic Archive'], ['x.asc', 'LTspice'], ['x.json', 'EasyEDA (JLCEDA) Std'], ['x.zip', 'EasyEDA (JLCEDA) Pro'], ['x.txt', 'PADS Logic']];
    for (const [file, type] of types) expect(importCall('sch', R, file)).toEqual({ name: 'kicadImportSchematic', args: [`/p/${file}`, type, '{}'] });
    // A std::set of wxString: duplicates once, in code point order (upper case before lower, an astral letter after U+FFFD).
    const call = importCall('sch', R, 'b/z.SchDoc', { project: 'p.PrjPcb', sheets: ['b/z.SchDoc', 'b/\u{1D400}.SchDoc', 'b/�.SchDoc', 'b/A.SchDoc', 'a/m.SchDoc', 'b/z.SchDoc'] });
    if (call.name !== 'kicadImportSchematic') throw new Error(`not a schematic import: ${call.name}`);
    expect(call.args.slice(0, 2)).toEqual(['', 'Altium']);
    expect(JSON.parse(call.args[2])).toEqual({ project_file: '/p/p.PrjPcb', sch0: '/p/a/m.SchDoc', sch1: '/p/b/A.SchDoc', sch2: '/p/b/z.SchDoc', sch3: '/p/b/�.SchDoc', sch4: '/p/b/\u{1D400}.SchDoc' });
    // Each frame's own kinds, and the converted file's path.
    expect(['b.PcbDoc', 'b.CMPcbDoc', 'b.cspcbdoc', 'b.SWPcbDoc', 'b.brd', 'b.fab'].every((p) => importable(p, 'pcb'))).toBe(true);
    expect(['b.SchDoc', 'b.PrjPcb', 'b.kicad_pcb', '.PcbDoc', 'b/.pcbdoc'].some((p) => importable(p, 'pcb'))).toBe(false);
    expect(['s.SchDoc', 's.sch', 's.CSA', 's.asc', 's.json', 's.zip', 's.txt'].every((p) => importable(p, 'sch'))).toBe(true);
    expect(['s.PcbDoc', 's.brd', 's.PrjPcb', 's.kicad_sch', '.txt', '.SchDoc'].some((p) => importable(p, 'sch'))).toBe(false);
    expect(importTarget('boards/x.PcbDoc', 'pcb')).toBe('boards/x.kicad_pcb');
    expect(importTarget('sheets/x.SchDoc', 'sch')).toBe('sheets/x.kicad_sch');
    expect(importTarget('eDP/eDP_adapter_dvt1.PrjPcb', 'sch')).toBe('eDP/eDP_adapter_dvt1.kicad_sch');
    expect(importTarget('eDP/eDP_adapter_dvt1.PrjPcb', 'pcb')).toBeNull();
    expect(importTarget('x.SchDoc', 'pcb')).toBeNull();
  });

  it('a pcb frame imports an Altium board (Designer, Circuit Maker, Circuit Studio, SolidWorks) through kicadOpenFile and saves <stem>.kicad_pcb', async () => {
    const eng = fakeEngine();
    kicadImport(eng);
    const { send } = importer(undefined, eng);
    expect(await send('project.import', { name: 'HiFive', files: [{ path: 'HiFive1.B01.PcbDoc', bytes: b('cfb') }], open: 'HiFive1.B01.PcbDoc', format: 'altium' })).toEqual({ id: 1, ok: true, result: { opened: 'HiFive1.B01.kicad_pcb', dropped: [], warnings: [], chrome: false } });
    expect(eng.opened).toEqual([`${ROOT}/HiFive1.B01.PcbDoc`]);
    expect(eng.Module.kicadSaveBoard).toHaveBeenCalledWith(`${ROOT}/HiFive1.B01.kicad_pcb`);
    let id = 1;
    for (const ext of ['CMPcbDoc', 'cspcbdoc', 'SWPcbDoc']) {
      expect(await send('project.import', { name: 'b', files: [{ path: `b.${ext}`, bytes: b('cfb') }], open: `b.${ext}` })).toEqual({ id: ++id, ok: true, result: { opened: 'b.kicad_pcb', dropped: [], warnings: [], chrome: false } });
    }
    expect(eng.opened).toEqual([`${ROOT}/HiFive1.B01.PcbDoc`, `${ROOT}/b.CMPcbDoc`, `${ROOT}/b.cspcbdoc`, `${ROOT}/b.SWPcbDoc`]);
  });

  it('answers without the chrome watch, which runs on behind the answer for an engine that does not hold its own chrome', async () => {
    const eng = fakeEngine();
    kicadImport(eng);
    const { send } = importer(undefined, eng);
    await withWatchWindow(1_500, async () => {
      const t0 = Date.now();
      expect(await send('project.import', { name: 'b', files: [{ path: 'b.PcbDoc', bytes: b('cfb') }], open: 'b.PcbDoc' })).toEqual({ id: 1, ok: true, result: { opened: 'b.kicad_pcb', dropped: [], warnings: [], chrome: false } });
      expect(Date.now() - t0).toBeLessThan(1_000);   // never the watch's window
      const calls = eng.Module.kicadSetChrome.mock.calls.length;
      // KiCad shows its menu bar after the answer: the watch hides it.
      eng.chrome.push({ typeName: 'wxMenuBar', visible: true });
      await settle(60);
      expect(eng.chrome).toEqual([]);
      expect(eng.Module.kicadSetChrome.mock.calls.length).toBe(calls + 1);
    });
  });

  it('the watch an import\'s own end started hides the menu bar while that import still fits its view, as its settle always did', async () => {
    const eng = fakeEngine();
    kicadImport(eng);
    const vp = { cx: 0, cy: 0, scale: 1e-5, w: 1211, h: 878 };
    (eng.Module as Record<string, unknown>).kicadCollabGetViewport = () => JSON.stringify(vp);
    // KiCad shows its menu bar 3 ms after the converted board's save: after the settle's one hide.
    eng.Module.kicadSaveBoard.mockImplementation((p: string): unknown => {
      eng.win.FS?.writeFile(p, '(kicad_pcb saved)');
      setTimeout(() => eng.chrome.push({ typeName: 'wxMenuBar', visible: true }), 3);
      return undefined;
    });
    // The import's fit (Home, once the drawing's size held 15 ms) notes whether the bar is still up.
    const barsAtFit: number[] = [];
    const engineKeys = eng.win.dispatchEvent.bind(eng.win);
    Object.assign(eng.win, {
      dispatchEvent: (e: Event) => {
        if (e.type === 'keydown' && (e as KeyboardEvent).code === 'Home') { vp.scale = vp.w / 1e8; barsAtFit.push(eng.chrome.length); }
        return engineKeys(e);
      },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });
    const { send } = importer(undefined, eng);
    await withWatchWindow(1_500, async () => {
      expect(await send('project.import', { name: 'b', files: [{ path: 'b.PcbDoc', bytes: b('cfb') }], open: 'b.PcbDoc' })).toMatchObject({ id: 1, ok: true, result: { opened: 'b.kicad_pcb' } });
      expect(barsAtFit).toEqual([0]);
      expect(eng.chrome).toEqual([]);
    }, 1);
  });

  it('a chrome watch left from an open keeps out of the next import: the engine is not called beside the import\'s own calls', async () => {
    const eng = fakeEngine();
    kicadImport(eng);
    const whileLoading: boolean[] = [];
    eng.Module.kicadSetChrome.mockImplementation((on: boolean) => {
      whileLoading.push(eng.Module.kicadOpenFileBusy());
      eng.chrome.length = 0;
      if (on) eng.chrome.push({ typeName: 'wxMenuBar', visible: true });
      return true;
    });
    // KiCad's menu bar comes up as the import's load begins and stays up through it.
    const load = eng.Module.kicadOpenFile.getMockImplementation() as (p: string) => unknown;
    let callsAtLoad = -1;
    eng.Module.kicadOpenFile.mockImplementation((p: string) => {
      if (p.endsWith('.PcbDoc')) {
        callsAtLoad = eng.Module.kicadSetChrome.mock.calls.length;
        eng.chrome.push({ typeName: 'wxMenuBar', visible: true });
      }
      return load(p);
    });
    let callsAtSave = -1;
    eng.Module.kicadSaveBoard.mockImplementation((p: string): unknown => { callsAtSave = eng.Module.kicadSetChrome.mock.calls.length; eng.win.FS?.writeFile(p, '(kicad_pcb saved)'); return undefined; });
    const { send } = importer(undefined, eng);
    await withWatchWindow(1_500, async () => {
      expect(await send('project.open', { name: 'x', files: [{ path: 'x.kicad_pcb', bytes: b('(kicad_pcb)') }] })).toMatchObject({ id: 1, ok: true, result: { chrome: false } });
      // The open's watch is running (read every ms) when the import starts.
      expect(await send('project.import', { name: 'b', files: [{ path: 'b.PcbDoc', bytes: b('cfb') }], open: 'b.PcbDoc' })).toMatchObject({ id: 2, ok: true, result: { opened: 'b.kicad_pcb', chrome: false } });
      expect(callsAtLoad).toBeGreaterThan(0);
      expect(callsAtSave).toBe(callsAtLoad);   // nothing hid the bar before the import's own settle, which follows the save
      expect(whileLoading).not.toContain(true);
      expect(eng.chrome).toEqual([]);
    }, 1);
  });

  /**
   * A responder wired to the frame's real fatal gate as src/main.ts wires it:
   * onEngineStopped is the gate's importStopped, and a fatal is emitted on the port.
   */
  function gated(eng = fakeEngine()) {
    const shown: Array<string | undefined> = [];
    let gate: FatalGate | null = null;
    const io = importer(undefined, eng, (why) => gate?.importStopped(why));
    gate = createFatalGate({ started: () => false, show: (code) => shown.push(code), emit: (code) => io.r.emit({ type: 'ev.state', phase: 'fatal', detail: code }), oom: () => false, log: () => undefined });
    const fatals = () => io.got.filter((m) => m.type === 'ev.state' && m.phase === 'fatal');
    return { ...io, gate, shown, fatals };
  }

  it('a trapped import call (it rejects with a RuntimeError, its load guard and "Load PCB" left behind) answers import_failed at once naming it, enters the engine no more, and stops the frame with no ev.state fatal', async () => {
    const eng = fakeEngine();
    // As measured on engine run 4 (2026-10-16): the open shows its progress
    // dialog, then traps; no destructor runs, so the busy guard holds for good,
    // and the engine's mutators (kicadSetChrome) queue behind it forever.
    let busy = false;
    (eng.Module as { kicadOpenFileBusy: () => boolean }).kicadOpenFileBusy = () => busy;
    eng.Module.kicadOpenFile.mockImplementation(() => {
      busy = true;
      eng.showModal({ id: 'load', title: 'Load PCB', x: 474, y: 334, w: 332, h: 131, gauge: true, texts: ['Elapsed time:'], buttons: [{ label: '&Cancel' }] });
      return Promise.reject(new WebAssembly.RuntimeError('unreachable'));
    });
    eng.Module.kicadSetChrome.mockImplementation((() => new Promise(() => undefined)) as unknown as (on: boolean) => boolean);
    const terminalize = vi.fn();
    (eng.win as unknown as Record<string, unknown>).__wxScheduler = { terminalize };
    const { send, gate, shown, fatals } = gated(eng);
    const t0 = Date.now();
    const answer = await send('project.import', { name: 'HiFive', files: [{ path: 'HiFive1.B01.PcbDoc', bytes: b('cfb') }], open: 'HiFive1.B01.PcbDoc' }, 1_000);
    expect(answer).toEqual({ id: 1, ok: false, error: { code: 'import_failed', message: 'the engine stopped: RuntimeError: unreachable' } });
    expect(Date.now() - t0).toBeLessThan(1_000);   // never the 60 s bound, never the chrome settle's 30 s
    expect(eng.Module.kicadSetChrome).not.toHaveBeenCalled();
    expect(eng.Module.kicadSaveBoard).not.toHaveBeenCalled();
    expect(terminalize).toHaveBeenCalledWith('island import', 'the engine stopped: RuntimeError: unreachable');
    // The frame shows its fatal screen, and sends no ev.state fatal: the answer and the
    // not_ready gate tell the host, which may be mid hand-off (re-review 2026-10-16).
    expect(shown).toEqual(['crash']);
    expect(gate.isFatal()).toBe(true);
    // The dead engine's later uncaught trap sends none either: the frame is latched.
    gate.uncaught('RuntimeError: unreachable');
    await settle(20);
    expect(fatals()).toEqual([]);
    // Every later request but shutdown answers at once, and nothing reaches the engine.
    expect(await send('view.fit', undefined, 500)).toEqual({ id: 2, ok: false, error: { code: 'not_ready', message: 'the engine stopped' } });
    expect(await send('project.import', { name: 'b', files: [{ path: 'b.PcbDoc', bytes: b('cfb') }], open: 'b.PcbDoc' }, 500)).toEqual({ id: 3, ok: false, error: { code: 'not_ready', message: 'the engine stopped' } });
    expect(eng.Module.kicadOpenFile).toHaveBeenCalledTimes(1);
    expect(shown).toEqual(['crash']);
    expect(fatals()).toEqual([]);
    expect(await send('shutdown', undefined, 500)).toEqual({ id: 4, ok: true, result: {} });
  });

  it('a crash outside an import still sends ev.state fatal crash on the port', async () => {
    const { send, gate, shown, fatals } = gated();
    expect(await send('view.fit')).toMatchObject({ id: 1, ok: true });
    gate.uncaught('RuntimeError: memory access out of bounds');
    await settle(20);
    expect(shown).toEqual(['crash']);
    expect(fatals()).toEqual([{ type: 'ev.state', phase: 'fatal', detail: 'crash' }]);
  });

  it('a rejected import call that left the engine idle (no trap) is the engine\'s open failure, named by its error, and the frame goes on', async () => {
    const eng = fakeEngine();
    (eng.Module as { kicadOpenFileBusy: () => boolean }).kicadOpenFileBusy = () => false;
    eng.Module.kicadOpenFile.mockImplementation(() => Promise.reject(new Error('the C++ exception escaped')));
    const terminalize = vi.fn();
    (eng.win as unknown as Record<string, unknown>).__wxScheduler = { terminalize };
    const stops: string[] = [];
    const { send } = importer(undefined, eng, (why) => stops.push(why));
    expect(await send('project.import', { name: 'b', files: [{ path: 'b.PcbDoc', bytes: b('cfb') }], open: 'b.PcbDoc' })).toEqual({ id: 1, ok: false, error: { code: 'import_failed', message: 'the engine\'s open failed (Error: the C++ exception escaped)' } });
    expect(terminalize).not.toHaveBeenCalled();
    expect(stops).toEqual([]);
    expect(await send('view.fit')).toMatchObject({ id: 2, ok: true });
  });

  it('each frame imports only its own kind: a board, sheets or a project in the wrong frame, or sheets and a project out of step, answer bad_args, and nothing is staged', async () => {
    const sch = importer('?frame=sch');
    const call = schImport(sch.eng, { root: 'x.kicad_sch' });
    const pcbdoc = { path: 'board.PcbDoc', bytes: b('cfb') };
    const badSch = [
      { name: 'x', files: [pcbdoc], open: 'board.PcbDoc' },                              // an Altium board is the pcb frame's
      { name: 'x', files: [brd], open: brd.path },                                       // so is any board
      { name: 'x', files: EDP, open: 'eDP/eDP_adapter_dvt1.PrjPcb' },                     // the project is never the open
      { name: 'x', files: EDP, open: 'eDP/x.kicad_sch' },                                // project.open's kind
      { ...EDP_ARGS, project: undefined },                                               // sheets without a project
      { ...EDP_ARGS, sheets: undefined },                                                // a project without sheets
      { ...EDP_ARGS, sheets: 'eDP/power.SchDoc' },                                       // not a list
      { ...EDP_ARGS, sheets: [] },                                                       // an empty list
      { ...EDP_ARGS, sheets: [...EDP_ARGS.sheets, 'eDP/notes.sch'] },                    // a sheet that is no Altium sheet
      { ...EDP_ARGS, sheets: [...EDP_ARGS.sheets, 7] },
      { ...EDP_ARGS, sheets: [EDP_ARGS.open, ...Array.from({ length: 4096 }, (_, i) => `s${i}.SchDoc`)] },  // more sheets than files
      { ...EDP_ARGS, open: 'eDP/other.SchDoc' },                                         // the open is not one of the sheets
      { ...EDP_ARGS, project: 'eDP/eDP_adapter_dvt1.PrjPCB.bak' },                       // no Altium project file
      { ...EDP_ARGS, project: 5 },
    ];
    for (const args of badSch) expect(await sch.send('project.import', args)).toMatchObject({ ok: false, error: { code: 'bad_args', message: 'project.import' } });
    expect(call).not.toHaveBeenCalled();
    expect([...sch.eng.files.keys()]).toEqual([]);
    const pcb = importer();
    kicadImport(pcb.eng);
    const badPcb = [
      { name: 'x', files: EDP, open: 'eDP/power.SchDoc' },                               // a schematic is the sch frame's
      { ...EDP_ARGS, open: 'board.PcbDoc', files: [...EDP, pcbdoc] },                   // sheets and a project are the sch frame's
      { name: 'x', files: [pcbdoc], open: 'board.PcbDoc', project: 'eDP/eDP_adapter_dvt1.PrjPcb' },
      { name: 'x', files: [pcbdoc], open: 'board.PcbDoc', sheets: ['eDP/power.SchDoc'] },
    ];
    for (const args of badPcb) expect(await pcb.send('project.import', args)).toMatchObject({ ok: false, error: { code: 'bad_args', message: 'project.import' } });
    expect(pcb.eng.opened).toEqual([]);
    expect([...pcb.eng.files.keys()]).toEqual([]);
  });

  it('sheets or a project file not among the written files answer open_failed, and nothing is imported', async () => {
    const eng = fakeEngine();
    const call = schImport(eng, { root: 'eDP/eDP_adapter_dvt1.kicad_sch' });
    const { send } = importer('?frame=sch', eng);
    const missing = { ...EDP_ARGS, sheets: [...EDP_ARGS.sheets, 'eDP/usb.SchDoc'] };
    expect(await send('project.import', missing)).toEqual({ id: 1, ok: false, error: { code: 'open_failed', message: 'eDP/usb.SchDoc' } });
    const dropped = { ...EDP_ARGS, files: [...EDP, { path: '../evil.SchDoc', bytes: b('x') }], sheets: [...EDP_ARGS.sheets, '../evil.SchDoc'] };
    expect(await send('project.import', dropped)).toEqual({ id: 2, ok: false, error: { code: 'open_failed', message: '../evil.SchDoc' } });
    const noProject = { ...EDP_ARGS, files: EDP.filter((f) => !f.path.endsWith('.PrjPcb')) };
    expect(await send('project.import', noProject)).toEqual({ id: 3, ok: false, error: { code: 'open_failed', message: 'eDP/eDP_adapter_dvt1.PrjPcb' } });
    expect(call).not.toHaveBeenCalled();
    expect(await send('project.save')).toMatchObject({ ok: false, error: { code: 'not_ready' } });
  });

  it('the importer\'s issues report (KiCad\'s "Report", lines drawn in an HTML box over a lone OK) gets OK, and the import stands with a line saying KiCad reported issues', async () => {
    const eng = fakeEngine();
    schImport(eng, { root: 'x.kicad_sch', report: true });
    const { send } = importer('?frame=sch', eng);
    expect(await send('project.import', { name: 'x', files: [{ path: 'x.SchDoc', bytes: b('cfb') }], open: 'x.SchDoc' })).toEqual({ id: 1, ok: true, result: { opened: 'x.kicad_sch', dropped: [], warnings: [SCHEMATIC_ISSUES_LINE], chrome: false } });
    expect(eng.clicks).toEqual(['Report:OK']);
    expect(eng.modals).toEqual([]);
  });

  it('the issues report is recognized by either half alone: its "Report" title over a lone OK, or its HTML box over a lone OK', async () => {
    for (const look of [{ title: 'Report', html: false }, { title: 'Import issues', html: true }]) {
      const eng = fakeEngine();
      schImport(eng, { root: 'x.kicad_sch', report: look });
      const { send } = importer('?frame=sch', eng);
      expect(await send('project.import', { name: 'x', files: [{ path: 'x.SchDoc', bytes: b('cfb') }], open: 'x.SchDoc' })).toEqual({ id: 1, ok: true, result: { opened: 'x.kicad_sch', dropped: [], warnings: [SCHEMATIC_ISSUES_LINE], chrome: false } });
      expect(eng.clicks).toEqual([`${look.title}:OK`]);
    }
    // Neither half: a lone OK under another title and no HTML box is any other dialog, and fails the import.
    const eng = fakeEngine();
    schImport(eng, { root: 'x.kicad_sch', report: { title: 'Notice', html: false } });
    const { send } = importer('?frame=sch', eng);
    expect(await send('project.import', { name: 'x', files: [{ path: 'x.SchDoc', bytes: b('cfb') }], open: 'x.SchDoc' })).toEqual({ id: 1, ok: false, error: { code: 'import_failed', message: 'dialog "Notice"' } });
  });

  it('a board import keeps its rules for KiCad\'s "Error" box with a details pane: pressed as a log report, the refusal answered as before', async () => {
    const eng = fakeEngine();
    let busy = false;
    (eng.Module as { kicadOpenFileBusy: () => boolean }).kicadOpenFileBusy = () => busy;
    eng.Module.kicadOpenFile.mockImplementation(() => {
      busy = true;
      return new Promise<boolean>((resolve) => {
        const box: FakeModal = eng.showModal({ id: 'err', title: 'Error', x: 406, y: 334, w: 468, h: 160, pane: true, texts: ['Error loading PCB.'], buttons: [{ label: '&OK', on: () => { eng.hideModal(box); busy = false; resolve(false); } }] });
      });
    });
    const { send } = importer(undefined, eng);
    expect(await send('project.import', { name: 'a', files: [brd], open: brd.path })).toEqual({ id: 1, ok: false, error: { code: 'import_failed', message: 'the engine could not import the file: Error loading PCB.' } });
    expect(eng.clicks).toEqual(['Error:OK']);
  });

  it('a failed stub open settles KiCad\'s chrome before it answers, as project.open\'s failure does', async () => {
    const eng = fakeEngine();
    schImport(eng, { root: 'x.kicad_sch' });
    eng.Module.kicadOpenFile.mockImplementation((p: string) => {
      eng.opened.push(p);
      eng.chrome.push({ typeName: 'wxMenuBar', visible: true });   // the load showed the menu bar
      (eng.Module as Record<string, unknown>).kicadOpenFileBusy = () => true;
      eng.showModal({ id: 'ask', title: 'Confirmation', x: 406, y: 334, w: 468, h: 132, texts: ['Reload?'], buttons: [{ label: '&Yes' }, { label: '&No' }] });
    });
    const { send } = importer('?frame=sch', eng);
    eng.Module.kicadSetChrome.mockClear();
    expect(await send('project.import', { name: 'x', files: [{ path: 'x.SchDoc', bytes: b('cfb') }], open: 'x.SchDoc' })).toEqual({ id: 1, ok: false, error: { code: 'open_failed', message: 'x.kicad_sch' } });
    expect(eng.Module.kicadSetChrome).toHaveBeenCalledWith(false);
    expect(eng.chrome).toEqual([]);
  });

  it('KiCad\'s error box during a schematic import (an IO_ERROR or an exception) fails it with the box\'s text, closed with its OK, even with a details pane', async () => {
    const eng = fakeEngine();
    let busy = false;
    (eng.Module as Record<string, unknown>).kicadOpenFileBusy = () => busy;
    (eng.Module as Record<string, unknown>).kicadImportSchematic = vi.fn(() => {
      busy = true;
      return new Promise<boolean>((resolve) => {
        const box: FakeModal = eng.showModal({ id: 'err', title: 'Error', x: 406, y: 334, w: 468, h: 160, pane: true, texts: [`Error loading schematic '${ROOT}/x.SchDoc'.`], buttons: [{ label: '&OK', on: () => { eng.hideModal(box); busy = false; resolve(false); } }] });
      });
    });
    const { send, got } = importer('?frame=sch', eng);
    expect(await send('project.import', { name: 'x', files: [{ path: 'x.SchDoc', bytes: b('cfb') }], open: 'x.SchDoc' })).toEqual({ id: 1, ok: false, error: { code: 'import_failed', message: `dialog "Error": Error loading schematic '${ROOT}/x.SchDoc'.`.slice(0, 200) } });
    expect(eng.clicks).toEqual(['Error:OK']);
    expect(eng.modals).toEqual([]);
    expect(eng.ctrlS).not.toHaveBeenCalled();
    expect(got.filter((m) => m.type === 'ev.saved')).toEqual([]);
    expect(await send('project.save')).toMatchObject({ ok: false, error: { code: 'not_ready' } });
  });

  it('a sch frame without kicadImportSchematic answers unsupported, naming it, and stages nothing', async () => {
    const { send, eng } = importer('?frame=sch');
    expect(await send('project.import', { name: 'x', files: [{ path: 'x.SchDoc', bytes: b('cfb') }], open: 'x.SchDoc' })).toEqual({ id: 1, ok: false, error: { code: 'unsupported', message: 'kicadImportSchematic' } });
    expect([...eng.files.keys()]).toEqual([]);
  });

  it('bad args and a foreign open answer bad_args; nothing is staged', async () => {
    const { send, eng } = importer();
    const bad = [
      { name: 'x', files: [brd] },                                     // no open
      { name: 'x', files: [brd], open: 'boards/aht20.kicad_pcb' },     // the frame's own kind is project.open's
      { name: 'x', files: [brd], open: 'boards/aht20.sch' },           // a schematic
      { name: 'x', files: [brd], open: 'copper.gbr' },                 // no importer reads Gerber
      { name: 'x', files: [brd], open: 'boards/.brd' },                // no stem
      { name: 'x', files: [brd], open: brd.path, format: 5 },
      { name: 'x', files: [brd], open: brd.path, format: 'e'.repeat(65) },
      { name: 'x', files: [brd], open: brd.path, extra: true },
      { name: 'x', files: [{ path: brd.path, bytes: brd.bytes.buffer }], open: brd.path },
      { name: 7, files: [brd], open: brd.path },
    ];
    for (const args of bad) expect(await send('project.import', args)).toMatchObject({ ok: false, error: { code: 'bad_args', message: 'project.import' } });
    expect(await send('project.import')).toMatchObject({ ok: false, error: { code: 'bad_args' } });
    expect(eng.opened).toEqual([]);
    expect([...eng.files.keys()]).toEqual([]);
    // An open that names no staged file is open_failed, as for project.open.
    expect(await send('project.import', { name: 'x', files: [brd], open: 'boards/other.brd' })).toMatchObject({ ok: false, error: { code: 'open_failed' } });
    expect(eng.opened).toEqual([]);
  });

  it('drives the layer mapping and the log report, saves <stem>.kicad_pcb beside the source and answers its warnings', async () => {
    const eng = fakeEngine();
    kicadImport(eng, { mapping: true, report: ["Ignoring a wire since Eagle layer 'tRestrict' (41) was not mapped", "Ignoring a wire since Eagle layer 'tRestrict' (41) was not mapped", 'The design has been imported.\nPlease review the import errors.'] });
    const consoleBefore = { ...eng.engineConsole };
    const { send, got } = importer(undefined, eng);
    const answer = await send('project.import', { name: 'AHT20', files: [brd, { path: '../evil.txt', bytes: b('x') }], open: brd.path, format: 'eagle' });
    expect(answer).toEqual({ id: 1, ok: true, result: {
      opened: 'boards/aht20.kicad_pcb',
      dropped: ['../evil.txt'],
      warnings: ["Ignoring a wire since Eagle layer 'tRestrict' (41) was not mapped", 'The design has been imported. Please review the import errors.'],
      chrome: false,
    } });
    // KiCad's own open on the staged source; Auto-Match, then OK, then the report's OK; the progress reporter untouched.
    expect(eng.opened).toEqual([`${ROOT}/boards/aht20.brd`]);
    expect(eng.clicks).toEqual(['Edit Mapping of Imported Layers:Auto-Match Layers', 'Edit Mapping of Imported Layers:OK', 'KiCad PCB Editor Warning:OK']);
    expect(eng.modals).toEqual([]);
    // The converted board was saved through the engine and reached the host before the answer.
    expect(eng.Module.kicadSaveBoard).toHaveBeenCalledWith(`${ROOT}/boards/aht20.kicad_pcb`);
    const events = got.filter((m) => m.type != null && m.type !== 'ev.ready' && m.type !== 'ev.menu');
    expect(events).toEqual([
      { type: 'ev.state', phase: 'staging' },
      { type: 'ev.state', phase: 'opening' },
      { type: 'ev.saved', path: 'boards/aht20.kicad_pcb', bytes: b('(kicad_pcb saved)') },
    ]);
    expect(got.indexOf(events[2])).toBeLessThan(got.indexOf(answer!));
    // The console tap is gone: every method is the engine's own again.
    expect({ ...eng.engineConsole }).toEqual(consoleBefore);

    // The converted board is the frame's document, as after project.open.
    eng.Module.kicadSaveBoard.mockClear();
    expect(await send('project.save')).toEqual({ id: 2, ok: true, result: { path: 'boards/aht20.kicad_pcb', saved: ['boards/aht20.kicad_pcb'] } });
    expect(eng.Module.kicadSaveBoard).toHaveBeenCalledWith(`${ROOT}/boards/aht20.kicad_pcb`);
    expect(await send('layers.get')).toMatchObject({ ok: true });
    expect(await send('layers.visible', { id: 2, visible: false })).toEqual({ id: 4, ok: true, result: {} });
    expect(await send('view.fit')).toEqual({ id: 5, ok: true, result: {} });
    expect(await send('key.press', { key: 'a', code: 'KeyA' })).toEqual({ id: 6, ok: true, result: {} });
    // Ctrl+S in the editor reaches the host too.
    got.length = 0;
    eng.files.set(`${ROOT}/boards/aht20.kicad_pcb`, b('(kicad_pcb edited)'));
    eng.win.kicadCollab?.onSave?.(`${ROOT}/boards/aht20.kicad_pcb`);
    await settle();
    expect(got).toEqual([{ type: 'ev.saved', path: 'boards/aht20.kicad_pcb', bytes: b('(kicad_pcb edited)') }]);
  });

  it('gives the drawing wx\'s keyboard focus back after an import, with the boot\'s one synthetic click, and not after a failed one', async () => {
    // No DOM in this suite: stand-ins that keep the type and the point.
    vi.stubGlobal('MouseEvent', class extends Event { constructor(type: string, init: Record<string, unknown> = {}) { super(type, init as EventInit); Object.assign(this, { clientX: init.clientX, clientY: init.clientY }); } });
    vi.stubGlobal('PointerEvent', class extends Event { constructor(type: string, init: Record<string, unknown> = {}) { super(type, init as EventInit); Object.assign(this, { clientX: init.clientX, clientY: init.clientY }); } });
    const eng = fakeEngine();
    kicadImport(eng, { mapping: true });
    const seen: string[] = [];
    const canvas = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 800 }), dispatchEvent: (e: Event) => { seen.push(`${e.type}@${(e as MouseEvent).clientX},${(e as MouseEvent).clientY}`); return true; } };
    (eng.win.document as unknown as { getElementById: (id: string) => unknown }).getElementById = (id: string) => (id === 'canvas' ? canvas : null);
    const { send } = importer(undefined, eng);
    expect(await send('project.import', { name: 'a', files: [brd], open: brd.path })).toMatchObject({ ok: true });
    expect(seen).toEqual(['pointerdown@1272,792', 'mousedown@1272,792', 'pointerup@1272,792', 'mouseup@1272,792', 'click@1272,792']);
    seen.length = 0;
    eng.Module.kicadOpenFile.mockImplementation(() => Promise.resolve(false));
    expect(await send('project.import', { name: 'a', files: [brd], open: brd.path })).toMatchObject({ ok: false, error: { code: 'import_failed' } });
    expect(seen).toEqual([]);
  });

  it('answers once the converted board is fitted at the drawing\'s settled size; the fit then holds through the host\'s resizes until the reader steers', async () => {
    const eng = fakeEngine();
    kicadImport(eng);
    // The engine's view: KiCad keeps its scale on a resize, and Home fits the board to the drawing.
    const vp = { cx: 0, cy: 0, scale: 1e-5, w: 1211, h: 878 };
    (eng.Module as Record<string, unknown>).kicadCollabGetViewport = () => JSON.stringify(vp);
    const homes: Array<{ w: number; answered: boolean }> = [];
    let got: Array<Record<string, unknown>> = [];
    const listeners = new Map<string, Set<(e: Event) => void>>();
    const engineKeys = eng.win.dispatchEvent.bind(eng.win);
    Object.assign(eng.win, {
      dispatchEvent: (e: Event) => {
        if (e.type === 'keydown' && (e as KeyboardEvent).code === 'Home') { vp.scale = vp.w / 1e8; homes.push({ w: vp.w, answered: got.some((m) => m.id === 1) }); }
        return engineKeys(e);
      },
      addEventListener: (t: string, h: (e: Event) => void) => { const set = listeners.get(t) ?? new Set(); set.add(h); listeners.set(t, set); },
      removeEventListener: (t: string, h: (e: Event) => void) => listeners.get(t)?.delete(h),
    });
    const real = (type: string): void => { for (const h of listeners.get(type) ?? []) h({ type, isTrusted: true } as Event); };
    const r = importer(undefined, eng);
    got = r.got;
    const resize = async (w: number): Promise<void> => { vp.w = w; await settle(80); };

    expect(await r.send('project.import', { name: 'a', files: [brd], open: brd.path })).toMatchObject({ ok: true });
    // The import fitted the board itself, at the size it settled at, before it answered.
    expect(homes).toEqual([{ w: 1211, answered: false }]);
    // A host's fit right after the answer changes nothing: the view is fitted at this size.
    expect(await r.send('view.fit')).toEqual({ id: 2, ok: true, result: {} });
    expect(homes).toHaveLength(1);
    // The host lays its page out again: the frame narrows, and the board is fitted again once the size holds.
    await resize(1103);
    expect(homes.map((h) => h.w)).toEqual([1211, 1103]);
    // The reader zooms (a host key): from then on a resize leaves the view alone.
    expect(await r.send('key.press', { key: 'F1', code: 'F1' })).toEqual({ id: 3, ok: true, result: {} });
    await resize(1000);
    expect(homes.map((h) => h.w)).toEqual([1211, 1103]);
    // A host fit presses Home again and holds again, until a real wheel in the frame.
    expect(await r.send('view.fit')).toEqual({ id: 4, ok: true, result: {} });
    expect(homes.map((h) => h.w)).toEqual([1211, 1103, 1000]);
    await resize(1100);
    expect(homes.map((h) => h.w)).toEqual([1211, 1103, 1000, 1100]);
    real('wheel');
    await resize(900);
    expect(homes.map((h) => h.w)).toEqual([1211, 1103, 1000, 1100]);
    // A new document starts unfitted: the watch stays off until the next fit.
    expect(await r.send('view.fit')).toMatchObject({ ok: true });
    expect(await r.send('project.forget')).toMatchObject({ ok: true });
    await resize(800);
    expect(homes.map((h) => h.w)).toEqual([1211, 1103, 1000, 1100, 900]);
    // shutdown stops the watch and its listeners.
    expect(await r.send('view.fit')).toMatchObject({ ok: true });
    expect(await r.send('shutdown')).toMatchObject({ ok: true });
    expect([...listeners.values()].every((set) => set.size === 0)).toBe(true);
    await resize(700);
    expect(homes.map((h) => h.w)).toEqual([1211, 1103, 1000, 1100, 900, 800]);
  });

  it('stages KiCad\'s display settings beside the foreign board before the engine opens it, and never reports them', async () => {
    const eng = fakeEngine();
    kicadImport(eng);
    const prl = `${ROOT}/boards/aht20.kicad_prl`;
    const load = eng.Module.kicadOpenFile.getMockImplementation()!;
    let atLoad: string | null = null;
    eng.Module.kicadOpenFile.mockImplementation((p: string) => {
      const f = eng.files.get(prl);
      atLoad = f == null ? null : new TextDecoder().decode(f);
      return load(p);
    });
    const { send, got } = importer(undefined, eng);
    expect(await send('project.import', { name: 'AHT20', files: [brd], open: brd.path })).toMatchObject({ ok: true, result: { opened: 'boards/aht20.kicad_pcb', dropped: [] } });
    // Named after the source, the project KiCad's open loads for it.
    expect(JSON.parse(atLoad!)).toEqual({ board: { opacity: { images: 1, pads: 1, shapes: 1, tracks: 1, vias: 1, zones: 1 }, visible_items: [...VISIBLE_ITEMS] }, meta: { filename: 'aht20.kicad_prl', version: 5 } });
    expect(got.filter((m) => m.type === 'ev.saved').map((m) => m.path)).toEqual(['boards/aht20.kicad_pcb']);
    got.length = 0;
    eng.win.kicadCollab?.onSave?.(prl);
    eng.files.set(`${ROOT}/boards/aht20.kicad_pcb`, b('(kicad_pcb edited)'));
    eng.win.kicadCollab?.onSave?.(`${ROOT}/boards/aht20.kicad_pcb`);
    await settle();
    expect(got).toEqual([{ type: 'ev.saved', path: 'boards/aht20.kicad_pcb', bytes: b('(kicad_pcb edited)') }]);
  });

  it('a board with no dialog imports straight through, an upper case extension included', async () => {
    const eng = fakeEngine();
    kicadImport(eng);
    const { send } = importer(undefined, eng);
    expect(await send('project.import', { name: 'p', files: [{ path: 'Glyphs.PCB', bytes: b('ACCEL_ASCII') }], open: 'Glyphs.PCB' })).toEqual({ id: 1, ok: true, result: { opened: 'Glyphs.kicad_pcb', dropped: [], warnings: [], chrome: false } });
    expect(eng.clicks).toEqual([]);
  });

  it('the engine\'s refusal is import_failed: its message box is closed, nothing is saved and there is no document', async () => {
    const eng = fakeEngine();
    let busy = false;
    (eng.Module as { kicadOpenFileBusy: () => boolean }).kicadOpenFileBusy = () => busy;
    eng.Module.kicadOpenFile.mockImplementation((p: string) => {
      eng.opened.push(p);
      busy = true;
      return new Promise<boolean>((resolve) => {
        const box: FakeModal = eng.showModal({ id: 'err', title: 'Error', x: 406, y: 334, w: 468, h: 132, texts: ['File format is not supported'], buttons: [{ label: '&OK', on: () => { eng.hideModal(box); busy = false; resolve(false); } }] });
      });
    });
    const { send, got } = importer(undefined, eng);
    const answer = await send('project.import', { name: 'a', files: [{ path: 'trs80.brd', bytes: b('allegro') }], open: 'trs80.brd' });
    expect(answer).toMatchObject({ ok: false, error: { code: 'import_failed' } });
    expect((answer as { error: { message: string } }).error.message).toContain('File format is not supported');
    expect(eng.clicks).toEqual(['Error:OK']);
    expect(eng.modals).toEqual([]);
    expect(eng.Module.kicadSaveBoard).not.toHaveBeenCalled();
    expect(got.filter((m) => m.type === 'ev.saved')).toEqual([]);
    expect(await send('project.save')).toMatchObject({ ok: false, error: { code: 'not_ready' } });
    // A refusal with no dialog at all answers a plain detail.
    eng.Module.kicadOpenFile.mockImplementation(() => Promise.resolve(false));
    expect(await send('project.import', { name: 'a', files: [{ path: 'trs80.brd', bytes: b('allegro') }], open: 'trs80.brd' })).toEqual({ id: 3, ok: false, error: { code: 'import_failed', message: 'the engine could not import the file' } });
    // When the engine logged why, its first line follows.
    eng.Module.kicadOpenFile.mockImplementation(() => { eng.win.console.error('[wxLog][ERROR] Unable to read the board.'); return Promise.resolve(false); });
    expect(await send('project.import', { name: 'a', files: [{ path: 'trs80.brd', bytes: b('allegro') }], open: 'trs80.brd' })).toEqual({ id: 4, ok: false, error: { code: 'import_failed', message: 'the engine could not import the file: Unable to read the board.' } });
  });

  it('any other dialog fails the import, named, and is closed without accepting it: Save Changes? gets Cancel, never Save or Discard', async () => {
    const eng = fakeEngine();
    let busy = false;
    (eng.Module as { kicadOpenFileBusy: () => boolean }).kicadOpenFileBusy = () => busy;
    eng.Module.kicadOpenFile.mockImplementation(() => {
      busy = true;
      return new Promise<boolean>((resolve) => {
        const done = (): void => { eng.hideModal(ask); busy = false; resolve(false); };
        const ask: FakeModal = eng.showModal({ id: 'ask', title: 'Save Changes?', x: 406, y: 334, w: 468, h: 132, texts: ['The current PCB has been modified.  Save changes?'], buttons: [
          { label: '&Save', on: () => { throw new Error('saved') } }, { label: 'Discard Changes', on: () => { throw new Error('discarded') } }, { label: '&Cancel', on: done },
        ] });
      });
    });
    const { send } = importer(undefined, eng);
    const answer = await send('project.import', { name: 'a', files: [brd], open: brd.path });
    expect(answer).toEqual({ id: 1, ok: false, error: { code: 'import_failed', message: 'dialog "Save Changes?": The current PCB has been modified. Save changes?' } });
    expect(eng.clicks).toEqual(['Save Changes?:Cancel']);
    expect(eng.modals).toEqual([]);
  });

  it('a layer mapping whose OK stays refused fails the import and is closed by its close box', async () => {
    const eng = fakeEngine();
    let busy = false;
    (eng.Module as { kicadOpenFileBusy: () => boolean }).kicadOpenFileBusy = () => busy;
    eng.Module.kicadOpenFile.mockImplementation(() => {
      busy = true;
      return new Promise<boolean>((resolve) => {
        const map: FakeModal = eng.showModal({ id: 'map', title: 'Edit Mapping of Imported Layers', x: 332, y: 222, w: 616, h: 356, buttons: [{ label: 'Auto-Match Layers' }, { label: '&OK' }],
          onClose: () => { eng.hideModal(map); busy = false; resolve(false); } });
      });
    });
    const { send } = importer(undefined, eng);
    expect(await send('project.import', { name: 'a', files: [brd], open: brd.path })).toMatchObject({ ok: false, error: { code: 'import_failed', message: 'the layer mapping was refused (Edit Mapping of Imported Layers)' } });
    expect(eng.clicks).toEqual(['Edit Mapping of Imported Layers:Auto-Match Layers', 'Edit Mapping of Imported Layers:OK', 'Edit Mapping of Imported Layers:×']);
    expect(eng.modals).toEqual([]);
  });

  it('an import past timing.importMs is import_failed, with the progress reporter canceled and every dialog closed first', async () => {
    const eng = fakeEngine();
    let busy = false;
    (eng.Module as { kicadOpenFileBusy: () => boolean }).kicadOpenFileBusy = () => busy;
    eng.Module.kicadOpenFile.mockImplementation(() => {
      busy = true;
      return new Promise<boolean>((resolve) => {
        // The load never ends by itself; its Cancel raises KiCad's "canceled" message box.
        const progress: FakeModal = eng.showModal({ id: 'load', title: 'Load PCB', x: 474, y: 334, w: 332, h: 131, gauge: true, buttons: [{ label: '&Cancel', on: () => {
          eng.hideModal(progress);
          const box: FakeModal = eng.showModal({ id: 'err', title: 'Error', x: 406, y: 334, w: 468, h: 132, texts: ['File import canceled by user.'], buttons: [{ label: '&OK', on: () => { eng.hideModal(box); busy = false; resolve(false); } }] });
        } }] });
      });
    });
    const saved = timing.importMs;
    timing.importMs = 150;
    try {
      const { send } = importer(undefined, eng);
      const t0 = Date.now();
      const answer = await send('project.import', { name: 'a', files: [brd], open: brd.path });
      expect(Date.now() - t0).toBeGreaterThanOrEqual(150);
      expect(answer).toEqual({ id: 1, ok: false, error: { code: 'import_failed', message: 'the import took longer than 0.15 s' } });
      expect(eng.clicks).toEqual(['Load PCB:Cancel', 'Error:OK']);
      expect(eng.modals).toEqual([]);
      expect(eng.Module.kicadSaveBoard).not.toHaveBeenCalled();
    } finally {
      timing.importMs = saved;
    }
  });

  it('while an import runs every request but shutdown answers busy at once; the import still answers after', async () => {
    const eng = fakeEngine();
    let finish: (v: boolean) => void = () => undefined;
    let busy = false;
    (eng.Module as { kicadOpenFileBusy: () => boolean }).kicadOpenFileBusy = () => busy;
    eng.Module.kicadOpenFile.mockImplementation(() => {
      busy = true;
      const progress = eng.showModal({ id: 'load', title: 'Load PCB', x: 474, y: 334, w: 332, h: 131, gauge: true, buttons: [{ label: '&Cancel' }] });
      return new Promise<boolean>((resolve) => { finish = (v) => { eng.hideModal(progress); busy = false; resolve(v); }; });
    });
    const { post, answer, got, eng: e } = importer(undefined, eng);
    const imp = post('project.import', { name: 'a', files: [brd], open: brd.path });
    await settle(30);
    const during = [
      post('key.press', { key: 'a', code: 'KeyA' }), post('view.fit'), post('project.save'), post('layers.get'),
      post('layers.visible', { id: 0, visible: false }), post('chrome.show', { on: true }), post('readonly', { on: true }),
      post('project.open', { name: 'b', files: [{ path: 'b.kicad_pcb', bytes: b('(kicad_pcb)') }] }),
      post('project.import', { name: 'c', files: [brd], open: brd.path }), post('project.forget'),
    ];
    await settle(30);
    for (const n of during) expect(got.find((m) => m.id === n)).toMatchObject({ ok: false, error: { code: 'busy' } });
    expect(got.find((m) => m.id === imp)).toBeUndefined();
    expect(e.win.dispatchEvent).toBeDefined();
    expect(e.Module.kicadSetChrome).not.toHaveBeenCalledWith(true);
    expect(e.Module.kicadLayersGetState).not.toHaveBeenCalled();
    finish(true);
    expect(await answer(imp)).toMatchObject({ ok: true, result: { opened: 'boards/aht20.kicad_pcb' } });
    // And requests are served again.
    expect(await answer(post('view.fit'))).toMatchObject({ ok: true });
  });

  it('a shutdown during an import ends it: the shutdown answers, the import never does, and the console is the engine\'s again', async () => {
    const eng = fakeEngine();
    const before = { ...eng.engineConsole };
    eng.Module.kicadOpenFile.mockImplementation(() => new Promise<boolean>(() => undefined));
    const { post, answer, got } = importer(undefined, eng);
    const imp = post('project.import', { name: 'a', files: [brd], open: brd.path });
    await settle(30);
    expect(await answer(post('shutdown'))).toEqual({ id: 2, ok: true, result: {} });
    await settle(60);
    expect(got.find((m) => m.id === imp)).toBeUndefined();
    expect({ ...eng.engineConsole }).toEqual(before);
  });

  it('answers busy, changing nothing, while a load is parked or a dialog or a popup menu is up', async () => {
    const eng = fakeEngine();
    const { send } = importer(undefined, eng);
    eng.dialogs.push({ typeName: 'wxDialog', visible: true });
    expect(await send('project.import', { name: 'a', files: [brd], open: brd.path })).toMatchObject({ ok: false, error: { code: 'busy' } });
    eng.dialogs.length = 0;
    eng.ui.popup = true;
    expect(await send('project.import', { name: 'a', files: [brd], open: brd.path })).toMatchObject({ ok: false, error: { code: 'busy' } });
    eng.ui.popup = false;
    (eng.Module as { kicadOpenFileBusy: () => boolean }).kicadOpenFileBusy = () => true;
    expect(await send('project.import', { name: 'a', files: [brd], open: brd.path })).toMatchObject({ ok: false, error: { code: 'busy' } });
    expect(eng.opened).toEqual([]);
    expect([...eng.files.keys()]).toEqual([]);
  });
});

describe('the import\'s report lines', () => {
  it('keeps each line once, folds its whitespace, cuts it at 200 characters and keeps at most 40', () => {
    const long = 'x'.repeat(300);
    expect(reportLines(['a  b\nc', 'a b c', '', '   ', long])).toEqual(['a b c', 'x'.repeat(200)]);
    expect(reportLines(Array.from({ length: 45 }, (_, i) => `line ${i}`))).toHaveLength(40);
  });

  it('the console tap keeps what a report lists, never the engine\'s DEBUG chatter, and passes every call on', () => {
    const seen: string[] = [];
    const c = { log: (...a: unknown[]) => seen.push(`log ${a.join(' ')}`), info: (...a: unknown[]) => seen.push(`info ${a.join(' ')}`), warn: (...a: unknown[]) => seen.push(`warn ${a.join(' ')}`), error: (...a: unknown[]) => seen.push(`error ${a.join(' ')}`), debug: (...a: unknown[]) => seen.push(`debug ${a.join(' ')}`) };
    const own = { ...c };
    const tap = tapEngineLog({ console: c as unknown as Console });
    c.warn('[wxLog][WARNING] fonts differ');
    c.debug('[wxLog][DEBUG] EndModal: 5100');
    c.info('[wxLog][INFO] imported.\nreview it');
    c.error('[wxLog][ERROR] a pad was dropped');
    c.log('[editor]', '[wxLog][WARNING] not first');
    c.log('plain');
    expect(tap.lines()).toEqual(['fonts differ', 'imported.\nreview it', 'a pad was dropped']);
    expect(seen).toHaveLength(6);
    tap.stop();
    expect({ ...c }).toEqual(own);
  });
});

describe('the picker: lib.index, lib.item, lib.prefetch, place and ev.pick', () => {
  const OPEN = { name: 'x', files: [{ path: 'blink.kicad_sch', bytes: b('(kicad_sch)') }] };
  const OPEN_PCB = { name: 'x', files: [{ path: 'blink.kicad_pcb', bytes: b('(kicad_pcb)') }] };
  const R = `(kicad_symbol_lib (version 20251024) (generator "kicad_symbol_editor")
  (symbol "R" (in_bom yes) (on_board yes)
    (property "Reference" "R" (at 2.032 0 90) (effects (font (size 1.27 1.27))))
    (property "Value" "R" (at 0 0 90) (effects (font (size 1.27 1.27))))
    (symbol "R_1_1" (pin passive line (at 0 3.81 270) (length 1.27) (name "~") (number "1")))))`;
  const QFP = '(footprint "LQFP-48_7x7mm_P0.5mm" (version 20241229) (layer "F.Cu") (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu")))';
  const started: Array<{ close: () => void }> = [];
  afterEach(() => { for (const r of started.splice(0)) r.close(); });

  /** The libraries as src/libs.ts chooses them: the source items come from, and the mirror (null on the example library). */
  function fakeLibs(withMirror = true) {
    const bodies: Record<string, Record<string, string>> = { 'sym.Device': { R }, 'fp.Package_QFP': { 'LQFP-48_7x7mm_P0.5mm': QFP } };
    const source = {
      listLibs: vi.fn(async (kind?: string) => [{ id: 'sym.Device', name: 'Device', kind: 'symbol' }, { id: 'fp.Package_QFP', name: 'Package_QFP', kind: 'footprint' }].filter((l) => kind == null || l.kind === kind)),
      getItemBody: vi.fn(async (id: string, _kind: string, name: string) => bodies[id]?.[name] ?? null),
      getSearchIndex: vi.fn(async (kind: string) => `{"index":"${kind}"}`),
      prefetch: vi.fn(async (_id: string) => undefined),
    };
    return { source, mirror: withMirror ? source : null };
  }

  /**
   * A connected responder over a booted engine with the place export: the
   * editor selects the placed item `takeMs` after the call (never, at -1), and
   * every key it is sent is kept in `keys`.
   */
  function picker(opts: { search?: string; libs?: ReturnType<typeof fakeLibs> | null; ready?: boolean } = {}) {
    const { page, parent } = fakePage(opts.search);
    const r = startResponder({ parentOrigin: PARENT, page });
    started.push(r);
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    const sel: string[] = [];
    const undo = { depth: 0 };
    const place = { takeMs: 5, n: 0, answer: '{"ok":true}', blobs: [] as string[] };
    const mod = eng.Module as Record<string, unknown>;
    mod.kicadPlaceImportedItem = vi.fn((sx: string) => {
      place.blobs.push(sx);
      const uuid = `u${++place.n}`;
      if (place.takeMs >= 0) setTimeout(() => { sel.splice(0, sel.length, uuid); }, place.takeMs);
      return place.answer;
    });
    mod.kicadCollabGetSelection = () => JSON.stringify(sel);
    mod.kicadCollabTestUndoDepth = () => undo.depth;
    const keys: string[] = [];
    const inner = eng.win.dispatchEvent.bind(eng.win);
    eng.win.dispatchEvent = vi.fn((e: Event) => {
      const k = e as KeyboardEvent;
      if (e.type === 'keydown') {
        keys.push(k.key);
        // KiCad's placement tool: Escape drops the hanging item.
        if (k.key === 'Escape') sel.length = 0;
      }
      return inner(e);
    }) as typeof eng.win.dispatchEvent;
    const libs = opts.libs === undefined ? fakeLibs() : opts.libs;
    if (opts.ready !== false) r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 }, libs);
    let id = 0;
    const request = async (op: string, args?: unknown, ms = 40) => {
      const n = ++id;
      port.postMessage(args === undefined ? { id: n, op } : { id: n, op, args });
      for (let i = 0; i < 100 && !got.some((m) => m.id === n); i++) await settle(ms / 4);
      return got.find((m) => m.id === n);
    };
    const picks = () => got.filter((m) => m.type === 'ev.pick');
    return { r, page, eng, got, sel, undo, place, keys, libs, request, picks };
  }

  it('answers not_ready before ev.ready, and bad_args for args outside each op\'s closed shape', async () => {
    const early = picker({ ready: false });
    for (const [op, args] of [['lib.index', { kind: 'symbol' }], ['lib.item', { kind: 'symbol', lib: 'Device', name: 'R' }], ['lib.prefetch', { kind: 'symbol', libs: [] }]] as const) {
      expect(await early.request(op, args)).toMatchObject({ ok: false, error: { code: 'not_ready', message: op } });
    }
    expect(await early.request('place', { kind: 'symbol', lib: 'Device', name: 'R' })).toMatchObject({ ok: false, error: { code: 'not_ready' } });
    const { request } = picker();
    const bad: Array<[string, unknown]> = [
      ['lib.index', undefined], ['lib.index', { kind: 'model3d' }], ['lib.index', { kind: 'symbol', extra: 1 }],
      ['lib.item', { kind: 'symbol', lib: 'Device' }], ['lib.item', { kind: 'symbol', lib: '', name: 'R' }], ['lib.item', { kind: 'symbol', lib: 'Device', name: 'R', at: 1 }],
      ['lib.item', { kind: 'symbol', lib: 'Device', name: 'x'.repeat(256) }], ['lib.item', { kind: 'symbol', lib: 'Dev\nice', name: 'R' }],
      ['lib.prefetch', { kind: 'symbol', libs: 'Device' }], ['lib.prefetch', { kind: 'symbol', libs: Array.from({ length: 17 }, (_, i) => `L${i}`) }], ['lib.prefetch', { kind: 'symbol', libs: [3] }],
      ['place', { kind: 'symbol', lib: 'Device', name: 7 }], ['place', { kind: 'symbol', lib: 'Device', name: 'R', unit: 2 }],
      ['lib.item', { kind: 'symbol', lib: 'Device', name: 'R', value: '10k' }],
      ['place', { kind: 'symbol', lib: 'Device', name: 'R', value: 'x'.repeat(201) }], ['place', { kind: 'symbol', lib: 'Device', name: 'R', footprint: '' }],
      ['place', { kind: 'symbol', lib: 'Device', name: 'R', value: 10 }],
      // A footprint takes no footprint field: bad_args before the frame's kind is read (this is a sch frame).
      ['place', { kind: 'footprint', lib: 'Package_QFP', name: 'LQFP-48_7x7mm_P0.5mm', footprint: 'Package_QFP:LQFP-48_7x7mm_P0.5mm' }],
      // Nor the part's identity, and an empty or over-long one is refused like a value.
      ['place', { kind: 'footprint', lib: 'Package_QFP', name: 'LQFP-48_7x7mm_P0.5mm', mpn: 'STM32F103C8T6' }],
      ['place', { kind: 'footprint', lib: 'Package_QFP', name: 'LQFP-48_7x7mm_P0.5mm', manufacturer: 'STMicroelectronics' }],
      ['place', { kind: 'symbol', lib: 'Device', name: 'R', mpn: '' }], ['place', { kind: 'symbol', lib: 'Device', name: 'R', manufacturer: 'x'.repeat(201) }],
    ];
    for (const [op, args] of bad) expect(await request(op, args)).toMatchObject({ ok: false, error: { code: 'bad_args', message: op } });
  });

  it('lib.index passes the source\'s index text through, and answers null without one', async () => {
    const { request, libs } = picker();
    expect(await request('lib.index', { kind: 'footprint' })).toEqual({ id: 1, ok: true, result: { text: '{"index":"footprint"}' } });
    expect(libs!.source.getSearchIndex).toHaveBeenCalledWith('footprint');
    expect(await picker({ libs: fakeLibs(false) }).request('lib.index', { kind: 'symbol' })).toEqual({ id: 1, ok: true, result: { text: null } });
    expect(await picker({ libs: null }).request('lib.index', { kind: 'symbol' })).toEqual({ id: 1, ok: true, result: { text: null } });
  });

  it('lib.item reads the body by the library\'s nickname, and answers null for an unknown library or item', async () => {
    const { request, libs } = picker();
    expect(await request('lib.item', { kind: 'symbol', lib: 'Device', name: 'R' })).toEqual({ id: 1, ok: true, result: { body: R } });
    expect(libs!.source.getItemBody).toHaveBeenCalledWith('sym.Device', 'symbol', 'R');
    expect(await request('lib.item', { kind: 'symbol', lib: 'Device', name: 'Nope' })).toMatchObject({ ok: true, result: { body: null } });
    expect(await request('lib.item', { kind: 'symbol', lib: 'Package_QFP', name: 'LQFP-48_7x7mm_P0.5mm' })).toMatchObject({ ok: true, result: { body: null } });
    expect(await request('lib.item', { kind: 'footprint', lib: 'Package_QFP', name: 'LQFP-48_7x7mm_P0.5mm' })).toMatchObject({ ok: true, result: { body: QFP } });
    // The source's list is read once per kind.
    expect(libs!.source.listLibs).toHaveBeenCalledTimes(2);
  });

  it('lib.prefetch answers at once and warms each named library once through the mirror, passing over unknown names; without a mirror it warms nothing', async () => {
    const { request, libs } = picker();
    expect(await request('lib.prefetch', { kind: 'symbol', libs: ['Device', 'Device', 'Nope'] })).toEqual({ id: 1, ok: true, result: {} });
    await settle(10);
    expect(libs!.source.prefetch.mock.calls).toEqual([['sym.Device']]);
    const none = fakeLibs(false);
    expect(await picker({ libs: none }).request('lib.prefetch', { kind: 'footprint', libs: ['Package_QFP'] })).toEqual({ id: 1, ok: true, result: {} });
    await settle(10);
    expect(none.source.prefetch).not.toHaveBeenCalled();
  });

  it('place builds the blob from the body, calls the engine and answers once the editor holds the item', async () => {
    const { request, place, eng } = picker();
    expect(await request('project.open', OPEN, 100)).toMatchObject({ ok: true });
    expect(await request('place', { kind: 'symbol', lib: 'Device', name: 'R' })).toEqual({ id: 2, ok: true, result: {} });
    expect(place.blobs).toHaveLength(1);
    expect(place.blobs[0]).toMatch(/^\(lib_symbols \(symbol "Device:R"/);
    expect(place.blobs[0]).toContain('(lib_id "Device:R")');
    expect(place.blobs[0]).toContain('(property "Reference" "R?"');
    expect(eng.win.dispatchEvent).not.toHaveBeenCalled();
  });

  it('place refuses: another frame\'s kind or no export (unsupported), no document (not_ready), a dialog, a popup or a load (busy), an unknown item (not_found)', async () => {
    const { request, eng, place } = picker();
    expect(await request('place', { kind: 'footprint', lib: 'Package_QFP', name: 'LQFP-48_7x7mm_P0.5mm' })).toMatchObject({ ok: false, error: { code: 'unsupported' } });
    expect(await request('place', { kind: 'symbol', lib: 'Device', name: 'R' })).toMatchObject({ ok: false, error: { code: 'not_ready', message: 'place' } });
    expect(await request('project.open', OPEN, 100)).toMatchObject({ ok: true });
    eng.dialogs.push({ typeName: 'wxDialog', visible: true });
    expect(await request('place', { kind: 'symbol', lib: 'Device', name: 'R' })).toMatchObject({ ok: false, error: { code: 'busy' } });
    eng.dialogs.length = 0;
    eng.ui.popup = true;
    expect(await request('place', { kind: 'symbol', lib: 'Device', name: 'R' })).toMatchObject({ ok: false, error: { code: 'busy' } });
    eng.ui.popup = false;
    (eng.Module as Record<string, unknown>).kicadOpenFileBusy = () => true;
    expect(await request('place', { kind: 'symbol', lib: 'Device', name: 'R' })).toMatchObject({ ok: false, error: { code: 'busy' } });
    (eng.Module as Record<string, unknown>).kicadOpenFileBusy = () => false;
    expect(await request('place', { kind: 'symbol', lib: 'Device', name: 'Nope' })).toMatchObject({ ok: false, error: { code: 'not_found', message: 'Device:Nope' } });
    expect(await request('place', { kind: 'symbol', lib: 'Nope', name: 'R' })).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(place.blobs).toEqual([]);
    delete (eng.Module as Record<string, unknown>).kicadPlaceImportedItem;
    expect(await request('place', { kind: 'symbol', lib: 'Device', name: 'R' })).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'kicadPlaceImportedItem' } });
    const board = picker({ search: '?frame=pcb&theme=day' });
    expect(await board.request('place', { kind: 'symbol', lib: 'Device', name: 'R' })).toMatchObject({ ok: false, error: { code: 'unsupported' } });
  });

  it('place maps the engine\'s refusals: a load in flight is busy, a blob it logs as refused or a throw is island_error, an item never taken is busy', async () => {
    const { request, place, eng } = picker();
    expect(await request('project.open', OPEN, 100)).toMatchObject({ ok: true });
    place.answer = '{"ok":false,"error":"open in flight"}';
    expect(await request('place', { kind: 'symbol', lib: 'Device', name: 'R' })).toMatchObject({ ok: false, error: { code: 'busy', message: 'open in flight' } });
    place.answer = '{"ok":true}';
    place.takeMs = -1;
    const mod = eng.Module as Record<string, unknown>;
    const plain = mod.kicadPlaceImportedItem as (s: string) => string;
    mod.kicadPlaceImportedItem = (s: string) => { setTimeout(() => eng.win.console.log('[import-item] eeschema: blob parse failed'), 3); return plain(s); };
    expect(await request('place', { kind: 'symbol', lib: 'Device', name: 'R' })).toMatchObject({ ok: false, error: { code: 'island_error', message: '[import-item] eeschema: blob parse failed' } });
    // The console is the engine's own again once the place answered.
    expect(eng.win.console).toBe(eng.engineConsole);
    mod.kicadPlaceImportedItem = plain;
    expect(await request('place', { kind: 'symbol', lib: 'Device', name: 'R' }, 200)).toMatchObject({ ok: false, error: { code: 'busy', message: 'the editor did not take the item' } });
    mod.kicadPlaceImportedItem = () => { throw new Error('boom'); };
    expect(await request('place', { kind: 'symbol', lib: 'Device', name: 'R' })).toMatchObject({ ok: false, error: { code: 'island_error' } });
  });

  it('a schematic placement the reader cancels gets the second Escape that leaves KiCad\'s tool; a committed one gets none', async () => {
    const { request, sel, undo, keys } = picker();
    expect(await request('project.open', OPEN, 100)).toMatchObject({ ok: true });
    expect(await request('place', { kind: 'symbol', lib: 'Device', name: 'R' })).toMatchObject({ ok: true });
    sel.length = 0;   // the reader's Escape dropped the item
    await settle(40);
    expect(keys).toEqual(['Escape']);
    expect(await request('place', { kind: 'symbol', lib: 'Device', name: 'R' })).toMatchObject({ ok: true });
    undo.depth = 1;   // the reader's click committed it
    sel.length = 0;
    await settle(40);
    expect(keys).toEqual(['Escape']);
  });

  it('a place while the previous item still hangs drops it first (Escape, then the schematic\'s second Escape); a board\'s takes one', async () => {
    const { request, keys, place } = picker();
    expect(await request('project.open', OPEN, 100)).toMatchObject({ ok: true });
    expect(await request('place', { kind: 'symbol', lib: 'Device', name: 'R' })).toMatchObject({ ok: true });
    expect(await request('place', { kind: 'symbol', lib: 'Device', name: 'R' })).toMatchObject({ ok: true });
    expect(keys).toEqual(['Escape', 'Escape']);
    expect(place.blobs).toHaveLength(2);
    const board = picker({ search: '?frame=pcb&theme=day' });
    expect(await board.request('project.open', OPEN_PCB, 100)).toMatchObject({ ok: true });
    expect(await board.request('place', { kind: 'footprint', lib: 'Package_QFP', name: 'LQFP-48_7x7mm_P0.5mm' })).toMatchObject({ ok: true });
    expect(board.place.blobs[0]).toMatch(/^\(footprint "Package_QFP:LQFP-48_7x7mm_P0\.5mm"/);
    expect(await board.request('place', { kind: 'footprint', lib: 'Package_QFP', name: 'LQFP-48_7x7mm_P0.5mm' })).toMatchObject({ ok: true });
    expect(board.keys).toEqual(['Escape']);
  });

  it('key.press of a place key is ev.pick, with exactly its keys, and presses nothing; any other key, or one with a modifier, is pressed', async () => {
    const { request, picks, keys } = picker();
    expect(await request('key.press', { key: 'a', code: 'KeyA' })).toEqual({ id: 1, ok: true, result: {} });
    expect(await request('key.press', { key: 'p', code: 'KeyP' })).toMatchObject({ ok: true });
    expect(picks()).toEqual([{ type: 'ev.pick', kind: 'symbol' }, { type: 'ev.pick', kind: 'symbol', power: true }]);
    expect(Object.keys(picks()[0]).sort()).toEqual(['kind', 'type']);
    expect(Object.keys(picks()[1]).sort()).toEqual(['kind', 'power', 'type']);
    expect(keys).toEqual([]);
    expect(await request('key.press', { key: 'A', code: 'KeyA', shift: true })).toMatchObject({ ok: true });
    expect(await request('key.press', { key: 'w', code: 'KeyW' })).toMatchObject({ ok: true });
    expect(keys).toEqual(['A', 'w']);
    expect(picks()).toHaveLength(2);
    const board = picker({ search: '?frame=pcb&theme=day' });
    expect(await board.request('key.press', { key: 'a', code: 'KeyA' })).toMatchObject({ ok: true });
    expect(await board.request('key.press', { key: 'p', code: 'KeyP' })).toMatchObject({ ok: true });
    expect(board.picks()).toEqual([{ type: 'ev.pick', kind: 'footprint' }]);
    expect(board.keys).toEqual(['p']);
  });

  it('a place key is KiCad\'s again while another window of KiCad\'s is up (its footprint chooser frame)', async () => {
    const board = picker({ search: '?frame=pcb&theme=day' });
    board.eng.dialogs.push({ typeName: 'wxFrame', name: 'FootprintChooserFrame', visible: true } as { typeName: string; visible: boolean });
    expect(await board.request('key.press', { key: 'a', code: 'KeyA' })).toMatchObject({ ok: true });
    expect(board.picks()).toEqual([]);
    expect(board.keys).toEqual(['a']);
  });

  it('place writes value and footprint on the placed symbol\'s Value and Footprint fields, never on the sheet\'s library entry; a footprint\'s value is its Value text', async () => {
    const { request, place } = picker();
    expect(await request('project.open', OPEN, 100)).toMatchObject({ ok: true });
    expect(await request('place', { kind: 'symbol', lib: 'Device', name: 'R', value: 'RC0603FR-0710KL', footprint: 'Resistor_SMD:R_0603_1608Metric' })).toEqual({ id: 2, ok: true, result: {} });
    const [cache, instance] = place.blobs[0].split('\n(symbol (lib_id');
    expect(cache).toContain('(property "Value" "R"');
    expect(cache).not.toContain('RC0603FR-0710KL');
    expect(cache).not.toContain('Resistor_SMD:R_0603_1608Metric');
    expect(instance).toContain('(property "Value" "RC0603FR-0710KL" (at 0 0 90)');
    expect(instance).toMatch(/\(property "Footprint" "Resistor_SMD:R_0603_1608Metric" \(at 0 0 0\) \(hide yes\)/);
    const board = picker({ search: '?frame=pcb&theme=day' });
    expect(await board.request('project.open', OPEN_PCB, 100)).toMatchObject({ ok: true });
    expect(await board.request('place', { kind: 'footprint', lib: 'Package_QFP', name: 'LQFP-48_7x7mm_P0.5mm', value: 'STM32F103C8T6' })).toMatchObject({ ok: true });
    expect(board.place.blobs[0]).toMatch(/^\(footprint "Package_QFP:LQFP-48_7x7mm_P0\.5mm"/);
    expect(board.place.blobs[0]).toContain('(property "Value" "STM32F103C8T6"');
  });

  it('place writes mpn and manufacturer on the placed symbol as hidden MPN and Manufacturer fields, never on the sheet\'s library entry', async () => {
    const { request, place } = picker();
    expect(await request('project.open', OPEN, 100)).toMatchObject({ ok: true });
    expect(await request('place', { kind: 'symbol', lib: 'Device', name: 'R', value: 'RC0603FR-0710KL', footprint: 'Resistor_SMD:R_0603_1608Metric', mpn: 'RC0603FR-0710KL', manufacturer: 'Yageo' })).toEqual({ id: 2, ok: true, result: {} });
    const [cache, instance] = place.blobs[0].split('\n(symbol (lib_id');
    expect(cache).not.toContain('"MPN"');
    expect(cache).not.toContain('"Manufacturer"');
    expect(instance).toMatch(/\(property "MPN" "RC0603FR-0710KL" \(at 0 0 0\) \(hide yes\)/);
    expect(instance).toMatch(/\(property "Manufacturer" "Yageo" \(at 0 0 0\) \(hide yes\)/);
  });

  it('ev.ready lists the pseudo-cap picker only with a mirror and the engine\'s place exports; without one the place keys stay KiCad\'s and no ev.pick is sent', async () => {
    const withMirror = picker();
    await settle();
    const caps = withMirror.got.find((m) => m.type === 'ev.ready')?.caps as string[];
    expect(caps).toContain('picker');
    // place's value and footprint arrive with the picker: the pseudo-cap fields, sorted in.
    expect(caps).toContain('fields');
    // place's mpn and manufacturer arrive with them too: the pseudo-cap identity.
    expect(caps).toContain('identity');
    expect(caps).toEqual([...caps].sort());
    const bare = picker({ libs: fakeLibs(false) });
    await settle();
    expect(bare.got.find((m) => m.type === 'ev.ready')?.caps).not.toContain('picker');
    expect(bare.got.find((m) => m.type === 'ev.ready')?.caps).not.toContain('fields');
    expect(bare.got.find((m) => m.type === 'ev.ready')?.caps).not.toContain('identity');
    expect(await bare.request('key.press', { key: 'a', code: 'KeyA' })).toMatchObject({ ok: true });
    expect(bare.keys).toEqual(['a']);
    const e = { type: 'keydown', key: 'a', code: 'KeyA', preventDefault: vi.fn(), stopImmediatePropagation: vi.fn() };
    (bare.page as unknown as { dispatch: (t: string, e: unknown) => void }).dispatch('keydown', e);
    expect(e.preventDefault).not.toHaveBeenCalled();
    await settle();
    expect(bare.picks()).toEqual([]);
    // An engine without the place export has no picker either, mirror or not.
    const { page, parent } = fakePage();
    const r = startResponder({ parentOrigin: PARENT, page });
    started.push(r);
    const { got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    r.engineReady(fakeEngine().win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 }, fakeLibs());
    await settle();
    expect(got.find((m) => m.type === 'ev.ready')?.caps).not.toContain('picker');
  });

  it('answers the library reads off the request queue: a lib.item waiting on its bundle holds up no key.press or place sent after it', async () => {
    const { request, got, libs } = picker();
    expect(await request('project.open', OPEN, 100)).toMatchObject({ ok: true });
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    libs!.source.getItemBody.mockImplementationOnce(async () => { await held; return R; });
    const slow = request('lib.item', { kind: 'symbol', lib: 'Device', name: 'R' }, 400);
    await settle(5);
    expect(await request('key.press', { key: 'w', code: 'KeyW' })).toMatchObject({ ok: true });
    expect(await request('place', { kind: 'symbol', lib: 'Device', name: 'R' })).toMatchObject({ ok: true });
    expect(got.some((m) => m.id === 2)).toBe(false);   // the lib.item still waits on its body
    release();
    expect(await slow).toEqual({ id: 2, ok: true, result: { body: R } });
  });

  it('reads either kind in either frame: only place is bound to the frame\'s kind', async () => {
    const board = picker({ search: '?frame=pcb&theme=day' });
    expect(await board.request('lib.index', { kind: 'symbol' })).toMatchObject({ ok: true, result: { text: '{"index":"symbol"}' } });
    expect(await board.request('lib.item', { kind: 'symbol', lib: 'Device', name: 'R' })).toMatchObject({ ok: true, result: { body: R } });
    expect(await board.request('lib.prefetch', { kind: 'symbol', libs: ['Device'] })).toMatchObject({ ok: true, result: {} });
    expect(await board.request('place', { kind: 'symbol', lib: 'Device', name: 'R' })).toMatchObject({ ok: false, error: { code: 'unsupported' } });
  });

  it('the frame\'s own keydown of a place key is swallowed with its keypress and keyup and sent as ev.pick, once per press', async () => {
    const { page, picks } = picker();
    const key = (type: string, init: Record<string, unknown>) => {
      const e = { type, repeat: false, ...init, preventDefault: vi.fn(), stopImmediatePropagation: vi.fn() };
      (page as unknown as { dispatch: (t: string, e: unknown) => void }).dispatch(type, e);
      return e;
    };
    const down = key('keydown', { key: 'a', code: 'KeyA' });
    const repeat = key('keydown', { key: 'a', code: 'KeyA', repeat: true });
    const press = key('keypress', { key: 'a', code: 'KeyA' });
    const up = key('keyup', { key: 'a', code: 'KeyA' });
    for (const e of [down, repeat, press, up]) {
      expect(e.preventDefault).toHaveBeenCalled();
      expect(e.stopImmediatePropagation).toHaveBeenCalled();
    }
    await settle();
    expect(picks()).toEqual([{ type: 'ev.pick', kind: 'symbol' }]);
    // A modifier, a text field, or a key that is no place key: KiCad's.
    const ctrl = key('keydown', { key: 'a', code: 'KeyA', ctrlKey: true });
    const typed = key('keydown', { key: 'p', code: 'KeyP', target: { tagName: 'INPUT', type: 'text' } });
    const other = key('keydown', { key: 'w', code: 'KeyW' });
    const otherUp = key('keyup', { key: 'w', code: 'KeyW' });
    for (const e of [ctrl, typed, other, otherUp]) expect(e.preventDefault).not.toHaveBeenCalled();
    await settle();
    expect(picks()).toHaveLength(1);
  });

  it('before ev.ready, and while a dialog or a popup menu is up, the frame\'s own place key is KiCad\'s', async () => {
    const early = picker({ ready: false });
    const e1 = { type: 'keydown', key: 'a', code: 'KeyA', preventDefault: vi.fn(), stopImmediatePropagation: vi.fn() };
    (early.page as unknown as { dispatch: (t: string, e: unknown) => void }).dispatch('keydown', e1);
    expect(e1.preventDefault).not.toHaveBeenCalled();
    const { page, eng, picks } = picker();
    eng.ui.popup = true;
    const e2 = { type: 'keydown', key: 'a', code: 'KeyA', preventDefault: vi.fn(), stopImmediatePropagation: vi.fn() };
    (page as unknown as { dispatch: (t: string, e: unknown) => void }).dispatch('keydown', e2);
    expect(e2.preventDefault).not.toHaveBeenCalled();
    await settle();
    expect(picks()).toEqual([]);
  });
});

describe('selection both ways: ev.selected and select', () => {
  const OPEN = { name: 'x', files: [{ path: 'blink.kicad_pcb', bytes: b('(kicad_pcb)') }] };
  const U1 = '0b9b3c55-6d0e-4c6c-9e86-2f3f1d6f7a01';
  const U2 = '1c8a2d44-5e1f-4b7b-8f75-3e2e0c5e6b02';
  const started: Array<{ close: () => void }> = [];
  afterEach(() => { for (const r of started.splice(0)) r.close(); });

  /**
   * A connected responder over a booted board engine with PCBJam's presence
   * exports: its selection hook emits `{uuids, fpPaths}` through
   * window.kicadCollab.onSelection (`emitNow`), and its select calls run on the
   * editor's loop 1 ms after they answer. `without` drops exports at boot.
   */
  function selecting(opts: { without?: string[]; ready?: boolean; search?: string } = {}) {
    const { page, parent } = fakePage(opts.search ?? '?frame=pcb&theme=day');
    const r = startResponder({ parentOrigin: PARENT, page });
    started.push(r);
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    const sel: string[] = [];
    const known = new Set([U1, U2]);
    const mod = eng.Module as Record<string, unknown>;
    const win = eng.win as unknown as { kicadCollab?: { onSelection?: (json: string) => void } };
    const payload = () => JSON.stringify({ uuids: sel, fpPaths: sel.map((u) => `/${u}`) });
    mod.kicadCollabPresenceStart = vi.fn(() => undefined);
    mod.kicadCollabGetSelection = () => JSON.stringify(sel);
    mod.kicadCollabGetSelectionFull = () => payload();
    mod.kicadCollabTestClearSelection = vi.fn(() => { setTimeout(() => { sel.length = 0; win.kicadCollab?.onSelection?.(payload()); }, 1); return true; });
    mod.kicadCollabTestSelectByUuid = vi.fn((u: string) => { if (!known.has(u)) return false; setTimeout(() => { sel.push(u); win.kicadCollab?.onSelection?.(payload()); }, 1); return true; });
    for (const name of opts.without ?? []) delete mod[name];
    const keys: Array<{ key: string; ctrl: boolean; shift: boolean }> = [];
    const inner = eng.win.dispatchEvent.bind(eng.win);
    eng.win.dispatchEvent = vi.fn((e: Event) => {
      const k = e as KeyboardEvent;
      if (e.type === 'keydown') keys.push({ key: k.key, ctrl: k.ctrlKey, shift: k.shiftKey });
      return inner(e);
    }) as typeof eng.win.dispatchEvent;
    if (opts.ready !== false) r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    let id = 0;
    const request = async (op: string, args?: unknown) => {
      const n = ++id;
      port.postMessage(args === undefined ? { id: n, op } : { id: n, op, args });
      for (let i = 0; i < 100 && !got.some((m) => m.id === n); i++) await settle(5);
      return got.find((m) => m.id === n);
    };
    const emitNow = () => win.kicadCollab?.onSelection?.(payload());
    const selected = () => got.filter((m) => m.type === 'ev.selected');
    return { r, eng, mod, got, sel, keys, request, emitNow, selected };
  }

  it('arms the engine\'s selection hook at ev.ready in a pcb frame (at the first document in a sch frame) and lists the selection cap, which an engine without the exports does not get', async () => {
    const s = selecting();
    await settle();
    expect(s.mod.kicadCollabPresenceStart).toHaveBeenCalledTimes(1);
    expect(await s.request('project.open', OPEN)).toMatchObject({ ok: true });
    expect(s.mod.kicadCollabPresenceStart).toHaveBeenCalledTimes(1);
    const sch = selecting({ search: '?frame=sch&theme=day' });
    await settle();
    expect(sch.mod.kicadCollabPresenceStart).not.toHaveBeenCalled();
    expect((sch.got.find((m) => m.type === 'ev.ready')?.caps as string[])).toContain('selection');
    expect(await sch.request('project.open', { name: 'x', files: [{ path: 'blink.kicad_sch', bytes: b('(kicad_sch)') }] })).toMatchObject({ ok: true });
    expect(sch.mod.kicadCollabPresenceStart).toHaveBeenCalledTimes(1);
    expect((s.got.find((m) => m.type === 'ev.ready')?.caps as string[])).toContain('selection');
    const older = selecting({ without: ['kicadCollabPresenceStart'] });
    await settle();
    expect((older.got.find((m) => m.type === 'ev.ready')?.caps as string[])).not.toContain('selection');
    const noSelect = selecting({ without: ['kicadCollabTestSelectByUuid'] });
    await settle();
    expect((noSelect.got.find((m) => m.type === 'ev.ready')?.caps as string[])).not.toContain('selection');
  });

  it('sends ev.selected with exactly its keys, only while a document is open, once per settled change', async () => {
    const s = selecting();
    s.sel.push(U1); s.emitNow();
    await settle(40);
    expect(s.selected()).toEqual([]);   // no document yet
    s.sel.length = 0;
    expect(await s.request('project.open', OPEN)).toMatchObject({ ok: true });
    s.sel.push(U1); s.emitNow();
    s.sel.push(U2); s.emitNow();
    await settle(40);
    expect(s.selected()).toEqual([{ type: 'ev.selected', uuids: [U1, U2], fpPaths: [`/${U1}`, `/${U2}`] }]);
    s.sel.length = 0; s.emitNow();
    await settle(40);
    expect(s.selected().at(-1)).toEqual({ type: 'ev.selected', uuids: [], fpPaths: [] });
    expect(s.selected()).toHaveLength(2);
    expect(await s.request('project.forget')).toMatchObject({ ok: true });
    s.sel.push(U2); s.emitNow();
    await settle(40);
    expect(s.selected()).toHaveLength(2);   // forgotten: nothing more
  });

  it('select: the engine selects the items it holds, an unknown one selects nothing, and zoom presses Zoom to Selected Objects', async () => {
    const s = selecting();
    expect(await s.request('project.open', OPEN)).toMatchObject({ ok: true });
    const unknown = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    expect(await s.request('select', { uuids: [U2, unknown, U1], zoom: true })).toEqual({ id: 2, ok: true, result: {} });
    expect(s.sel).toEqual([U2, U1]);
    expect(s.keys).toContainEqual({ key: 'Home', ctrl: true, shift: true });
    await settle(40);
    expect(s.selected().at(-1)).toEqual({ type: 'ev.selected', uuids: [U2, U1], fpPaths: [`/${U2}`, `/${U1}`] });
    expect(await s.request('select', { uuids: [unknown] })).toMatchObject({ ok: true });
    expect(s.sel).toEqual([]);
  });

  it('select: bad_args, not_ready, unsupported and busy, in that order, nothing selected', async () => {
    const early = selecting({ ready: false });
    expect(await early.request('select', { uuids: [U1] })).toMatchObject({ ok: false, error: { code: 'not_ready' } });
    const s = selecting();
    expect(await s.request('select', { uuids: ['R1'] })).toMatchObject({ ok: false, error: { code: 'bad_args' } });
    expect(await s.request('select', { uuids: [U1], extra: true })).toMatchObject({ ok: false, error: { code: 'bad_args' } });
    expect(await s.request('select', { uuids: [U1] })).toMatchObject({ ok: false, error: { code: 'not_ready' } });   // no document
    expect(await s.request('project.open', OPEN)).toMatchObject({ ok: true });
    s.eng.dialogs.push({ typeName: 'wxDialog', visible: true });
    expect(await s.request('select', { uuids: [U1] })).toMatchObject({ ok: false, error: { code: 'busy' } });
    s.eng.dialogs.length = 0;
    const older = selecting({ without: ['kicadCollabTestClearSelection'] });
    expect(await older.request('select', { uuids: [U1] })).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'kicadCollabTestClearSelection' } });
    expect(s.mod.kicadCollabTestSelectByUuid).not.toHaveBeenCalled();
  });
});

describe('project.write', () => {
  const started: Array<{ close: () => void }> = [];
  afterEach(() => { for (const r of started.splice(0)) r.close(); });
  const MiB = 1024 * 1024;

  /** A connected responder over a booted engine of `frame` (`ready: false` leaves it booting). */
  function writing(opts: { frame?: 'sch' | 'pcb'; ready?: boolean } = {}) {
    const { page, parent } = fakePage(`?frame=${opts.frame ?? 'sch'}&theme=day`);
    const r = startResponder({ parentOrigin: PARENT, page });
    started.push(r);
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    if (opts.ready !== false) r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    let id = 0;
    const request = async (op: string, args?: unknown) => {
      const n = ++id;
      port.postMessage(args === undefined ? { id: n, op } : { id: n, op, args });
      for (let i = 0; i < 200 && !got.some((m) => m.id === n); i++) await settle(5);
      return got.find((m) => m.id === n);
    };
    const text = (p: string) => { const f = eng.files.get(`${ROOT}/${p}`); return f == null ? null : new TextDecoder().decode(f); };
    return { r, eng, got, request, text };
  }

  it('lists the write cap in ev.ready, sorted with the rest', async () => {
    const s = writing();
    await settle();
    const caps = s.got.find((m) => m.type === 'ev.ready')?.caps as string[];
    expect(caps).toContain('write');
    expect(caps).toEqual([...caps].sort());
  });

  it('writes each file\'s text at the project root, creating its folders and replacing what is there, and answers the paths in order once the bytes are in', async () => {
    const s = writing();
    expect(await s.request('project.open', { name: 'x', files: [{ path: 'blink.kicad_pro', bytes: b('{"old":1}') }, { path: 'blink.kicad_sch', bytes: b('(kicad_sch)') }] })).toMatchObject({ ok: true });
    s.got.length = 0;
    const answer = await s.request('project.write', { files: [
      { path: 'blink.kicad_pro', text: '{"new":1}' },
      { path: 'lib/parts.pretty/R_0805.kicad_mod', text: '(footprint "R_0805")' },
      { path: 'blink.kicad_pcb', text: '(kicad_pcb (title "Résistance"))' },
      { path: 'fp-lib-table', text: '(fp_lib_table)' },
    ] });
    expect(answer).toEqual({ id: 2, ok: true, result: { written: ['blink.kicad_pro', 'lib/parts.pretty/R_0805.kicad_mod', 'blink.kicad_pcb', 'fp-lib-table'] } });
    expect(s.text('blink.kicad_pro')).toBe('{"new":1}');
    expect(s.text('lib/parts.pretty/R_0805.kicad_mod')).toBe('(footprint "R_0805")');
    expect(s.eng.dirs.has(`${ROOT}/lib/parts.pretty`)).toBe(true);
    // UTF-8 on disk: é is two bytes.
    expect(s.eng.files.get(`${ROOT}/blink.kicad_pcb`)).toEqual(b('(kicad_pcb (title "Résistance"))'));
    expect(s.text('blink.kicad_sch')).toBe('(kicad_sch)');   // untouched
    // The engine is never told: no save, no event, nothing opened again.
    expect(s.got).toEqual([answer]);
    expect(s.eng.opened).toEqual([`${ROOT}/blink.kicad_sch`]);
  });

  it('lists a repeated path once, the last text written', async () => {
    const s = writing({ frame: 'pcb' });
    expect(await s.request('project.write', { files: [{ path: 'a.kicad_pro', text: '1' }, { path: 'b.kicad_sch', text: 'b' }, { path: 'a.kicad_pro', text: '2' }] }))
      .toMatchObject({ ok: true, result: { written: ['a.kicad_pro', 'b.kicad_sch'] } });
    expect(s.text('a.kicad_pro')).toBe('2');
  });

  it('needs only the engine past boot, no document: not_ready before ev.ready, after the args and the frame\'s own documents', async () => {
    const early = writing({ ready: false });
    expect(await early.request('project.write', { files: [] })).toMatchObject({ ok: false, error: { code: 'bad_args' } });
    expect(await early.request('project.write', { files: [{ path: 'a.kicad_sch', text: '' }] })).toMatchObject({ ok: false, error: { code: 'open_document' } });
    expect(await early.request('project.write', { files: [{ path: 'a.kicad_pro', text: '{}' }] })).toMatchObject({ ok: false, error: { code: 'not_ready' } });
    expect(early.eng.files.size).toBe(0);
    const s = writing();
    expect(await s.request('project.write', { files: [{ path: 'a.kicad_pro', text: '{}' }] })).toMatchObject({ ok: true, result: { written: ['a.kicad_pro'] } });
    expect(s.text('a.kicad_pro')).toBe('{}');
  });

  it('a sch frame refuses every .kicad_sch (it holds the whole sheet hierarchy) and takes the board and the project file', async () => {
    const s = writing({ frame: 'sch' });
    for (const p of ['blink.kicad_sch', 'sub/power.kicad_sch', 'OLD.KICAD_SCH']) {
      expect(await s.request('project.write', { files: [{ path: 'blink.kicad_pro', text: '{}' }, { path: p, text: '(kicad_sch)' }] }))
        .toMatchObject({ ok: false, error: { code: 'open_document', message: p } });
    }
    expect(s.eng.files.size).toBe(0);   // nothing of a refused request is written
    expect(await s.request('project.write', { files: [{ path: 'blink.kicad_pcb', text: '(kicad_pcb)' }, { path: 'blink.kicad_pro', text: '{}' }] }))
      .toMatchObject({ ok: true, result: { written: ['blink.kicad_pcb', 'blink.kicad_pro'] } });
  });

  it('a pcb frame refuses the .kicad_pcb and takes the sheets and the project file', async () => {
    const s = writing({ frame: 'pcb' });
    for (const p of ['blink.kicad_pcb', 'boards/other.kicad_pcb', 'BLINK.Kicad_Pcb']) {
      expect(await s.request('project.write', { files: [{ path: 'blink.kicad_sch', text: '(kicad_sch)' }, { path: p, text: '(kicad_pcb)' }] }))
        .toMatchObject({ ok: false, error: { code: 'open_document', message: p } });
    }
    expect(s.eng.files.size).toBe(0);
    expect(await s.request('project.write', { files: [{ path: 'blink.kicad_sch', text: '(kicad_sch)' }, { path: 'sub/power.kicad_sch', text: '(kicad_sch power)' }, { path: 'blink.kicad_pro', text: '{}' }] }))
      .toMatchObject({ ok: true, result: { written: ['blink.kicad_sch', 'sub/power.kicad_sch', 'blink.kicad_pro'] } });
    expect(s.text('sub/power.kicad_sch')).toBe('(kicad_sch power)');
  });

  it('takes a file of its own document kind under imports/ (a file the reader brings for place.file), in a sch and a pcb frame; only the first segment exempts', async () => {
    const sch = writing({ frame: 'sch' });
    expect(await sch.request('project.write', { files: [{ path: 'imports/sub.kicad_sch', text: '(kicad_sch sub)' }] }))
      .toMatchObject({ ok: true, result: { written: ['imports/sub.kicad_sch'] } });
    expect(sch.text('imports/sub.kicad_sch')).toBe('(kicad_sch sub)');
    for (const p of ['sub/imports/x.kicad_sch', 'imports.kicad_sch', 'Imports/x.kicad_sch']) {
      expect(await sch.request('project.write', { files: [{ path: p, text: '(kicad_sch)' }] }))
        .toMatchObject({ ok: false, error: { code: 'open_document', message: p } });
    }
    const pcb = writing({ frame: 'pcb' });
    expect(await pcb.request('project.write', { files: [{ path: 'imports/business-card.kicad_pcb', text: '(kicad_pcb card)' }, { path: 'imports/sub.kicad_sch', text: '(kicad_sch)' }] }))
      .toMatchObject({ ok: true, result: { written: ['imports/business-card.kicad_pcb', 'imports/sub.kicad_sch'] } });
    expect(pcb.text('imports/business-card.kicad_pcb')).toBe('(kicad_pcb card)');
    expect(await pcb.request('project.write', { files: [{ path: 'imports/a.kicad_pcb', text: '' }, { path: 'blink.kicad_pcb', text: '' }] }))
      .toMatchObject({ ok: false, error: { code: 'open_document', message: 'blink.kicad_pcb' } });
    expect(pcb.text('imports/a.kicad_pcb')).toBeNull();   // nothing of a refused request is written
  });

  it('takes a design block\'s own schematic and layout inside its block folder, in a sch and a pcb frame (the page saved a block and the frame of its kind refused the write); only that folder shape exempts', async () => {
    const block = 'glasgow_blocks.kicad_blocks/iobuf.kicad_block';
    const sch = writing({ frame: 'sch' });
    expect(await sch.request('project.write', { files: [
      { path: `${block}/iobuf.kicad_sch`, text: '(kicad_sch iobuf)' },
      { path: `${block}/iobuf.json`, text: '{}' },
      { path: 'design-block-lib-table', text: '(design_block_lib_table)' },
    ] })).toMatchObject({ ok: true, result: { written: [`${block}/iobuf.kicad_sch`, `${block}/iobuf.json`, 'design-block-lib-table'] } });
    expect(sch.text(`${block}/iobuf.kicad_sch`)).toBe('(kicad_sch iobuf)');
    // A design dropped inside a folder keeps its blocks under that folder.
    expect(await sch.request('project.write', { files: [{ path: `hw/${block}/iobuf.kicad_sch`, text: '(kicad_sch)' }] }))
      .toMatchObject({ ok: true, result: { written: [`hw/${block}/iobuf.kicad_sch`] } });
    for (const p of [
      'glasgow_blocks.kicad_blocks/iobuf.kicad_sch',            // no block folder
      'iobuf.kicad_block/iobuf.kicad_sch',                      // no folder of blocks around it
      `${block}/sub/iobuf.kicad_sch`,                           // deeper than a block's own files
      'glasgow_blocks.KICAD_BLOCKS/iobuf.kicad_block/a.kicad_sch', // not the spelling KiCad writes
      'kicad_blocks/kicad_block/a.kicad_sch',                   // folders that only carry the words
    ]) {
      expect(await sch.request('project.write', { files: [{ path: p, text: '(kicad_sch)' }] }))
        .toMatchObject({ ok: false, error: { code: 'open_document', message: p } });
    }
    const pcb = writing({ frame: 'pcb' });
    expect(await pcb.request('project.write', { files: [{ path: `${block}/iobuf.kicad_pcb`, text: '(kicad_pcb iobuf)' }, { path: `${block}/iobuf.kicad_sch`, text: '(kicad_sch)' }] }))
      .toMatchObject({ ok: true, result: { written: [`${block}/iobuf.kicad_pcb`, `${block}/iobuf.kicad_sch`] } });
    expect(pcb.text(`${block}/iobuf.kicad_pcb`)).toBe('(kicad_pcb iobuf)');
    // The frame's own board beside a block's layout is still refused, and nothing of that request is written.
    expect(await pcb.request('project.write', { files: [{ path: `${block}/other.kicad_pcb`, text: '' }, { path: 'blink.kicad_pcb', text: '' }] }))
      .toMatchObject({ ok: false, error: { code: 'open_document', message: 'blink.kicad_pcb' } });
    expect(pcb.text(`${block}/other.kicad_pcb`)).toBeNull();
  });

  it('bad_args for an empty list, a path that is not a plain relative path inside the project, a text that is not a string, or an unknown key; nothing of the request is written', async () => {
    const s = writing({ frame: 'pcb' });
    const good = { path: 'ok.kicad_pro', text: '{}' };
    const refused = [
      undefined,
      {},
      { files: [] },
      { files: 'ok.kicad_pro' },
      { files: [good], extra: 1 },
      { files: [good, { path: 'b.kicad_sch', text: 'x', bytes: b('x') }] },
      { files: [good, { path: 'b.kicad_sch' }] },
      { files: [good, { path: 'b.kicad_sch', text: b('x') }] },
      { files: [good, { path: 'b.kicad_sch', text: 5 }] },
      { files: [good, { path: 5, text: 'x' }] },
      ...['/abs.kicad_sch', '../up.kicad_sch', 'a/../b.kicad_sch', 'a//b.kicad_sch', 'a/', './a.kicad_sch', 'a/./b.kicad_sch', 'a\\b.kicad_sch', '', '.', 'a\u0000b', `${'x'.repeat(250)}.kicad_sch`].map((path) => ({ files: [good, { path, text: 'x' }] })),
      { files: Array.from({ length: 4097 }, (_, i) => ({ path: `f${i}.kicad_mod`, text: '' })) },
    ];
    for (const args of refused) {
      expect(await s.request('project.write', args)).toMatchObject({ ok: false, error: { code: 'bad_args' } });
    }
    expect(s.eng.files.size).toBe(0);
  });

  it('bad_args for a request over 32 MiB of UTF-8 in total (counted in bytes, not characters); 32 MiB is written', async () => {
    const s = writing({ frame: 'pcb' });
    const half = 'x'.repeat(16 * MiB);
    expect(await s.request('project.write', { files: [{ path: 'a.kicad_sch', text: half }, { path: 'b.kicad_sch', text: `${half}x` }] }))
      .toMatchObject({ ok: false, error: { code: 'bad_args' } });
    // 16 MiB + 1 characters, each two bytes in UTF-8.
    expect(await s.request('project.write', { files: [{ path: 'a.kicad_sch', text: 'é'.repeat(16 * MiB + 1) }] }))
      .toMatchObject({ ok: false, error: { code: 'bad_args' } });
    expect(s.eng.files.size).toBe(0);
    expect(await s.request('project.write', { files: [{ path: 'a.kicad_sch', text: half }, { path: 'b.kicad_sch', text: half }] }))
      .toMatchObject({ ok: true, result: { written: ['a.kicad_sch', 'b.kicad_sch'] } });
    expect(s.eng.files.get(`${ROOT}/b.kicad_sch`)?.byteLength).toBe(16 * MiB);
  });

  it('bad_args, nothing written, when a path names a folder or runs through a file, on disk or earlier in the request', async () => {
    const s = writing({ frame: 'pcb' });
    expect(await s.request('project.write', { files: [{ path: 'lib/parts.pretty/R.kicad_mod', text: 'r' }, { path: 'notes', text: 'n' }] })).toMatchObject({ ok: true });
    const before = new Map(s.eng.files);
    for (const files of [
      [{ path: 'ok.kicad_pro', text: '{}' }, { path: 'lib', text: 'x' }],                  // a folder on disk
      [{ path: 'ok.kicad_pro', text: '{}' }, { path: 'notes/a.kicad_sch', text: 'x' }],    // through a file on disk
      [{ path: 'ok.kicad_pro', text: '{}' }, { path: 'c', text: 'x' }, { path: 'c/d.kicad_sch', text: 'x' }],   // through a file of the request
      [{ path: 'ok.kicad_pro', text: '{}' }, { path: 'e/f.kicad_sch', text: 'x' }, { path: 'e', text: 'x' }],   // a folder of the request
    ]) {
      expect(await s.request('project.write', { files })).toMatchObject({ ok: false, error: { code: 'bad_args' } });
    }
    expect(s.eng.files).toEqual(before);
  });

  it('waits its turn behind the request before it', async () => {
    const s = writing({ frame: 'pcb' });
    expect(await s.request('project.open', { name: 'x', files: [{ path: 'blink.kicad_pcb', bytes: b('(kicad_pcb)') }] })).toMatchObject({ ok: true });
    s.got.length = 0;
    // The save answers before the write that was sent behind it.
    const save = s.request('project.save');
    const write = s.request('project.write', { files: [{ path: 'blink.kicad_sch', text: '(kicad_sch)' }] });
    expect(await write).toMatchObject({ ok: true, result: { written: ['blink.kicad_sch'] } });
    expect(await save).toMatchObject({ ok: true });
    const answers = s.got.filter((m) => typeof m.id === 'number').map((m) => m.id);
    expect(answers).toEqual([2, 3]);
  });
});

describe('project.libs (island v0.2.3-cc12)', () => {
  const started: Array<{ close: () => void }> = [];
  afterEach(() => { for (const r of started.splice(0)) r.close(); });
  const SYM_TABLE = '(sym_lib_table (version 7) (lib (name "blink_parts")(type "KiCad")(uri "${KIPRJMOD}/blink_parts.kicad_sym")(options "")(descr "")))';
  const FP_TABLE = '(fp_lib_table (version 7) (lib (name "blink_parts")(type "KiCad")(uri "${KIPRJMOD}/blink_parts.pretty")(options "")(descr "")) (lib (name "Device")(type "KiCad")(uri "${KIPRJMOD}/Device.pretty")(options "")(descr "")))';
  const SYMS = '(kicad_symbol_lib (version 20241209) (generator "kicad_symbol_editor") (symbol "ST25DV04K" (in_bom yes) (on_board yes) (property "Reference" "U" (at 0 0 0)) (symbol "ST25DV04K_1_1" (pin passive line (at 0 0 0) (length 1) (name "A") (number "1")))))';
  const FP = '(footprint "UFDFPN8" (version 20241229) (layer "F.Cu") (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu")))';
  const LIBRARY = [
    { path: 'blink_parts.kicad_sym', text: SYMS },
    { path: 'blink_parts.pretty/UFDFPN8.kicad_mod', text: FP },
    { path: 'Device.pretty/X.kicad_mod', text: FP },
    { path: 'sym-lib-table', text: SYM_TABLE },
    { path: 'fp-lib-table', text: FP_TABLE },
  ];

  /** A connected responder with project libraries over a booted engine whose run time library exports are recorded. */
  function libsFrame(opts: { frame?: 'sch' | 'pcb'; ready?: boolean; exports?: boolean; busyMs?: number } = {}) {
    const { page, parent } = fakePage(`?frame=${opts.frame ?? 'sch'}&theme=day`);
    const eng = fakeEngine();
    const projectLibs = createProjectLibs({ root: PROJECT_FOLDER, fs: () => eng.win.FS });
    const r = startResponder({ parentOrigin: PARENT, page, projectLibs });
    started.push(r);
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const calls: string[] = [];
    const queue = { until: 0 };
    const mod = eng.Module as Record<string, unknown>;
    if (opts.exports !== false) {
      mod.kicadLibsAddEntry = vi.fn(async (k: string, n: string, u: string) => { calls.push(`add ${k} ${n} ${u}`); queue.until = Date.now() + (opts.busyMs ?? 5); });
      mod.kicadLibsReload = vi.fn(async (k: string, n: string) => { calls.push(`reload ${k} ${n}`); queue.until = Date.now() + (opts.busyMs ?? 5); });
      mod.kicadCollabBusy = () => Date.now() < queue.until;
    }
    const source = {
      listLibs: vi.fn(async (kind?: string) => [{ id: 'sym.Device', name: 'Device', kind: 'symbol' }, { id: 'fp.Package_QFP', name: 'Package_QFP', kind: 'footprint' }].filter((l) => kind == null || l.kind === kind)),
      getItemBody: vi.fn(async (id: string, _k: string, name: string) => (id === 'sym.Device' && name === 'R' ? '(kicad_symbol_lib (symbol "R"))' : null)),
    };
    const libs = { source: { listLibs: async (kind?: string) => [...projectLibs.libInfos(kind), ...(await source.listLibs(kind))], getItemBody: (id: string, k: string, n: string) => (projectLibs.owns(id) ? projectLibs.getItemBody(id, k, n) : source.getItemBody(id, k, n)) }, mirror: null };
    if (opts.ready !== false) r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 }, libs);
    let id = 0;
    const request = async (op: string, args?: unknown) => {
      const n = ++id;
      port.postMessage(args === undefined ? { id: n, op } : { id: n, op, args });
      for (let i = 0; i < 200 && !got.some((m) => m.id === n); i++) await settle(5);
      return got.find((m) => m.id === n);
    };
    return { r, eng, got, request, calls, queue, projectLibs };
  }

  it('lists projectLibs in ev.ready with the engine\'s run time library exports and project libraries, sorted; not without either', async () => {
    const s = libsFrame();
    await settle();
    const caps = s.got.find((m) => m.type === 'ev.ready')?.caps as string[];
    expect(caps).toContain('projectLibs');
    expect(caps).toEqual([...caps].sort());
    const bare = libsFrame({ exports: false });
    await settle();
    expect(bare.got.find((m) => m.type === 'ev.ready')?.caps).not.toContain('projectLibs');
    const { page, parent } = fakePage();
    const r = startResponder({ parentOrigin: PARENT, page });
    started.push(r);
    const { got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    Object.assign(eng.Module as Record<string, unknown>, { kicadLibsAddEntry: () => undefined, kicadLibsReload: () => undefined, kicadCollabBusy: () => false });
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    await settle();
    expect(got.find((m) => m.type === 'ev.ready')?.caps).not.toContain('projectLibs');
  });

  it('registers each library the folder\'s own tables name, adds its row once and reloads it at every call, and answers once the engine\'s queue is empty', async () => {
    const s = libsFrame({ busyMs: 30 });
    expect(await s.request('project.write', { files: LIBRARY })).toMatchObject({ ok: true });
    const t0 = Date.now();
    const answer = await s.request('project.libs', { libs: ['blink_parts'] });
    expect(answer).toMatchObject({ ok: true, result: { symbol: ['blink_parts'], footprint: ['blink_parts'] } });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(25);   // the queue's 30 ms
    expect(s.calls).toEqual([
      'add symbol blink_parts /mnt/pcbjam/prj.sym.blink_parts', 'reload symbol blink_parts',
      'add footprint blink_parts /mnt/pcbjam/prj.fp.blink_parts', 'reload footprint blink_parts',
    ]);
    // The placeholder files at the uris, as boot writes one per library.
    expect(s.eng.files.has('/mnt/pcbjam/prj.sym.blink_parts')).toBe(true);
    expect(s.eng.files.has('/mnt/pcbjam/prj.fp.blink_parts')).toBe(true);
    // lib.item reads the project's items, ahead of the source.
    const item = await s.request('lib.item', { kind: 'symbol', lib: 'blink_parts', name: 'ST25DV04K' });
    expect(String((item?.result as { body: string }).body)).toContain('(symbol "ST25DV04K"');
    expect(await s.request('lib.item', { kind: 'footprint', lib: 'blink_parts', name: 'UFDFPN8' })).toMatchObject({ ok: true, result: { body: FP } });
    expect(await s.request('lib.item', { kind: 'symbol', lib: 'Device', name: 'R' })).toMatchObject({ ok: true, result: { body: '(kicad_symbol_lib (symbol "R"))' } });
    // A second call reloads only: the rows are there.
    s.calls.length = 0;
    expect(await s.request('project.libs', { libs: ['blink_parts', 'blink_parts'] })).toMatchObject({ ok: true, result: { symbol: ['blink_parts'], footprint: ['blink_parts'] } });
    expect(s.calls).toEqual(['reload symbol blink_parts', 'reload footprint blink_parts']);
  });

  it('reads the tables beside the open project file (${KIPRJMOD}), not at the project folder\'s root, when the project sits in a subfolder', async () => {
    const s = libsFrame({ frame: 'pcb' });
    expect(await s.request('project.open', { name: 'x', files: [{ path: 'Hardware/Main-board/kb.kicad_pro', bytes: b('{}') }, { path: 'Hardware/Main-board/kb.kicad_pcb', bytes: b('(kicad_pcb)') }] })).toMatchObject({ ok: true, result: { opened: 'Hardware/Main-board/kb.kicad_pcb' } });
    expect(await s.request('project.write', { files: LIBRARY })).toMatchObject({ ok: true });
    expect(await s.request('project.libs', { libs: ['blink_parts'] })).toMatchObject({ ok: false, error: { code: 'not_found', message: 'blink_parts' } });
    expect(await s.request('project.write', { files: LIBRARY.map((f) => ({ path: `Hardware/Main-board/${f.path}`, text: f.text })) })).toMatchObject({ ok: true });
    expect(await s.request('project.libs', { libs: ['blink_parts'] })).toMatchObject({ ok: true, result: { symbol: ['blink_parts'], footprint: ['blink_parts'] } });
    expect(s.projectLibs.registered('footprint', 'blink_parts')?.path).toBe('Hardware/Main-board/blink_parts.pretty');
    expect(await s.request('lib.item', { kind: 'footprint', lib: 'blink_parts', name: 'UFDFPN8' })).toMatchObject({ ok: true, result: { body: FP } });
  });

  it('a library in one table only is registered as that kind', async () => {
    const s = libsFrame({ frame: 'pcb' });
    expect(await s.request('project.write', { files: LIBRARY.filter((f) => f.path !== 'sym-lib-table') })).toMatchObject({ ok: true });
    expect(await s.request('project.libs', { libs: ['blink_parts'] })).toMatchObject({ ok: true, result: { symbol: [], footprint: ['blink_parts'] } });
    expect(s.calls).toEqual(['add footprint blink_parts /mnt/pcbjam/prj.fp.blink_parts', 'reload footprint blink_parts']);
  });

  it('refuses whole, before any effect, in order: the args, the engine, each nickname (one the island serves, then one no table names), then busy', async () => {
    const early = libsFrame({ ready: false });
    expect(await early.request('project.libs', { libs: [] })).toMatchObject({ ok: false, error: { code: 'bad_args' } });
    expect(await early.request('project.libs', { libs: ['blink_parts'] })).toMatchObject({ ok: false, error: { code: 'not_ready' } });
    const bare = libsFrame({ exports: false });
    expect(await bare.request('project.libs', { libs: ['blink_parts'] })).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'kicadLibsAddEntry' } });
    const s = libsFrame();
    for (const args of [undefined, {}, { libs: 'blink_parts' }, { libs: [] }, { libs: ['a', 3] }, { libs: ['a/b'] }, { libs: ['a:b'] }, { libs: ['a\\b'] }, { libs: [''] }, { libs: ['x'.repeat(256)] }, { libs: Array.from({ length: 17 }, (_, i) => `l${i}`) }, { libs: ['a'], kind: 'symbol' }]) {
      expect(await s.request('project.libs', args)).toMatchObject({ ok: false, error: { code: 'bad_args', message: 'project.libs' } });
    }
    expect(await s.request('project.libs', { libs: ['blink_parts'] })).toMatchObject({ ok: false, error: { code: 'not_found', message: 'blink_parts' } });
    expect(await s.request('project.write', { files: LIBRARY })).toMatchObject({ ok: true });
    // Device has a project row, but the island serves a Device already: the engine would keep its row.
    expect(await s.request('project.libs', { libs: ['blink_parts', 'Device'] })).toMatchObject({ ok: false, error: { code: 'bad_args', message: 'project.libs: Device is a library the island already serves' } });
    expect(await s.request('project.libs', { libs: ['blink_parts', 'other'] })).toMatchObject({ ok: false, error: { code: 'not_found', message: 'other' } });
    // A row whose file is missing names no project library.
    s.eng.files.delete(`${ROOT}/blink_parts.kicad_sym`);
    s.eng.files.delete(`${ROOT}/blink_parts.pretty/UFDFPN8.kicad_mod`);
    s.eng.dirs.delete(`${ROOT}/blink_parts.pretty`);
    expect(await s.request('project.libs', { libs: ['blink_parts'] })).toMatchObject({ ok: false, error: { code: 'not_found', message: 'blink_parts' } });
    expect(await s.request('project.write', { files: LIBRARY })).toMatchObject({ ok: true });
    s.eng.dialogs.push({ typeName: 'wxDialog', visible: true });
    expect(await s.request('project.libs', { libs: ['blink_parts'] })).toMatchObject({ ok: false, error: { code: 'busy', message: 'project.libs' } });
    s.eng.dialogs.length = 0;
    expect(s.calls).toEqual([]);
    expect(s.projectLibs.registered('symbol', 'blink_parts')).toBeNull();
    expect(await s.request('project.libs', { libs: ['blink_parts'] })).toMatchObject({ ok: true });
  });

  it('island_error when the engine\'s queue stays busy past the time limit', async () => {
    const libsMs = timing.libsMs;
    timing.libsMs = 40;
    try {
      const s = libsFrame({ busyMs: 10_000 });
      expect(await s.request('project.write', { files: LIBRARY })).toMatchObject({ ok: true });
      expect(await s.request('project.libs', { libs: ['blink_parts'] })).toMatchObject({ ok: false, error: { code: 'island_error' } });
    } finally {
      timing.libsMs = libsMs;
    }
  });
});

describe('footprint.models (island v0.2.3-cc12)', () => {
  const started: Array<{ close: () => void }> = [];
  afterEach(() => { for (const r of started.splice(0)) r.close(); });
  const UUID = '00000000-0000-0000-0000-00005be41647';
  const OPEN_PCB = { name: 'x', files: [{ path: 'blink.kicad_pcb', bytes: b('(kicad_pcb)') }] };
  const line = (p: string, o = '0 0 0', s = '1 1 1', r = '0 0 0') => `(model "${p}" (offset (xyz ${o})) (scale (xyz ${s})) (rotate (xyz ${r})))`;

  /** A board engine holding one footprint whose model lines kicadFootprintSetModels replaces `applyMs` after the call (never, at -1). */
  function board(opts: { frame?: 'sch' | 'pcb'; exports?: boolean; applyMs?: number; refuse?: boolean } = {}) {
    const { page, parent } = fakePage(`?frame=${opts.frame ?? 'pcb'}&theme=day`);
    const r = startResponder({ parentOrigin: PARENT, page });
    started.push(r);
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    const fp = { models: [line('${KICAD6_3DMODEL_DIR}/Capacitor_SMD.3dshapes/C_0402_1005Metric.step')] };
    const queue = { until: 0 };
    const calls: Array<[string, unknown]> = [];
    const mod = eng.Module as Record<string, unknown>;
    if (opts.exports !== false) {
      mod.kicadCollabTestItemBlob = (id: string) => (id === UUID ? `(footprint "Capacitor_SMD:C_0402_1005Metric" (layer "F.Cu") (uuid "${UUID}") ${fp.models.join(' ')})` : id === 'ffffffff-0000-0000-0000-000000000000' ? '(segment (start 0 0) (end 1 1))' : '');
      mod.kicadCollabBusy = () => Date.now() < queue.until;
      mod.kicadFootprintSetModels = vi.fn((id: string, json: string) => {
        calls.push([id, JSON.parse(json)]);
        if (opts.refuse) return false;
        const ms = opts.applyMs ?? 5;
        if (ms >= 0) {
          queue.until = Date.now() + ms;
          setTimeout(() => { fp.models = (JSON.parse(json) as Array<{ path: string; offset: number[]; rotate: number[]; scale: number[] }>).map((m) => line(m.path, m.offset.join(' '), m.scale.join(' '), m.rotate.join(' '))); }, ms);
        }
        return true;
      });
    }
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    let id = 0;
    const request = async (op: string, args?: unknown) => {
      const n = ++id;
      port.postMessage(args === undefined ? { id: n, op } : { id: n, op, args });
      for (let i = 0; i < 200 && !got.some((m) => m.id === n); i++) await settle(5);
      return got.find((m) => m.id === n);
    };
    return { eng, got, request, fp, calls };
  }

  it('lists models in ev.ready when the engine has kicadFootprintSetModels and the read back, and not on an engine without it', async () => {
    const s = board();
    await settle();
    const caps = s.got.find((m) => m.type === 'ev.ready')?.caps as string[];
    expect(caps).toContain('models');
    expect(caps).toEqual([...caps].sort());
    const old = board({ exports: false });
    await settle();
    expect(old.got.find((m) => m.type === 'ev.ready')?.caps).not.toContain('models');
    expect(await old.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    expect(await old.request('footprint.models', { uuid: UUID, models: [] })).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'kicadFootprintSetModels' } });
  });

  it('replaces the footprint\'s models through the engine and answers once they read back as sent', async () => {
    const s = board({ applyMs: 30 });
    expect(await s.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    const models = [{ path: '${KIPRJMOD}/blink_parts.3dshapes/C30.step', offset: [0, 0, 0.1], rotate: [-90, 0, 0] }, { path: '${KICAD10_3DMODEL_DIR}/Capacitor_SMD.3dshapes/C_0402_1005Metric.step' }];
    const t0 = Date.now();
    expect(await s.request('footprint.models', { uuid: UUID, models })).toEqual({ id: 2, ok: true, result: {} });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(25);
    expect(s.calls).toEqual([[UUID, [
      { path: '${KIPRJMOD}/blink_parts.3dshapes/C30.step', offset: [0, 0, 0.1], rotate: [-90, 0, 0], scale: [1, 1, 1] },
      { path: '${KICAD10_3DMODEL_DIR}/Capacitor_SMD.3dshapes/C_0402_1005Metric.step', offset: [0, 0, 0], rotate: [0, 0, 0], scale: [1, 1, 1] },
    ]]]);
    // An empty list removes every model.
    expect(await s.request('footprint.models', { uuid: UUID, models: [] })).toMatchObject({ ok: true });
    expect(s.fp.models).toEqual([]);
  });

  it('refuses whole, before any effect, in order: the args, the frame, the engine, the board, busy, the footprint', async () => {
    const sch = board({ frame: 'sch' });
    expect(await sch.request('footprint.models', { uuid: UUID })).toMatchObject({ ok: false, error: { code: 'bad_args' } });
    expect(await sch.request('footprint.models', { uuid: UUID, models: [] })).toMatchObject({ ok: false, error: { code: 'unsupported' } });
    const s = board();
    expect(await s.request('footprint.models', { uuid: UUID, models: [{ path: 'a.step', offset: [0, 0] }] })).toMatchObject({ ok: false, error: { code: 'bad_args', message: 'footprint.models' } });
    expect(await s.request('footprint.models', { uuid: UUID, models: [] })).toMatchObject({ ok: false, error: { code: 'not_ready', message: 'footprint.models' } });
    expect(await s.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    s.eng.dialogs.push({ typeName: 'wxDialog', visible: true });
    expect(await s.request('footprint.models', { uuid: UUID, models: [] })).toMatchObject({ ok: false, error: { code: 'busy' } });
    s.eng.dialogs.length = 0;
    expect(await s.request('footprint.models', { uuid: 'aaaaaaaa-0000-0000-0000-000000000000', models: [] })).toMatchObject({ ok: false, error: { code: 'not_found', message: 'aaaaaaaa-0000-0000-0000-000000000000' } });
    // A board item that is no footprint is no footprint.
    expect(await s.request('footprint.models', { uuid: 'ffffffff-0000-0000-0000-000000000000', models: [] })).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(s.calls).toEqual([]);
  });

  it('not_applied when the engine refuses the list, or the lines never read back as sent', async () => {
    const refused = board({ refuse: true });
    expect(await refused.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    expect(await refused.request('footprint.models', { uuid: UUID, models: [] })).toMatchObject({ ok: false, error: { code: 'not_applied' } });
    const modelsMs = timing.modelsMs;
    timing.modelsMs = 50;
    try {
      const lost = board({ applyMs: -1 });
      expect(await lost.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
      expect(await lost.request('footprint.models', { uuid: UUID, models: [] })).toMatchObject({ ok: false, error: { code: 'not_applied' } });
    } finally {
      timing.modelsMs = modelsMs;
    }
  });
});

describe('project.plot (island v0.2.3-cc13)', () => {
  const started: Array<{ close: () => void }> = [];
  afterEach(() => { for (const r of started.splice(0)) r.close(); });
  const OPEN_PCB = { name: 'x', files: [{ path: 'blink.kicad_pcb', bytes: b('(kicad_pcb)') }] };
  const FAB = { preset: 'fab', drill: true, job: true };
  /** What a fab plot of a two-layer board writes, as kicadPlotBoard names the files. */
  const FAB_FILES: Record<string, string> = {
    'blink-F_Cu.gbr': '%TF.FileFunction,Copper,L1,Top*%',
    'blink-B_Cu.gbr': '%TF.FileFunction,Copper,L2,Bot*%',
    'blink-Edge_Cuts.gbr': '%TF.FileFunction,Profile,NP*%',
    'blink-PTH.drl': 'M48\n',
    'blink-NPTH.drl': 'M48\n',
    'blink-job.gbrjob': '{"Header": {}}',
  };

  /**
   * A board engine whose kicadPlotBoard writes `files` into the folder it is
   * handed `applyMs` after the call (never, at -1), then the run's record last,
   * and holds its apply queue busy until then.
   */
  function board(opts: { frame?: 'sch' | 'pcb'; exports?: boolean; applyMs?: number; refuse?: boolean; files?: Record<string, string>; done?: Record<string, unknown> } = {}) {
    const { page, parent } = fakePage(`?frame=${opts.frame ?? 'pcb'}&theme=day`);
    const r = startResponder({ parentOrigin: PARENT, page });
    started.push(r);
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    const queue = { until: 0 };
    const calls: unknown[] = [];
    const mod = eng.Module as Record<string, unknown>;
    if (opts.exports !== false) {
      mod.kicadCollabBusy = () => Date.now() < queue.until;
      mod.kicadPlotBoard = vi.fn((json: string) => {
        const args = JSON.parse(json) as { dir: string };
        calls.push(args);
        if (opts.refuse) return false;
        const ms = opts.applyMs ?? 5;
        if (ms >= 0) {
          queue.until = Date.now() + ms;
          setTimeout(() => {
            eng.win.FS!.mkdirTree(args.dir);
            for (const [name, text] of Object.entries(opts.files ?? FAB_FILES)) eng.win.FS!.writeFile(`${args.dir}/${name}`, text);
            const done = opts.done ?? { gerbers: 0, drill: 0, lines: [{ severity: 'action', text: `Plotted to '${args.dir}/blink-F_Cu.gbr'.` }, { severity: 'warning', text: `A warning about '${args.dir}/blink-B_Cu.gbr'` }] };
            eng.win.FS!.writeFile(`${args.dir}/.cc-plot.json`, JSON.stringify(done));
          }, ms);
        }
        return true;
      });
    }
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    let id = 0;
    const request = async (op: string, args?: unknown) => {
      const n = ++id;
      port.postMessage(args === undefined ? { id: n, op } : { id: n, op, args });
      for (let i = 0; i < 200 && !got.some((m) => m.id === n); i++) await settle(5);
      return got.find((m) => m.id === n);
    };
    const plotFolders = () => [...eng.dirs].filter((d) => d.startsWith('/tmp/cc-plot/'));
    const plotFiles = () => [...eng.files.keys()].filter((p) => p.startsWith('/tmp/cc-plot/'));
    return { eng, got, request, calls, plotFolders, plotFiles };
  }

  it('lists plot in ev.ready when the engine has kicadPlotBoard and the apply queue probe, in either frame\'s kind, and not on an engine without it', async () => {
    for (const frame of ['pcb', 'sch'] as const) {
      const s = board({ frame });
      await settle();
      const caps = s.got.find((m) => m.type === 'ev.ready')?.caps as string[];
      expect(caps).toContain('plot');
      expect(caps).toEqual([...caps].sort());
    }
    const old = board({ exports: false });
    await settle();
    expect(old.got.find((m) => m.type === 'ev.ready')?.caps).not.toContain('plot');
    expect(await old.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    expect(await old.request('project.plot', FAB)).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'kicadPlotBoard' } });
  });

  it('plots into a fresh folder outside the project folder, answers every file sorted with the warning and error lines, and removes the folder', async () => {
    const s = board({ applyMs: 30 });
    expect(await s.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    const t0 = Date.now();
    const answer = await s.request('project.plot', FAB) as { ok: boolean; result: { files: Array<{ path: string; bytes: Uint8Array }>; notes: string[] } };
    expect(Date.now() - t0).toBeGreaterThanOrEqual(25);
    expect(answer.ok).toBe(true);
    expect(Object.keys(answer.result).sort()).toEqual(['files', 'notes']);
    expect(answer.result.files.map((f) => f.path)).toEqual(Object.keys(FAB_FILES).sort());
    for (const f of answer.result.files) {
      expect(f.bytes).toBeInstanceOf(Uint8Array);
      expect(new TextDecoder().decode(f.bytes)).toBe(FAB_FILES[f.path]);
    }
    // Only the warning and error lines, the run's folder never named.
    expect(answer.result.notes).toEqual(["A warning about 'blink-B_Cu.gbr'"]);
    expect(s.calls).toEqual([{ dir: '/tmp/cc-plot/1', preset: 'fab', drill: true, job: true }]);
    expect(s.plotFolders()).toEqual([]);
    expect(s.plotFiles()).toEqual([]);
    // Nothing was written in the project folder.
    expect([...s.eng.files.keys()].filter((p) => p.startsWith(`${ROOT}/`) && !p.endsWith('.kicad_pcb') && !p.endsWith('.kicad_prl') && !p.endsWith('.kicad_pro'))).toEqual([]);
    // Each plot takes the next folder, and the board preset passes through.
    expect(await s.request('project.plot', { preset: 'board', drill: false, job: false })).toMatchObject({ ok: true });
    expect(s.calls[1]).toEqual({ dir: '/tmp/cc-plot/2', preset: 'board', drill: false, job: false });
  });

  it('clears what an earlier run left under the plot folder before it plots', async () => {
    const s = board();
    expect(await s.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    s.eng.win.FS!.mkdirTree('/tmp/cc-plot/7');
    s.eng.win.FS!.writeFile('/tmp/cc-plot/7/late-F_Cu.gbr', 'x');
    s.eng.win.FS!.writeFile('/tmp/cc-plot/stray', 'x');
    const answer = await s.request('project.plot', FAB) as { result: { files: Array<{ path: string }> } };
    expect(answer.result.files.map((f) => f.path)).not.toContain('late-F_Cu.gbr');
    expect(s.plotFolders()).toEqual([]);
    expect(s.plotFiles()).toEqual([]);
  });

  it('refuses whole, before any effect, in order: the args, the frame, the engine, the board, busy', async () => {
    const sch = board({ frame: 'sch' });
    expect(await sch.request('project.plot', { preset: 'fab', drill: true })).toMatchObject({ ok: false, error: { code: 'bad_args', message: 'project.plot' } });
    expect(await sch.request('project.plot', FAB)).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'a board plots in a pcb frame' } });
    const s = board();
    for (const args of [undefined, {}, { ...FAB, extra: 1 }, { ...FAB, preset: 'gerber' }, { ...FAB, job: 'yes' }]) {
      expect(await s.request('project.plot', args)).toMatchObject({ ok: false, error: { code: 'bad_args' } });
    }
    expect(await s.request('project.plot', FAB)).toMatchObject({ ok: false, error: { code: 'not_ready', message: 'project.plot' } });
    expect(await s.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    s.eng.dialogs.push({ typeName: 'wxDialog', visible: true });
    expect(await s.request('project.plot', FAB)).toMatchObject({ ok: false, error: { code: 'busy', message: 'project.plot' } });
    s.eng.dialogs.length = 0;
    expect(s.calls).toEqual([]);
    expect(s.plotFolders()).toEqual([]);
    // Before ev.ready there is no engine at all.
    const { page, parent } = fakePage('?frame=pcb&theme=day');
    const early = startResponder({ parentOrigin: PARENT, page });
    started.push(early);
    const c = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    c.port.postMessage({ id: 1, op: 'project.plot', args: FAB });
    for (let i = 0; i < 50 && !c.got.some((m) => m.id === 1); i++) await settle(5);
    expect(c.got.find((m) => m.id === 1)).toMatchObject({ ok: false, error: { code: 'not_ready' } });
  });

  it('not_applied when the engine refuses the plot, or its record never comes; the folder removed', async () => {
    const refused = board({ refuse: true });
    expect(await refused.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    expect(await refused.request('project.plot', FAB)).toMatchObject({ ok: false, error: { code: 'not_applied', message: 'project.plot' } });
    expect(refused.plotFolders()).toEqual([]);
    const plotMs = timing.plotMs;
    timing.plotMs = 60;
    try {
      const lost = board({ applyMs: -1 });
      expect(await lost.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
      expect(await lost.request('project.plot', FAB)).toMatchObject({ ok: false, error: { code: 'not_applied' } });
      expect(lost.plotFolders()).toEqual([]);
    } finally {
      timing.plotMs = plotMs;
    }
  });

  it('plot_failed when a job ended nonzero, with its first error line; island_error when the plot wrote more than the protocol carries', async () => {
    const failed = board({ done: { gerbers: 4, drill: 0, lines: [{ severity: 'info', text: 'x' }, { severity: 'error', text: "Failed to plot to '/tmp/cc-plot/1/blink-F_Cu.gbr'." }, { severity: 'error', text: 'second' }] } });
    expect(await failed.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    expect(await failed.request('project.plot', FAB)).toMatchObject({ ok: false, error: { code: 'plot_failed', message: "Failed to plot to 'blink-F_Cu.gbr'." } });
    expect(failed.plotFolders()).toEqual([]);
    const drill = board({ done: { gerbers: 0, drill: 4, lines: [] } });
    expect(await drill.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    expect(await drill.request('project.plot', FAB)).toMatchObject({ ok: false, error: { code: 'plot_failed', message: 'the drill job ended with code 4' } });
    // No drill asked for: its null code is no failure.
    const gerbersOnly = board({ done: { gerbers: 0, drill: null, lines: [] } });
    expect(await gerbersOnly.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    expect(await gerbersOnly.request('project.plot', { ...FAB, drill: false })).toMatchObject({ ok: true });
    const many = board({ files: Object.fromEntries(Array.from({ length: 129 }, (_, i) => [`blink-${i}.gbr`, 'x'])) });
    expect(await many.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    expect(await many.request('project.plot', FAB)).toMatchObject({ ok: false, error: { code: 'island_error', message: 'the plot wrote more than the protocol carries' } });
    expect(many.plotFolders()).toEqual([]);
  });

  it('answers every op bridge/ops.json lists (the list island.json carries as ops), and none other', async () => {
    const ops = (await import('./ops.json')).default as string[];
    expect(ops).toContain('project.plot');
    expect(new Set(ops).size).toBe(ops.length);
    const s = board();
    for (const op of ops) expect((await s.request(op, 1) as { error?: { code: string } }).error?.code).not.toBe('unknown_op');
    expect(await s.request('project.teleport', {})).toMatchObject({ ok: false, error: { code: 'unknown_op', message: 'project.teleport' } });
  });
});

describe('the Editing window: symbol.get, symbol.set, sheet.annotate and sheet.check (island v0.2.3-cc15)', () => {
  const started: Array<{ close: () => void }> = [];
  afterEach(() => { for (const r of started.splice(0)) r.close(); });
  const OPEN_SCH = { name: 'x', files: [{ path: 'blink.kicad_sch', bytes: b('(kicad_sch)') }] };
  const R1 = 'ca2704bd-cd2e-427d-8825-1d89e09f5ad7';
  const SUB = '/00000000-0000-0000-0000-00005c7b59b0/';
  const ROOT_UUID = '8f38e89c-17d2-45bd-b2a9-83bd9bb08903';
  const sheetOf = (o: Record<string, unknown> = {}) => ({
    uuid: R1, sheetPath: '/', sheetName: 'blink', ref: 'R1', value: '10k', footprint: 'Resistor_SMD:R_0402_1005Metric', libId: 'Device:R',
    fields: [
      { name: 'Reference', value: 'R1', shown: true, kind: 'reference' },
      { name: 'Value', value: '10k', shown: true, kind: 'value' },
      { name: 'Footprint', value: 'Resistor_SMD:R_0402_1005Metric', shown: false, kind: 'footprint' },
      { name: 'Datasheet', value: '', shown: false, kind: 'datasheet' },
      { name: 'Description', value: '', shown: false, kind: 'description' },
    ],
    inBom: true, onBoard: true, inSim: true, dnp: false, rotation: 0, mirror: 'none', x: 100, y: 50,
    unit: 1, units: 1, bodyStyle: 1, bodyStyles: 1, filters: ['R_*'], ...o,
  });
  const REPORT = {
    $schema: 'https://schemas.kicad.org/erc.v1.json', coordinate_units: 'mm', date: 'd', ignored_checks: [], included_severities: ['error', 'warning'], kicad_version: '10.0.4', source: 'blink.kicad_sch',
    sheets: [{ path: '/', uuid_path: `/${ROOT_UUID}`, violations: [
      { description: 'Pin not connected', severity: 'error', type: 'pin_not_connected', items: [{ description: 'Symbol R1 Pin 2 [Passive, Line]', pos: { x: 0, y: 0 }, uuid: 'c9054f05-06f5-43bd-826d-6eb0fa5bcb73' }] },
    ] }],
  };

  /**
   * A schematic engine with our Editing window exports: a symbol R1 held on
   * "/" (and, with `reused`, on SUB too); kicadSymbolSet queues the change
   * `applyMs` later on its apply queue (the read back then shows it, unless
   * `ignore`); kicadAnnotate and kicadCheckSheet write their record (and the
   * check its report) into the folder they are handed `applyMs` later.
   */
  function editor(opts: { frame?: 'sch' | 'pcb'; exports?: boolean; applyMs?: number; refuse?: boolean; ignore?: boolean; reused?: boolean; annotate?: unknown; check?: unknown; report?: unknown } = {}) {
    const { page, parent } = fakePage(`?frame=${opts.frame ?? 'sch'}&theme=day`);
    const r = startResponder({ parentOrigin: PARENT, page });
    started.push(r);
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    const queue = { until: 0 };
    const state = { sheet: sheetOf() as Record<string, unknown>, depth: 0, gets: [] as string[][], sets: [] as unknown[], runs: [] as Array<{ op: string; args: Record<string, unknown> }> };
    const mod = eng.Module as Record<string, unknown>;
    const later = (fn: () => void): void => {
      const ms = opts.applyMs ?? 5;
      queue.until = Date.now() + ms;
      setTimeout(fn, ms);
    };
    if (opts.exports !== false) {
      mod.kicadCollabBusy = () => Date.now() < queue.until;
      mod.kicadCollabTestUndoDepth = () => state.depth;
      mod.kicadSymbolGet = vi.fn((uuid: string, path: string) => {
        state.gets.push([uuid, path]);
        if (uuid !== R1) return '';
        const on = opts.reused && path === SUB ? SUB : '/';
        return JSON.stringify({ ...state.sheet, sheetPath: on });
      });
      mod.kicadSymbolSet = vi.fn((json: string) => {
        const a = JSON.parse(json) as { set: Record<string, unknown> };
        state.sets.push(a);
        if (opts.refuse) return false;
        later(() => {
          if (!opts.ignore) state.sheet = { ...state.sheet, ...a.set };
          state.depth += 1;
        });
        return true;
      });
      const run = (op: string, done: unknown, report?: unknown) => vi.fn((json: string) => {
        const args = JSON.parse(json) as { dir: string };
        state.runs.push({ op, args });
        if (opts.refuse) return false;
        if (opts.applyMs === -1) return true;
        later(() => {
          eng.win.FS!.mkdirTree(args.dir);
          if (report !== undefined) eng.win.FS!.writeFile(`${args.dir}/erc.json`, JSON.stringify(report));
          eng.win.FS!.writeFile(`${args.dir}/${op === 'annotate' ? '.cc-annotate.json' : '.cc-erc.json'}`, JSON.stringify(done));
          if (op === 'annotate' && (done as { changes: unknown[] }).changes.length > 0) state.depth += 1;
        });
        return true;
      });
      mod.kicadAnnotate = run('annotate', opts.annotate ?? { changes: [{ uuid: R1, sheetPath: '/', from: 'R?', to: 'R1' }], lines: [{ severity: 'action', text: 'Updated R?' }, { severity: 'error', text: 'Duplicate items U30E' }] });
      mod.kicadCheckSheet = run('check', opts.check ?? { code: 0, lines: [{ severity: 'info', text: 'Found 1 violations' }] }, opts.report === undefined ? REPORT : opts.report);
    }
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    let id = 0;
    const send = (op: string, args?: unknown): number => {
      const n = ++id;
      port.postMessage(args === undefined ? { id: n, op } : { id: n, op, args });
      return n;
    };
    const answer = async (n: number) => {
      for (let i = 0; i < 400 && !got.some((m) => m.id === n); i++) await settle(5);
      return got.find((m) => m.id === n);
    };
    const request = (op: string, args?: unknown) => answer(send(op, args));
    const runFiles = () => [...eng.files.keys(), ...eng.dirs].filter((p) => p.startsWith('/tmp/cc-annotate/') || p.startsWith('/tmp/cc-erc/'));
    return { eng, got, state, send, answer, request, runFiles };
  }

  it('lists symbol, annotate and check in ev.ready when the engine has the exports, in either frame\'s kind, and none on an engine without them', async () => {
    for (const frame of ['sch', 'pcb'] as const) {
      const s = editor({ frame });
      await settle();
      const caps = s.got.find((m) => m.type === 'ev.ready')?.caps as string[];
      expect(caps).toEqual(expect.arrayContaining(['symbol', 'annotate', 'check']));
      expect(caps).toEqual([...caps].sort());
    }
    const old = editor({ exports: false });
    await settle();
    const caps = old.got.find((m) => m.type === 'ev.ready')?.caps as string[];
    for (const cap of ['symbol', 'annotate', 'check']) expect(caps).not.toContain(cap);
    expect(await old.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    expect(await old.request('symbol.get', { uuid: R1 })).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'kicadSymbolGet' } });
    expect(await old.request('sheet.annotate', { scope: 'all', order: 'x', reset: false, keep: [] })).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'kicadAnnotate' } });
    expect(await old.request('sheet.check', {})).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'kicadCheckSheet' } });
    const ops = (await import('./ops.json')).default as string[];
    expect(ops).toEqual(expect.arrayContaining(['symbol.get', 'symbol.set', 'sheet.annotate', 'sheet.check']));
  });

  it('every op refuses whole, before any effect, in order: the args, the frame, the engine, the schematic, busy', async () => {
    const pcb = editor({ frame: 'pcb' });
    expect(await pcb.request('symbol.get', { uuid: 'R1' })).toMatchObject({ ok: false, error: { code: 'bad_args', message: 'symbol.get' } });
    for (const [op, args] of [['symbol.get', { uuid: R1 }], ['symbol.set', { uuid: R1, sheetPath: '/', set: { value: 'x' } }], ['sheet.annotate', { scope: 'all', order: 'x', reset: false, keep: [] }], ['sheet.check', {}]] as const) {
      expect(await pcb.request(op, args)).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'a schematic edits in a sch frame' } });
    }
    const s = editor();
    for (const [op, args] of [['symbol.get', {}], ['symbol.set', { uuid: R1, set: { value: 'x' } }], ['symbol.set', { uuid: R1, sheetPath: '/', set: {} }], ['sheet.annotate', { scope: 'all' }], ['sheet.check', { run: 1 }]] as const) {
      expect(await s.request(op, args)).toMatchObject({ ok: false, error: { code: 'bad_args', message: op } });
    }
    expect(await s.request('symbol.get', { uuid: R1 })).toMatchObject({ ok: false, error: { code: 'not_ready', message: 'symbol.get' } });
    expect(await s.request('sheet.check', {})).toMatchObject({ ok: false, error: { code: 'not_ready', message: 'sheet.check' } });
    expect(await s.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    s.eng.dialogs.push({ typeName: 'wxDialog', visible: true });
    for (const [op, args] of [['symbol.get', { uuid: R1 }], ['symbol.set', { uuid: R1, sheetPath: '/', set: { value: 'x' } }], ['sheet.annotate', { scope: 'all', order: 'x', reset: false, keep: [] }], ['sheet.check', {}]] as const) {
      expect(await s.request(op, args)).toMatchObject({ ok: false, error: { code: 'busy', message: op } });
    }
    s.eng.dialogs.length = 0;
    expect(s.state.sets).toEqual([]);
    expect(s.state.runs).toEqual([]);
    expect(s.runFiles()).toEqual([]);
  });

  it('symbol.get answers the engine\'s sheet, on the asked path or the engine\'s fallback; not_found for a symbol no sheet holds', async () => {
    const s = editor({ reused: true });
    expect(await s.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    const got = await s.request('symbol.get', { uuid: R1 }) as { ok: boolean; result: Record<string, unknown> };
    expect(got).toEqual({ id: expect.any(Number), ok: true, result: sheetOf() });
    expect((await s.request('symbol.get', { uuid: R1, sheetPath: SUB }) as { result: { sheetPath: string } }).result.sheetPath).toBe(SUB);
    expect(s.state.gets).toEqual([[R1, ''], [R1, SUB]]);
    expect(await s.request('symbol.get', { uuid: '00000000-0000-0000-0000-000000000001' })).toMatchObject({ ok: false, error: { code: 'not_found', message: '00000000-0000-0000-0000-000000000001' } });
    (s.eng.Module as Record<string, unknown>).kicadSymbolGet = () => '{"uuid": 1}';
    expect(await s.request('symbol.get', { uuid: R1 })).toMatchObject({ ok: false, error: { code: 'island_error' } });
  });

  it('symbol.set queues one change, waits for the apply queue and answers the read back; an ev.edited follows', async () => {
    const s = editor({ applyMs: 30 });
    expect(await s.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    await settle(30);   // the open's baseline read
    const t0 = Date.now();
    const got = await s.request('symbol.set', { uuid: R1, sheetPath: '/', set: { value: '4k7', dnp: true } }) as { ok: boolean; result: Record<string, unknown> };
    expect(Date.now() - t0).toBeGreaterThanOrEqual(25);
    expect(got.ok).toBe(true);
    expect(got.result).toEqual(sheetOf({ value: '4k7', dnp: true }));
    expect(s.state.sets).toEqual([{ uuid: R1, sheetPath: '/', set: { value: '4k7', dnp: true } }]);
    for (let i = 0; i < 40 && !s.got.some((m) => m.type === 'ev.edited'); i++) await settle(5);
    expect(s.got.filter((m) => m.type === 'ev.edited')).toEqual([{ type: 'ev.edited', depth: 1 }]);
  });

  it('symbol.set: not_found off its sheet path, bad_args past the symbol\'s own bounds, not_applied when refused or never read back', async () => {
    const s = editor({ reused: false });
    expect(await s.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    expect(await s.request('symbol.set', { uuid: '00000000-0000-0000-0000-000000000001', sheetPath: '/', set: { value: 'x' } })).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(await s.request('symbol.set', { uuid: R1, sheetPath: SUB, set: { value: 'x' } })).toMatchObject({ ok: false, error: { code: 'not_found', message: `${R1} on ${SUB}` } });
    expect(await s.request('symbol.set', { uuid: R1, sheetPath: '/', set: { unit: 2 } })).toMatchObject({ ok: false, error: { code: 'bad_args', message: 'symbol.set: unit 2 of 1' } });
    expect(await s.request('symbol.set', { uuid: R1, sheetPath: '/', set: { removeField: 'Value' } })).toMatchObject({ ok: false, error: { code: 'bad_args', message: 'symbol.set: Value is not a user field' } });
    expect(s.state.sets).toEqual([]);
    const refused = editor({ refuse: true });
    expect(await refused.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    expect(await refused.request('symbol.set', { uuid: R1, sheetPath: '/', set: { value: 'x' } })).toMatchObject({ ok: false, error: { code: 'not_applied', message: 'symbol.set' } });
    const symbolMs = timing.symbolMs;
    timing.symbolMs = 60;
    try {
      const ignored = editor({ ignore: true });
      expect(await ignored.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
      expect(await ignored.request('symbol.set', { uuid: R1, sheetPath: '/', set: { value: 'x' } })).toMatchObject({ ok: false, error: { code: 'not_applied', message: 'symbol.set' } });
    } finally {
      timing.symbolMs = symbolMs;
    }
  });

  it('sheet.annotate numbers in a fresh folder, answers the changes and the warning and error lines, and removes the folder', async () => {
    const s = editor({ applyMs: 20 });
    expect(await s.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    s.eng.win.FS!.mkdirTree('/tmp/cc-annotate/9');
    s.eng.win.FS!.writeFile('/tmp/cc-annotate/9/.cc-annotate.json', '{"changes":[],"lines":[]}');
    const got = await s.request('sheet.annotate', { scope: 'sheet', order: 'y', reset: true, keep: [R1, R1] });
    expect(got).toMatchObject({ ok: true, result: { changes: [{ uuid: R1, sheetPath: '/', from: 'R?', to: 'R1' }], notes: ['Duplicate items U30E'] } });
    expect(s.state.runs).toEqual([{ op: 'annotate', args: { run: 1, dir: '/tmp/cc-annotate/1', scope: 'sheet', order: 'y', reset: true, keep: [R1] } }]);
    expect(s.runFiles()).toEqual([]);
    const refused = editor({ refuse: true });
    expect(await refused.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    expect(await refused.request('sheet.annotate', { scope: 'all', order: 'x', reset: false, keep: [] })).toMatchObject({ ok: false, error: { code: 'not_applied', message: 'sheet.annotate' } });
    expect(refused.runFiles()).toEqual([]);
    const annotateMs = timing.annotateMs;
    timing.annotateMs = 60;
    try {
      const lost = editor({ applyMs: -1 });
      expect(await lost.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
      expect(await lost.request('sheet.annotate', { scope: 'all', order: 'x', reset: false, keep: [] })).toMatchObject({ ok: false, error: { code: 'not_applied' } });
      expect(lost.runFiles()).toEqual([]);
    } finally {
      timing.annotateMs = annotateMs;
    }
  });

  it('sheet.check answers KiCad\'s report read into sheets and findings, and removes the folder', async () => {
    const s = editor({ applyMs: 20 });
    expect(await s.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    const got = await s.request('sheet.check');
    expect(got).toMatchObject({ ok: true, result: { errors: 1, warnings: 0, sheets: [{ path: '/', name: '/', violations: [{ type: 'pin_not_connected', severity: 'error', items: [{ uuid: 'c9054f05-06f5-43bd-826d-6eb0fa5bcb73', description: 'Symbol R1 Pin 2 [Passive, Line]' }] }] }] } });
    expect(s.state.runs).toEqual([{ op: 'check', args: { run: 1, dir: '/tmp/cc-erc/1' } }]);
    expect(s.runFiles()).toEqual([]);
    const failed = editor({ check: { code: 1, lines: [{ severity: 'error', text: 'the report was not written' }] } });
    expect(await failed.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    expect(await failed.request('sheet.check', {})).toMatchObject({ ok: false, error: { code: 'island_error', message: 'the report was not written' } });
    const odd = editor({ report: { sheets: [{ path: '/', uuid_path: 'root', violations: [] }] } });
    expect(await odd.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    expect(await odd.request('sheet.check', {})).toMatchObject({ ok: false, error: { code: 'island_error', message: 'the check report was of another shape' } });
    expect(odd.runFiles()).toEqual([]);
  });

  it('while a check runs, every op that changes the document answers busy at once; the reads still run', async () => {
    const s = editor({ applyMs: 150 });
    expect(await s.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    const check = s.send('sheet.check');
    await settle(20);
    expect(await s.request('symbol.set', { uuid: R1, sheetPath: '/', set: { value: 'x' } })).toMatchObject({ ok: false, error: { code: 'busy', message: 'symbol.set' } });
    expect(await s.request('sheet.annotate', { scope: 'all', order: 'x', reset: false, keep: [] })).toMatchObject({ ok: false, error: { code: 'busy', message: 'sheet.annotate' } });
    expect(await s.request('sheet.check', {})).toMatchObject({ ok: false, error: { code: 'busy', message: 'sheet.check' } });
    expect(await s.request('key.press', { key: 'a', code: 'KeyA' })).toMatchObject({ ok: false, error: { code: 'busy', message: 'key.press' } });
    expect(await s.request('project.save')).toMatchObject({ ok: false, error: { code: 'busy', message: 'project.save' } });
    expect(await s.request('symbol.get', { uuid: R1 })).toMatchObject({ ok: true });
    expect(await s.request('sheet.tree')).toMatchObject({ ok: true });
    expect(s.got.some((m) => m.id === check)).toBe(false);
    expect(await s.answer(check)).toMatchObject({ ok: true, result: { errors: 1 } });
    expect(s.state.sets).toEqual([]);
    // After the answer the document takes changes again.
    expect(await s.request('symbol.set', { uuid: R1, sheetPath: '/', set: { value: 'x' } })).toMatchObject({ ok: true });
    expect(s.got.filter((m) => m.type === 'ev.edited').length).toBeLessThanOrEqual(1);
  });
});

describe('engine run A: the board check, the board items, the update, the held keys (island v0.2.3-cc18)', () => {
  const started: Array<{ close: () => void }> = [];
  afterEach(() => { for (const r of started.splice(0)) r.close(); });
  const OPEN_PCB = { name: 'x', files: [{ path: 'card.kicad_pcb', bytes: b('(kicad_pcb)') }, { path: 'card.kicad_sch', bytes: b('(kicad_sch)') }] };
  const OPEN_PCB_ALONE = { name: 'x', files: [{ path: 'card.kicad_pcb', bytes: b('(kicad_pcb)') }] };
  const OPEN_SCH = { name: 'x', files: [{ path: 'card.kicad_sch', bytes: b('(kicad_sch)') }] };
  const FP = 'bbbbbbbb-0000-4000-8000-000000000001';
  const PAD = 'bbbbbbbb-0000-4000-8000-000000000002';
  const MARK = 'aaaaaaaa-0000-4000-8000-000000000001';
  const CHECK = { fill: true, parity: true, allTrackErrors: false };
  const OPTS = { replaceFootprints: true, deleteExtra: false, relinkByReference: false };
  const footprint = (o: Record<string, unknown> = {}) => ({
    kind: 'footprint', uuid: FP, locked: false, ref: 'U3', value: 'STM32', libId: 'Package_QFP:LQFP-48', side: 'front', x: 10, y: 20, rotation: 0,
    inBom: true, inPos: true, dnp: false, boardOnly: false, variant: '', symbolPath: '', ...o,
  });
  const drc = {
    violations: [{ marker: MARK, type: 'clearance', severity: 'error', excluded: false, comment: '', layer: 'F.Cu', x: 1, y: 2,
      items: [{ uuid: PAD, kind: 'pad', ref: 'U3', pad: '1', net: 'GND', layer: 'F.Cu', parent: FP, description: 'Pad 1 of U3' }],
      rule: { source: 'netclass', name: 'Power' }, actual: 0.15, message: 'Clearance violation' }],
    unconnected: [], parity: [], parityRun: 'yes', filled: false, skipped: [], ignored: [], errors: 1, warnings: 0, excludedCount: 0, depth: 0,
  };
  const updateReport = (run: number, o: Record<string, unknown> = {}) => ({
    run, ok: true, token: 'tok', blocked: '', sheets: [`${ROOT}/card.kicad_sch`],
    changes: [{ kind: 'add', ref: 'U1', footprint: 'x:y', pins: [], extraPads: [], sameName: false, message: 'Add U1' }],
    added: [], warnings: 0, errors: 0, truncated: false, unmapped: 0, ...o,
  });

  /**
   * A booted engine with run A's exports. kicadCheckBoard and
   * kicadUpdateBoardFromSchematic write their report and record into the
   * folder they are handed `applyMs` later (never at -1), holding the apply
   * queue busy until then; kicadBoardItemSet changes the item `applyMs` later
   * (unless `ignore`) and raises the undo depth.
   */
  function engine(opts: { frame?: 'sch' | 'pcb'; exports?: boolean; applyMs?: number; refuse?: boolean; ignore?: boolean; drcDone?: unknown; drcReport?: unknown; explain?: string; updateDone?: (run: number) => unknown; updateReport?: (run: number) => unknown; dialogDuring?: boolean } = {}) {
    const { page, parent } = fakePage(`?frame=${opts.frame ?? 'pcb'}&theme=day`);
    const r = startResponder({ parentOrigin: PARENT, page });
    started.push(r);
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    const queue = { until: 0, hold: false };
    const state = { item: footprint() as Record<string, unknown>, depth: 0, sets: [] as unknown[], runs: [] as Array<Record<string, unknown>> };
    const mod = eng.Module as Record<string, unknown>;
    const later = (fn: () => void): void => {
      const ms = opts.applyMs ?? 5;
      if (ms < 0) { queue.hold = true; return; }
      queue.until = Date.now() + ms;
      setTimeout(fn, ms);
    };
    const dialog = (): void => {
      if (!opts.dialogDuring) return;
      const m = eng.showModal({ id: 'd1', title: 'Save Changes?', x: 10, y: 10, w: 200, h: 100, buttons: [{ label: 'Save' }, { label: 'Cancel', on: () => eng.hideModal(m) }] });
    };
    if (opts.exports !== false) {
      mod.kicadCollabBusy = () => queue.hold || Date.now() < queue.until || eng.modals.length > 0;
      mod.kicadCollabTestUndoDepth = () => state.depth;
      mod.kicadCheckBoard = vi.fn((json: string) => {
        const a = JSON.parse(json) as { dir: string };
        state.runs.push({ op: 'check', ...a });
        if (opts.refuse) return false;
        dialog();
        later(() => {
          eng.win.FS!.mkdirTree(a.dir);
          if (opts.drcReport !== null) eng.win.FS!.writeFile(`${a.dir}/drc.json`, JSON.stringify(opts.drcReport ?? drc));
          eng.win.FS!.writeFile(`${a.dir}/.cc-drc.json`, JSON.stringify(opts.drcDone ?? { code: 0, error: '', message: '', lines: [] }));
        });
        return true;
      });
      mod.kicadExplainViolation = vi.fn((m: string) => (m === MARK ? (opts.explain ?? JSON.stringify({ constraint: 'clearance', unit: 'mm', min: 0.2, opt: null, max: null, source: 'netclass', name: 'Power', condition: '', layer: 'F.Cu', items: [] })) : ''));
      mod.kicadBoardItemGet = vi.fn((json: string) => {
        const uuids = JSON.parse(json) as string[];
        return JSON.stringify({ items: uuids.includes(FP) || uuids.includes(PAD) ? [state.item] : [] });
      });
      mod.kicadBoardItemSet = vi.fn((json: string) => {
        const a = JSON.parse(json) as { uuid: string; set: Record<string, unknown> };
        state.sets.push(a);
        if (opts.refuse) return false;
        later(() => { if (!opts.ignore) state.item = { ...state.item, ...a.set }; state.depth += 1; });
        return true;
      });
      mod.kicadUpdateBoardFromSchematic = vi.fn((json: string) => {
        const a = JSON.parse(json) as { run: number; dir: string; apply: boolean };
        state.runs.push({ op: 'update', ...a });
        if (opts.refuse) return false;
        dialog();
        later(() => {
          eng.win.FS!.mkdirTree(a.dir);
          const rep = opts.updateReport ? opts.updateReport(a.run) : updateReport(a.run, a.apply ? { added: ['U1'] } : {});
          if (rep !== null) eng.win.FS!.writeFile(`${a.dir}/report.json`, JSON.stringify(rep));
          eng.win.FS!.writeFile(`${a.dir}/.cc-update.json`, JSON.stringify(opts.updateDone ? opts.updateDone(a.run) : { error: '', message: '', lines: [] }));
          if (a.apply) state.depth += 1;
        });
        return true;
      });
      mod.kicadHostBoardProperties = () => true;
      mod.kicadHostProperties = () => true;
      mod.kicadHostActions = () => true;
    }
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    let id = 0;
    const send = (op: string, args?: unknown): number => {
      const n = ++id;
      port.postMessage(args === undefined ? { id: n, op } : { id: n, op, args });
      return n;
    };
    const answer = async (n: number) => {
      for (let i = 0; i < 400 && !got.some((m) => m.id === n); i++) await settle(5);
      return got.find((m) => m.id === n);
    };
    const request = (op: string, args?: unknown) => answer(send(op, args));
    const runFiles = () => [...eng.files.keys(), ...eng.dirs].filter((p) => p.startsWith('/tmp/cc-drc/') || p.startsWith('/tmp/cc-update/'));
    type Slots = { kicadHostAction?: { onRequest?: (j: unknown) => boolean }; kicadProperties?: { onRequest?: (j: unknown) => boolean } };
    const slots = eng.win as unknown as Slots;
    return { r, page, eng, got, state, send, answer, request, runFiles, slots, queue };
  }
  const NEW_CAPS = ['boardItem', 'boardProperties', 'boardUpdate', 'drc', 'explain', 'heldKeys'];
  const NEW_OPS = ['board.preview', 'board.update', 'board.check', 'board.explain', 'board.item.get', 'board.item.set'];

  it('lists the six caps in either frame\'s kind when the engine has the exports, none on an older engine, and the six ops in ops.json', async () => {
    for (const frame of ['pcb', 'sch'] as const) {
      const s = engine({ frame });
      await settle();
      const caps = s.got.find((m) => m.type === 'ev.ready')?.caps as string[];
      expect(caps).toEqual(expect.arrayContaining(NEW_CAPS));
      expect(caps).toEqual([...caps].sort());
    }
    const old = engine({ exports: false });
    await settle();
    const caps = old.got.find((m) => m.type === 'ev.ready')?.caps as string[];
    for (const cap of NEW_CAPS) expect(caps).not.toContain(cap);
    expect(old.slots.kicadHostAction).toBeUndefined();
    expect(old.slots.kicadProperties).toBeUndefined();
    expect(await old.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    expect(await old.request('board.check', CHECK)).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'kicadCheckBoard' } });
    expect(await old.request('board.explain', { marker: MARK })).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'kicadExplainViolation' } });
    expect(await old.request('board.item.get', { uuids: [FP] })).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'kicadBoardItemGet' } });
    expect(await old.request('board.preview', OPTS)).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'kicadUpdateBoardFromSchematic' } });
    const ops = (await import('./ops.json')).default as string[];
    expect(ops).toEqual(expect.arrayContaining(NEW_OPS));
  });

  it('every board op refuses whole, before any effect, in order: the args, the frame, the engine, the board, busy', async () => {
    const valid: Array<[string, unknown]> = [['board.check', CHECK], ['board.explain', { marker: MARK }], ['board.item.get', { uuids: [FP] }], ['board.item.set', { uuid: FP, set: { x: 1 } }], ['board.preview', OPTS], ['board.update', { ...OPTS, token: 't' }]];
    const sch = engine({ frame: 'sch' });
    for (const [op] of valid) expect(await sch.request(op, { bad: 1 })).toMatchObject({ ok: false, error: { code: 'bad_args', message: op } });
    for (const [op, args] of valid) expect(await sch.request(op, args)).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'a board op runs in a pcb frame' } });
    const s = engine();
    for (const [op, args] of valid) expect(await s.request(op, args)).toMatchObject({ ok: false, error: { code: 'not_ready', message: op } });
    expect(await s.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    s.eng.dialogs.push({ typeName: 'wxDialog', visible: true });
    for (const [op, args] of valid) expect(await s.request(op, args)).toMatchObject({ ok: false, error: { code: 'busy', message: op } });
    s.eng.dialogs.length = 0;
    expect(s.state.sets).toEqual([]);
    expect(s.state.runs).toEqual([]);
    expect(s.runFiles()).toEqual([]);
  });

  it('board.check runs in a fresh folder and answers the report read into its three lists; the folder removed', async () => {
    const s = engine({ applyMs: 20 });
    expect(await s.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    s.eng.win.FS!.mkdirTree('/tmp/cc-drc/9');
    s.eng.win.FS!.writeFile('/tmp/cc-drc/9/.cc-drc.json', '{}');
    const got = await s.request('board.check', CHECK) as { ok: boolean; result: Record<string, unknown> };
    expect(got).toMatchObject({ ok: true, result: { errors: 1, warnings: 0, excludedCount: 0, parityRun: 'yes', depth: 0, violations: [{ marker: MARK, type: 'clearance', rule: { source: 'netclass', name: 'Power' } }] } });
    expect(s.state.runs).toEqual([{ op: 'check', run: 1, dir: '/tmp/cc-drc/1', ...CHECK }]);
    expect(s.runFiles()).toEqual([]);
  });

  it('board.check answers rules_invalid from its record, island_error for a report of another shape, not_applied when refused or never recorded', async () => {
    const bad = engine({ drcDone: { code: -1, error: 'rules_invalid', message: `IO_ERROR: ERROR: Unrecognized item 'clearence'. in '${ROOT}/card.kicad_dru', line 7, offset 14.\nfrom drc_rule_parser.cpp : reportError() line 67`, lines: [] }, drcReport: null });
    expect(await bad.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    // KiCad's first line, the frame's project folder taken out.
    expect(await bad.request('board.check', CHECK)).toMatchObject({ ok: false, error: { code: 'rules_invalid', message: "IO_ERROR: ERROR: Unrecognized item 'clearence'. in 'card.kicad_dru', line 7, offset 14." } });
    const odd = engine({ drcReport: { violations: 'none' } });
    expect(await odd.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    expect(await odd.request('board.check', CHECK)).toMatchObject({ ok: false, error: { code: 'island_error', message: 'the check report was of another shape' } });
    expect(odd.runFiles()).toEqual([]);
    const refused = engine({ refuse: true });
    expect(await refused.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    expect(await refused.request('board.check', CHECK)).toMatchObject({ ok: false, error: { code: 'not_applied', message: 'board.check' } });
    const boardCheckMs = timing.boardCheckMs;
    timing.boardCheckMs = 60;
    try {
      const lost = engine({ applyMs: -1 });
      expect(await lost.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
      expect(await lost.request('board.check', CHECK)).toMatchObject({ ok: false, error: { code: 'not_applied', message: 'board.check' } });
      expect(lost.runFiles()).toEqual([]);
    } finally {
      timing.boardCheckMs = boardCheckMs;
    }
  });

  it('board.check closes a dialog met during the run without accepting it and answers island_error with its title', async () => {
    const s = engine({ applyMs: 30, dialogDuring: true });
    expect(await s.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    expect(await s.request('board.check', CHECK)).toMatchObject({ ok: false, error: { code: 'island_error', message: 'Save Changes?' } });
    expect(s.eng.clicks).toEqual(['Save Changes?:Cancel']);
    expect(s.eng.modals).toEqual([]);
  });

  it('while a board check runs, a change answers busy at once; the reads are still answered, and the check after', async () => {
    const s = engine({ applyMs: 150 });
    expect(await s.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    const check = s.send('board.check', CHECK);
    await settle(20);
    expect(await s.request('board.item.set', { uuid: FP, set: { x: 1 } })).toMatchObject({ ok: false, error: { code: 'busy', message: 'board.item.set' } });
    expect(await s.request('board.preview', OPTS)).toMatchObject({ ok: false, error: { code: 'busy', message: 'board.preview' } });
    expect(await s.request('board.check', CHECK)).toMatchObject({ ok: false, error: { code: 'busy', message: 'board.check' } });
    expect(await s.request('key.press', { key: 'a', code: 'KeyA' })).toMatchObject({ ok: false, error: { code: 'busy', message: 'key.press' } });
    expect(await s.request('board.item.get', { uuids: [FP] })).toMatchObject({ ok: true });
    expect(await s.request('board.explain', { marker: MARK })).toMatchObject({ ok: true });
    expect(await s.request('layers.get')).toMatchObject({ ok: true });
    expect(s.got.some((m) => m.id === check)).toBe(false);
    expect(await s.answer(check)).toMatchObject({ ok: true, result: { errors: 1 } });
    expect(s.state.sets).toEqual([]);
  });

  it('board.explain answers the rule, no_rule, rules_invalid and not_found', async () => {
    const s = engine();
    expect(await s.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    expect(await s.request('board.explain', { marker: MARK })).toMatchObject({ ok: true, result: { constraint: 'clearance', min: 0.2, source: 'netclass', name: 'Power' } });
    expect(await s.request('board.explain', { marker: PAD })).toMatchObject({ ok: false, error: { code: 'not_found', message: PAD } });
    for (const [text, code] of [['{"constraint":"none"}', 'no_rule'], ['{"constraint":"none","error":"rules_invalid"}', 'rules_invalid'], ['{"constraint":7}', 'island_error']] as const) {
      const e = engine({ explain: text });
      expect(await e.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
      expect(await e.request('board.explain', { marker: MARK })).toMatchObject({ ok: false, error: { code } });
    }
  });

  it('board.item.get answers the items the board holds (none is an answer too); island_error for an unreadable one', async () => {
    const s = engine();
    expect(await s.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    expect(await s.request('board.item.get', { uuids: [PAD] })).toEqual({ id: expect.any(Number), ok: true, result: { items: [footprint()] } });
    expect(await s.request('board.item.get', { uuids: [MARK] })).toMatchObject({ ok: true, result: { items: [] } });
    (s.eng.Module as Record<string, unknown>).kicadBoardItemGet = () => '';
    expect(await s.request('board.item.get', { uuids: [FP] })).toMatchObject({ ok: false, error: { code: 'island_error' } });
  });

  it('board.item.set queues one change, waits for the apply queue and answers the item read back; an ev.edited follows', async () => {
    const s = engine({ applyMs: 30 });
    expect(await s.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    await settle(30);
    const got = await s.request('board.item.set', { uuid: FP, set: { rotation: -90 } });
    expect(got).toEqual({ id: expect.any(Number), ok: true, result: { item: footprint({ rotation: -90 }) } });
    expect(s.state.sets).toEqual([{ uuid: FP, set: { rotation: -90 } }]);
    for (let i = 0; i < 40 && !s.got.some((m) => m.type === 'ev.edited'); i++) await settle(5);
    expect(s.got.filter((m) => m.type === 'ev.edited')).toEqual([{ type: 'ev.edited', depth: 1 }]);
  });

  it('board.item.set: not_found for an item the board lacks, bad_args for the item\'s own refusals and the engine\'s, not_applied when never read back', async () => {
    const s = engine();
    expect(await s.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    expect(await s.request('board.item.set', { uuid: MARK, set: { x: 1 } })).toMatchObject({ ok: false, error: { code: 'not_found', message: MARK } });
    expect(await s.request('board.item.set', { uuid: FP, set: { width: 1 } })).toMatchObject({ ok: false, error: { code: 'bad_args', message: 'board.item.set: width does not fit a footprint' } });
    expect(await s.request('board.item.set', { uuid: FP, set: { ref: 'U9' } })).toMatchObject({ ok: false, error: { code: 'bad_args', message: 'board.item.set: U3 takes its designator from the schematic' } });
    expect(s.state.sets).toEqual([]);
    const refused = engine({ refuse: true });
    expect(await refused.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    expect(await refused.request('board.item.set', { uuid: FP, set: { x: 1 } })).toMatchObject({ ok: false, error: { code: 'bad_args', message: 'board.item.set' } });
    const boardItemMs = timing.boardItemMs;
    timing.boardItemMs = 60;
    try {
      const ignored = engine({ ignore: true });
      expect(await ignored.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
      expect(await ignored.request('board.item.set', { uuid: FP, set: { x: 1 } })).toMatchObject({ ok: false, error: { code: 'not_applied', message: 'board.item.set' } });
    } finally {
      timing.boardItemMs = boardItemMs;
    }
  });

  it('board.preview answers the report with the sheets as project paths; board.update the changes and the parts added; the folder removed', async () => {
    const s = engine({ applyMs: 10 });
    expect(await s.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    const preview = await s.request('board.preview', OPTS);
    expect(preview).toMatchObject({ ok: true, result: { token: 'tok', blocked: '', sheets: ['card.kicad_sch'], changes: [{ kind: 'add', ref: 'U1' }], unmapped: 0 } });
    const update = await s.request('board.update', { ...OPTS, token: 'tok' });
    expect(update).toMatchObject({ ok: true, result: { added: ['U1'], changes: [{ kind: 'add' }] } });
    expect(Object.keys((update as { result: object }).result).sort()).toEqual(['added', 'changes', 'errors', 'truncated', 'unmapped', 'warnings']);
    expect(s.state.runs).toEqual([
      { op: 'update', run: 1, dir: '/tmp/cc-update/1', apply: false, ...OPTS, token: '' },
      { op: 'update', run: 2, dir: '/tmp/cc-update/2', apply: true, ...OPTS, token: 'tok' },
    ]);
    expect(s.runFiles()).toEqual([]);
  });

  it('board.preview and board.update: no_schematic naming the path before the call; the engine\'s stale, not_annotated and schematic_unreadable passed through; a preview\'s blocked list answered', async () => {
    const alone = engine();
    expect(await alone.request('project.open', OPEN_PCB_ALONE)).toMatchObject({ ok: true });
    expect(await alone.request('board.preview', OPTS)).toMatchObject({ ok: false, error: { code: 'no_schematic', message: 'card.kicad_sch' } });
    expect(alone.state.runs).toEqual([]);
    for (const code of ['stale', 'not_annotated', 'schematic_unreadable']) {
      const e = engine({ updateDone: () => ({ error: code, message: `why ${code}`, lines: [] }), updateReport: () => null });
      expect(await e.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
      expect(await e.request('board.update', { ...OPTS, token: 't' })).toMatchObject({ ok: false, error: { code, message: `why ${code}` } });
    }
    const blocked = engine({ updateDone: () => ({ error: 'not_annotated', message: '', lines: [] }), updateReport: (run) => updateReport(run, { blocked: 'not_annotated', token: '', changes: [{ kind: 'problem', code: 'unannotated', severity: 'error', ref: 'R?', pin: '', footprint: '', net: '', name: '', message: '' }] }) });
    expect(await blocked.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    expect(await blocked.request('board.preview', OPTS)).toMatchObject({ ok: true, result: { blocked: 'not_annotated', changes: [{ kind: 'problem', code: 'unannotated' }] } });
    const other = engine({ updateReport: (run) => updateReport(run + 1) });
    expect(await other.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    expect(await other.request('board.preview', OPTS)).toMatchObject({ ok: false, error: { code: 'island_error' } });
  });

  it('gives the canvas the keyboard focus back with a middle press after a check that compared with the schematic, a preview and an update (opening the hidden schematic editor takes it); never after a check that did not compare', async () => {
    const MouseLike = class extends Event { constructor(t: string, i: Record<string, unknown> = {}) { const { bubbles, cancelable, ...rest } = i; super(t, { bubbles: bubbles === true, cancelable: cancelable === true }); Object.assign(this, rest); } };
    vi.stubGlobal('MouseEvent', MouseLike);
    vi.stubGlobal('PointerEvent', MouseLike);
    const s = engine();
    const presses: number[] = [];
    const canvas = Object.assign(new EventTarget(), { id: 'canvas', getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }) });
    canvas.addEventListener('mousedown', (e) => presses.push((e as unknown as { button: number }).button));
    (s.eng.win.document as unknown as { getElementById: (id: string) => unknown }).getElementById = (id: string) => (id === 'canvas' ? canvas : null);
    expect(await s.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    expect(await s.request('board.check', { ...CHECK, parity: false })).toMatchObject({ ok: true });
    expect(presses).toEqual([]);
    expect(await s.request('board.check', CHECK)).toMatchObject({ ok: true });
    expect(await s.request('board.preview', OPTS)).toMatchObject({ ok: true });
    expect(await s.request('board.update', { ...OPTS, token: 'tok' })).toMatchObject({ ok: true });
    expect(presses).toEqual([1, 1, 1]);
  });

  it('board.preview closes a dialog met during the run without accepting it and answers schematic_unreadable with its title', async () => {
    const s = engine({ applyMs: 30, dialogDuring: true });
    expect(await s.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    expect(await s.request('board.preview', OPTS)).toMatchObject({ ok: false, error: { code: 'schematic_unreadable', message: 'Save Changes?' } });
    expect(s.eng.clicks).toEqual(['Save Changes?:Cancel']);
  });

  it('ev.held: a held key is taken once a document is open and sent with exactly its keys; an auto repeat is taken with no event; KiCad keeps the rest', async () => {
    const s = engine();
    await settle();
    const ask = (action: string) => s.slots.kicadHostAction?.onRequest?.(JSON.stringify({ action }));
    expect(ask('pcbnew.DRCTool.runDRC')).toBe(false);
    expect(await s.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    s.page.dispatch('keydown', { type: 'keydown', key: 'F8', code: 'F8', repeat: false });
    expect(ask('common.Control.updatePcbFromSchematic')).toBe(true);
    s.page.dispatch('keydown', { type: 'keydown', key: 'F8', code: 'F8', repeat: true });
    expect(ask('common.Control.updatePcbFromSchematic')).toBe(true);
    s.page.dispatch('keydown', { type: 'keydown', key: '3', code: 'Digit3', repeat: false });
    expect(ask('common.Control.show3DViewer')).toBe(true);
    expect(ask('eeschema.InspectionTool.runERC')).toBe(false);
    expect(ask('pcbnew.InteractiveEdit.FindMove')).toBe(false);
    await settle();
    expect(s.got.filter((m) => m.type === 'ev.held')).toEqual([
      { type: 'ev.held', action: 'common.Control.updatePcbFromSchematic' },
      { type: 'ev.held', action: 'common.Control.show3DViewer' },
    ]);
    s.r.close();
    expect(ask('pcbnew.DRCTool.runDRC')).toBe(false);
  });

  it('ev.held waits on each action\'s own cap: without kicadCheckBoard the board check key stays KiCad\'s', async () => {
    const s = engine();
    delete (s.eng.Module as Record<string, unknown>).kicadCheckBoard;
    const { page, parent } = fakePage('?frame=pcb&theme=day');
    const r = startResponder({ parentOrigin: PARENT, page });
    started.push(r);
    const c = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    r.engineReady(s.eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    c.port.postMessage({ id: 1, op: 'project.open', args: OPEN_PCB });
    for (let i = 0; i < 100 && !c.got.some((m) => m.id === 1); i++) await settle(5);
    expect(c.got.find((m) => m.type === 'ev.ready')?.caps).not.toContain('drc');
    expect(s.slots.kicadHostAction?.onRequest?.(JSON.stringify({ action: 'pcbnew.DRCTool.runDRC' }))).toBe(false);
    expect(s.slots.kicadHostAction?.onRequest?.(JSON.stringify({ action: 'pcbnew.Control.showLayersManager' }))).toBe(true);
  });

  it('ev.boardProperties: a pcb frame takes a board item\'s request once a document is open and sends exactly its uuid and kind; a pad is KiCad\'s', async () => {
    const s = engine();
    await settle();
    const ask = (o: Record<string, unknown>) => s.slots.kicadProperties?.onRequest?.(JSON.stringify(o));
    expect(ask({ type: 'board', uuid: FP, kind: 'footprint' })).toBe(false);
    expect(await s.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    expect(ask({ type: 'board', uuid: FP, kind: 'footprint', field: 'Reference' })).toBe(true);
    expect(ask({ type: 'board', uuid: MARK, kind: 'marker' })).toBe(true);
    expect(ask({ type: 'board', uuid: PAD, kind: 'pad' })).toBe(false);
    expect(ask({ type: 'symbol', uuid: FP, sheetPath: '/' })).toBe(false);
    await settle();
    expect(s.got.filter((m) => m.type === 'ev.boardProperties')).toEqual([
      { type: 'ev.boardProperties', uuid: FP, kind: 'footprint' },
      { type: 'ev.boardProperties', uuid: MARK, kind: 'marker' },
    ]);
    expect(s.got.some((m) => m.type === 'ev.properties')).toBe(false);
  });

  it('a sch frame keeps sending ev.properties for a symbol and never takes a board request', async () => {
    const s = engine({ frame: 'sch' });
    await settle();
    expect(await s.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    expect(s.slots.kicadProperties?.onRequest?.(JSON.stringify({ type: 'board', uuid: FP, kind: 'footprint' }))).toBe(false);
    expect(s.slots.kicadProperties?.onRequest?.(JSON.stringify({ type: 'symbol', uuid: FP, sheetPath: '/', field: 'Footprint' }))).toBe(true);
    await settle();
    expect(s.got.filter((m) => m.type === 'ev.properties' || m.type === 'ev.boardProperties')).toEqual([{ type: 'ev.properties', uuids: [FP], sheetPath: '/', field: 'Footprint' }]);
  });
});

describe('the symbol editor: the symedit frame, its ops and caps, and the schematic\'s symbol ops (island v0.2.3-cc23)', () => {
  const started: Array<{ close: () => void }> = [];
  afterEach(() => { for (const r of started.splice(0)) r.close(); });
  const P1 = 'cccccccc-0000-4000-8000-000000000001';
  const P2 = 'cccccccc-0000-4000-8000-000000000002';
  const REF = 'cccccccc-0000-4000-8000-0000000000f1';
  const NEWPIN = 'cccccccc-0000-4000-8000-0000000000a1';
  const SYM = 'dddddddd-0000-4000-8000-000000000001';
  const DOC = '(kicad_symbol_lib (version 20251024) (symbol "OPAMP2"))';
  const OPEN = { text: DOC, name: 'OPAMP2', lib: 'board_parts', mode: 'library', discard: false };
  const STROKE = { width: 0.254, style: 'default', color: '' };
  const pin = (uuid: string, o: Record<string, unknown> = {}) => ({
    kind: 'pin', uuid, unit: 1, bodyStyle: 1, number: '1', name: 'IN+', type: 'input', shape: 'line', x: -7.62, y: 2.54,
    orientation: 'right', length: 2.54, nameSize: 1.27, numberSize: 1.27, visible: true, alternates: [], ...o,
  });
  const reference = { kind: 'field', uuid: REF, unit: 0, bodyStyle: 0, name: 'Reference', text: 'U', x: 0, y: 5.08, angle: 0, size: 1.27, bold: false, italic: false, hJustify: 'left', vJustify: 'center', visible: true, showName: false };
  const props = () => ({
    name: 'OPAMP2', refPrefix: 'U', value: 'OPAMP2', footprint: '', datasheet: '', description: '', keywords: '', fpFilters: [],
    fields: [{ name: 'Reference', value: 'U', visible: true, kind: 'reference' }], unitCount: 2, unitsInterchangeable: false, unitNames: {},
    bodyStyles: { mode: 'one', names: [] }, power: 'none', pinNameOffset: 0.508, showPinNames: true, showPinNumbers: true, pinNamesInside: true,
    inBom: true, onBoard: true, inSim: true, inPosFiles: true, jumpers: { duplicateNumbersAreJumpers: false, groups: [] }, parent: '',
  });
  const sheet = (o: Record<string, unknown> = {}) => ({
    uuid: SYM, sheetPath: '/', sheetName: 'card', ref: 'U1', value: 'OPAMP2', footprint: '', libId: 'Amplifier:OPAMP2',
    fields: [{ name: 'Reference', value: 'U1', shown: true, kind: 'reference' }], inBom: true, onBoard: true, inSim: true, dnp: false,
    rotation: 0, mirror: 'none', x: 10, y: 20, unit: 1, units: 2, bodyStyle: 1, bodyStyles: 1, filters: [], ...o,
  });

  /**
   * A booted engine of the frame `frame` with every export the merged engine
   * carries (the symedit ones as a small symbol editor: one symbol, its items,
   * its undo depth; each change `applyMs` later), the board and schematic
   * exports as stubs, and the markers.
   */
  function engine(opts: { frame?: 'sch' | 'pcb' | 'symedit'; symedit?: boolean; applyMs?: number; refuse?: boolean; projectLibs?: boolean } = {}) {
    const frame = opts.frame ?? 'symedit';
    const { page, parent } = fakePage(`?frame=${frame}&theme=day`);
    const eng = fakeEngine();
    const projectLibs = opts.projectLibs ? createProjectLibs({ root: ROOT, fs: () => eng.win.FS as unknown as EmscriptenFS }) : undefined;
    const r = startResponder({ parentOrigin: PARENT, page, projectLibs });
    started.push(r);
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const mod = eng.win.Module as Record<string, unknown>;
    const queue = { until: 0 };
    const st = {
      token: '', open: false, name: '', lib: '', mode: 'library', modified: false, depth: 0, unit: 1, unitCount: 2, bodyStyle: 1,
      bodyStyles: { mode: 'one', names: [] as string[] }, parent: '', syncedPins: true,
    };
    const sym = { items: [] as Array<Record<string, unknown>>, props: props() as Record<string, unknown>, selection: [] as string[] };
    const calls: Array<[string, unknown]> = [];
    const later = (fn: () => void): void => { const ms = opts.applyMs ?? 5; queue.until = Date.now() + ms; setTimeout(fn, ms); };
    const commit = (fn: () => void): void => later(() => { fn(); st.depth += 1; st.modified = true; });
    const listeners = new Map<string, Set<(e: Event) => void>>();
    Object.assign(eng.win, {
      addEventListener: (t: string, h: (e: Event) => void) => { const s = listeners.get(t) ?? new Set(); s.add(h); listeners.set(t, s); },
      removeEventListener: (t: string, h: (e: Event) => void) => listeners.get(t)?.delete(h),
    });
    const fire = (t: string, detail: unknown) => { for (const h of listeners.get(t) ?? []) h({ type: t, detail } as unknown as Event); };
    mod.kicadCollabBusy = () => Date.now() < queue.until;
    mod.kicadCollabTestUndoDepth = () => 0;
    mod.kicadCollabPresenceStart = () => true;
    mod.kicadCollabGetSelection = () => '[]';
    mod.kicadLibsAddEntry = () => true;
    mod.kicadLibsReload = () => true;
    mod.kicadPlotBoard = () => true;
    mod.kicadBoardItemGet = () => '';
    mod.kicadBoardItemSet = () => false;
    mod.kicadSymbolGet = (u: string, p: string) => (u === SYM ? JSON.stringify(sheet({ sheetPath: p === '' ? '/' : p, libId: (sym as unknown as { libId?: string }).libId ?? 'Amplifier:OPAMP2' })) : '');
    mod.kicadSymbolSet = () => false;
    mod.kicadHostActions = () => true;
    mod.kicadHostProperties = () => true;
    mod.kicadSymbolLibConvert = (json: string) => {
      const a = JSON.parse(json) as { path: string };
      calls.push(['convert', a.path]);
      const there = eng.files.has(a.path);
      return there ? JSON.stringify(a.path.endsWith('.bad') ? { error: 'unreadable', message: 'no reader takes this file' } : { format: 'EAGLE', symbols: [{ name: 'R', text: DOC }] }) : '';
    };
    mod.kicadSymbolForEditor = (json: string) => (JSON.parse(json).uuid === SYM ? JSON.stringify({ name: 'OPAMP2', libId: 'Amplifier:OPAMP2', text: DOC }) : '');
    mod.kicadSymbolPushToSchematic = (json: string) => {
      const a = JSON.parse(json) as Record<string, string>;
      calls.push(['push', a]);
      if (opts.refuse) return false;
      later(() => { if (a.libId !== '') (sym as unknown as { libId?: string }).libId = a.libId; });
      return true;
    };
    mod.kicadUpdateFromLibrary = (kind: string, lib: string, names: string) => {
      calls.push(['update', [kind, lib, JSON.parse(names)]]);
      setTimeout(() => fire('pcbjam:lib-update-done', { ok: true, updated: 4, missing: [] }), 5);
      return '{"ok":true,"queued":true}';
    };
    if (opts.symedit !== false) {
      mod.kicadHostSymEdit = () => true;
      mod.kicadSymEditState = () => JSON.stringify(st);
      const opening = (json: string, mode: string) => {
        const a = JSON.parse(json) as Record<string, unknown>;
        calls.push([mode, a]);
        if (opts.refuse || (st.open && st.modified && a.discard !== true)) return false;
        later(() => {
          Object.assign(st, { token: a.token, open: true, name: a.name, lib: a.lib, mode: mode === 'new' ? 'new' : a.mode, modified: false, depth: 0, unit: 1, bodyStyle: 1 });
          sym.items = [pin(P1), pin(P2, { number: '2', name: 'IN-' }), reference];
        });
        return true;
      };
      mod.kicadSymEditOpen = (json: string) => opening(json, 'open');
      mod.kicadSymEditNew = (json: string) => opening(json, 'new');
      mod.kicadSymEditTake = () => (st.open ? JSON.stringify({ name: st.name, text: DOC, parent: '' }) : '');
      mod.kicadSymEditMarkSaved = (t: string) => { if (t !== st.token) return false; st.modified = false; return true; };
      mod.kicadSymEditItemsGet = (json: string) => {
        const a = JSON.parse(json) as { uuids?: string[]; kinds?: string[] };
        return JSON.stringify({ items: sym.items.filter((i) => (a.uuids == null || a.uuids.includes(i.uuid as string)) && (a.kinds == null || a.kinds.includes(i.kind as string))) });
      };
      mod.kicadSymEditItemsSet = (json: string) => {
        const a = JSON.parse(json) as { uuids: string[]; set: Record<string, unknown> };
        calls.push(['set', a]);
        if (opts.refuse) return false;
        commit(() => { sym.items = sym.items.map((i) => (a.uuids.includes(i.uuid as string) ? { ...i, ...a.set } : i)); });
        return true;
      };
      mod.kicadSymEditItemsAdd = (json: string) => {
        const a = JSON.parse(json) as { items: Array<Record<string, unknown>> };
        commit(() => { sym.items = [...sym.items, ...a.items]; });
        return true;
      };
      mod.kicadSymEditItemsRemove = (json: string) => {
        const a = JSON.parse(json) as { uuids: string[] };
        commit(() => { sym.items = sym.items.filter((i) => !a.uuids.includes(i.uuid as string)); });
        return true;
      };
      mod.kicadSymEditSymbolGet = () => (st.open ? JSON.stringify(sym.props) : '');
      mod.kicadSymEditSymbolSet = (json: string) => {
        const a = JSON.parse(json) as { set: Record<string, unknown> };
        commit(() => { sym.props = { ...sym.props, ...a.set }; });
        return true;
      };
      mod.kicadSymEditShow = (json: string) => { const a = JSON.parse(json) as { unit: number; bodyStyle: number }; later(() => { st.unit = a.unit; st.bodyStyle = a.bodyStyle; }); return true; };
      mod.kicadSymEditSelection = () => JSON.stringify({ uuids: sym.selection });
      mod.kicadSymEditSelect = (json: string) => { const a = JSON.parse(json) as { uuids: string[] }; later(() => { sym.selection = a.uuids; }); return true; };
      mod.kicadSymEditCheck = () => JSON.stringify({ grid: 0.635, findings: [{ code: 'duplicate_pin', severity: 'warning', pins: ['1'], unit: 1, bodyStyle: 1, x: 0, y: 0, uuids: [P1, P2] }] });
      mod.kicadSymEditPlotSvg = (json: string) => {
        const a = JSON.parse(json) as { dir: string };
        later(() => { eng.win.FS!.mkdirTree(a.dir); eng.win.FS!.writeFile(`${a.dir}/symbol.svg`, '<svg/>'); eng.win.FS!.writeFile(`${a.dir}/.cc-svg.json`, '{"error":""}'); });
        return true;
      };
    }
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    let id = 0;
    const request = async (op: string, args?: unknown) => {
      const n = ++id;
      port.postMessage(args === undefined ? { id: n, op } : { id: n, op, args });
      for (let i = 0; i < 400 && !got.some((m) => m.id === n); i++) await settle(5);
      return got.find((m) => m.id === n);
    };
    type Slots = { kicadHostSymEdit?: { onRequest?: (j: unknown) => boolean }; kicadHostAction?: { onRequest?: (j: unknown) => boolean } };
    return { r, eng, got, st, sym, calls, request, fire, slots: eng.win as unknown as Slots, caps: () => got.find((m) => m.type === 'ev.ready')?.caps as string[] };
  }

  it('lists each frame its own caps: a symedit frame none of the document frames\' pseudo-caps, they none of its', async () => {
    const se = engine({ projectLibs: true });
    await settle();
    const pseudo = (caps: string[]) => caps.filter((c) => !/^kicad/.test(c));
    expect(pseudo(se.caps())).toEqual(['heldKeys', 'hostKeys', 'observeKeys', 'projectLibs', 'symbolConvert', 'symedit', 'symeditHeld', 'write']);
    expect(se.caps()).toContain('kicadSymEditOpen');
    const sch = engine({ frame: 'sch' });
    await settle();
    expect(pseudo(sch.caps())).toEqual(expect.arrayContaining(['symbolEdit', 'symbolConvert', 'libUpdate', 'properties', 'heldKeys']));
    expect(sch.caps()).not.toContain('symedit');
    expect(sch.caps()).not.toContain('symeditHeld');
    const pcb = engine({ frame: 'pcb' });
    await settle();
    for (const c of ['symedit', 'symeditHeld', 'symbolEdit', 'symbolConvert', 'libUpdate']) expect(pcb.caps()).not.toContain(c);
    const old = engine({ symedit: false });
    await settle();
    expect(old.caps()).not.toContain('symedit');
    expect(old.slots.kicadHostSymEdit).toBeUndefined();
    const ops = (await import('./ops.json')).default as string[];
    expect(ops).toEqual(expect.arrayContaining(['symedit.open', 'symedit.new', 'symedit.state', 'symedit.take', 'symedit.markSaved', 'symedit.items.get',
      'symedit.items.set', 'symedit.items.add', 'symedit.items.remove', 'symedit.symbol.get', 'symedit.symbol.set', 'symedit.show', 'symedit.check',
      'symedit.svg', 'symbol.convert', 'symbol.forEditor', 'symbol.push', 'lib.update']));
  });

  it('a symedit frame answers every document op unsupported, whatever its args, and the document frames every symedit op', async () => {
    const se = engine();
    for (const op of ['project.open', 'project.import', 'project.save', 'sheet.tree', 'place', 'symbol.get', 'symbol.push', 'board.check', 'project.plot', 'footprint.models', 'sheet.check']) {
      expect(await se.request(op, { anything: 1 }), op).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'a symbol editor opens symbols, not documents' } });
    }
    expect(await se.request('project.write', { files: [{ path: 'board_parts.kicad_sym', text: DOC }] })).toMatchObject({ ok: true, result: { written: ['board_parts.kicad_sym'] } });
    const sch = engine({ frame: 'sch' });
    expect(await sch.request('symedit.open', OPEN)).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'a symbol edits in a symedit frame' } });
    expect(await sch.request('symedit.state')).toMatchObject({ ok: false, error: { code: 'unsupported' } });
  });

  it('each symedit op checks in order, before any effect: the args, the frame, the engine, busy, then a symbol open', async () => {
    const { page, parent } = fakePage('?frame=symedit&theme=day');
    const r = startResponder({ parentOrigin: PARENT, page });
    started.push(r);
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    port.postMessage({ id: 1, op: 'symedit.open', args: { ...OPEN, extra: 1 } });
    port.postMessage({ id: 2, op: 'symedit.open', args: OPEN });
    await settle(30);
    expect(got.find((m) => m.id === 1)).toMatchObject({ ok: false, error: { code: 'bad_args' } });
    expect(got.find((m) => m.id === 2)).toMatchObject({ ok: false, error: { code: 'not_ready' } });
    const old = engine({ symedit: false });
    expect(await old.request('symedit.open', OPEN)).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'kicadSymEditOpen' } });
    const s = engine();
    for (const op of ['symedit.take', 'symedit.symbol.get', 'symedit.check', 'symedit.svg']) expect(await s.request(op), op).toMatchObject({ ok: false, error: { code: 'no_symbol', message: op } });
    expect(await s.request('symedit.items.get', { unit: 0, bodyStyle: 0 })).toMatchObject({ ok: false, error: { code: 'no_symbol' } });
    expect(await s.request('symedit.state')).toMatchObject({ ok: true, result: { open: false } });
    s.eng.dialogs.push({ typeName: 'wxDialog', visible: true });
    expect(await s.request('symedit.open', OPEN)).toMatchObject({ ok: false, error: { code: 'busy' } });
    s.eng.dialogs.length = 0;
    expect(s.calls).toEqual([]);
  });

  it('opens a symbol with a fresh token, refuses one over held edits unless discarded, takes it back and marks it saved', async () => {
    const s = engine();
    const opened = await s.request('symedit.open', OPEN);
    expect(opened).toMatchObject({ ok: true, result: { open: true, name: 'OPAMP2', lib: 'board_parts', mode: 'library', modified: false, depth: 0 } });
    const token = (opened?.result as { token: string }).token;
    expect(token).toMatch(/^t[0-9a-f]{24}$/);
    expect(s.calls[0]).toEqual(['open', { ...OPEN, unit: 1, bodyStyle: 1, token }]);
    expect(await s.request('symedit.items.set', { uuids: [P1], set: { number: '3' } })).toMatchObject({ ok: true });
    expect(await s.request('symedit.open', OPEN)).toMatchObject({ ok: false, error: { code: 'held_edits', message: 'symedit.open' } });
    expect(await s.request('symedit.take')).toMatchObject({ ok: true, result: { name: 'OPAMP2', text: DOC, parent: '' } });
    expect(await s.request('symedit.markSaved', { token: 'tother' })).toMatchObject({ ok: false, error: { code: 'bad_args' } });
    expect(await s.request('symedit.markSaved', { token })).toMatchObject({ ok: true, result: { modified: false } });
    const again = await s.request('symedit.open', { ...OPEN, mode: 'placed', discard: true });
    expect(again).toMatchObject({ ok: true, result: { mode: 'placed' } });
    expect((again?.result as { token: string }).token).not.toBe(token);
  });

  it('a change is the item read back once it shows, then an ev.edited; a refused change bad_args; an unknown uuid not_found', async () => {
    const s = engine();
    await s.request('symedit.open', OPEN);
    await settle(30);
    const set = await s.request('symedit.items.set', { uuids: [P1, P2], set: { length: 5.08, type: 'power_in' } });
    expect(set).toMatchObject({ ok: true, result: { items: [{ uuid: P1, length: 5.08, type: 'power_in' }, { uuid: P2, length: 5.08 }] } });
    await settle(30);
    expect(s.got.filter((m) => m.type === 'ev.edited')).toEqual([{ type: 'ev.edited', depth: 1 }]);
    expect(await s.request('symedit.items.set', { uuids: [REF], set: { name: 'Ref' } })).toMatchObject({ ok: false, error: { code: 'bad_args', message: 'symedit.items.set: Reference keeps its name' } });
    expect(await s.request('symedit.items.set', { uuids: [NEWPIN], set: { x: 1 } })).toMatchObject({ ok: false, error: { code: 'not_found', message: NEWPIN } });
    expect(await s.request('symedit.items.add', { items: [pin(NEWPIN, { number: '9' })] })).toMatchObject({ ok: true, result: { items: [{ uuid: NEWPIN, number: '9' }] } });
    expect(await s.request('symedit.items.add', { items: [pin(NEWPIN)] })).toMatchObject({ ok: false, error: { code: 'bad_args', message: `symedit.items.add: ${NEWPIN} is taken` } });
    expect(await s.request('symedit.items.remove', { uuids: [REF] })).toMatchObject({ ok: false, error: { code: 'bad_args' } });
    expect(await s.request('symedit.items.remove', { uuids: [NEWPIN] })).toMatchObject({ ok: true, result: { removed: [NEWPIN] } });
    expect(await s.request('symedit.items.get', { unit: 0, bodyStyle: 0, kinds: ['field'] })).toMatchObject({ ok: true, result: { items: [{ uuid: REF }] } });
    expect(await s.request('symedit.symbol.set', { set: { value: 'TL072', inBom: false } })).toMatchObject({ ok: true, result: { value: 'TL072', inBom: false } });
    expect(await s.request('symedit.show', { unit: 2, bodyStyle: 1 })).toMatchObject({ ok: true, result: { unit: 2, bodyStyle: 1 } });
    expect(await s.request('symedit.show', { unit: 3, bodyStyle: 1 })).toMatchObject({ ok: false, error: { code: 'bad_args' } });
    expect(await s.request('symedit.check')).toMatchObject({ ok: true, result: { grid: 0.635, findings: [{ code: 'duplicate_pin', uuids: [P1, P2] }] } });
  });

  it('a set the engine never shows answers not_applied', async () => {
    const s = engine({ applyMs: 5 });
    await s.request('symedit.open', OPEN);
    (s.eng.win.Module as Record<string, unknown>).kicadSymEditItemsSet = () => true;
    const was = timing.symeditMs;
    timing.symeditMs = 60;
    try {
      expect(await s.request('symedit.items.set', { uuids: [P1], set: { x: 1 } })).toMatchObject({ ok: false, error: { code: 'not_applied' } });
    } finally { timing.symeditMs = was; }
  });

  it('select takes the symbol\'s own items, an unknown one selecting nothing; ev.selected reads the symbol editor\'s selection', async () => {
    const s = engine();
    await s.request('symedit.open', OPEN);
    expect(await s.request('select', { uuids: [P1, NEWPIN] })).toMatchObject({ ok: true });
    expect(s.sym.selection).toEqual([P1]);
    s.fire('pointerup', {});
    await settle(60);
    expect(s.got.filter((m) => m.type === 'ev.selected')).toEqual([{ type: 'ev.selected', uuids: [P1], fpPaths: [] }]);
  });

  it('ev.symedit: a request after ev.ready with a symbol open is taken once; before that KiCad\'s dialog opens', async () => {
    const s = engine();
    await settle();
    const ask = (o: Record<string, unknown>) => s.slots.kicadHostSymEdit?.onRequest?.(JSON.stringify({ ask: 'pin', uuid: P1, isNew: true, ...o }));
    expect(ask({})).toBe(false);
    await s.request('symedit.open', OPEN);
    expect(ask({})).toBe(true);
    expect(ask({ ask: 'symbol', uuid: '', isNew: false })).toBe(true);
    await settle();
    expect(s.got.filter((m) => m.type === 'ev.symedit')).toEqual([
      { type: 'ev.symedit', ask: 'pin', uuid: P1, isNew: true },
      { type: 'ev.symedit', ask: 'symbol', uuid: '', isNew: false },
    ]);
    const held = (a: string) => s.slots.kicadHostAction?.onRequest?.(JSON.stringify({ action: a }));
    expect(held('common.Control.save')).toBe(true);
    expect(held('eeschema.InteractiveEdit.pinTable')).toBe(true);
    expect(held('eeschema.InspectionTool.runERC')).toBe(false);
    await settle();
    expect(s.got.filter((m) => m.type === 'ev.held').map((m) => m.action)).toEqual(['common.Control.save', 'eeschema.InteractiveEdit.pinTable']);
  });

  it('symedit.svg answers KiCad\'s SVG and leaves no folder; symbol.convert reads a file and leaves none', async () => {
    const s = engine();
    await s.request('symedit.open', OPEN);
    const svg = await s.request('symedit.svg');
    expect(svg).toMatchObject({ ok: true });
    expect(new TextDecoder().decode((svg?.result as { bytes: Uint8Array }).bytes)).toBe('<svg/>');
    const conv = await s.request('symbol.convert', { name: 'parts.lbr', bytes: b('<eagle/>') });
    expect(conv).toMatchObject({ ok: true, result: { format: 'EAGLE', symbols: [{ name: 'R', text: DOC }] } });
    expect(s.calls.find((c) => c[0] === 'convert')?.[1]).toMatch(/^\/tmp\/cc-import\/\d+\/parts\.lbr$/);
    expect(await s.request('symbol.convert', { name: 'x.bad', bytes: b('?') })).toMatchObject({ ok: false, error: { code: 'unreadable', message: 'no reader takes this file' } });
    expect([...s.eng.files.keys()].filter((p) => p.startsWith('/tmp/'))).toEqual([]);
    const pcb = engine({ frame: 'pcb' });
    expect(await pcb.request('symbol.convert', { name: 'parts.lbr', bytes: b('<eagle/>') })).toMatchObject({ ok: false, error: { code: 'unsupported' } });
  });

  it('in a sch frame: symbol.forEditor, symbol.push (relinked and not) and lib.update with its event', async () => {
    const s = engine({ frame: 'sch' });
    expect(await s.request('symbol.forEditor', { uuid: SYM, sheetPath: '/' })).toMatchObject({ ok: false, error: { code: 'not_ready' } });
    expect(await s.request('project.open', { name: 'x', files: [{ path: 'card.kicad_sch', bytes: b('(kicad_sch)') }] })).toMatchObject({ ok: true });
    expect(await s.request('symbol.forEditor', { uuid: SYM, sheetPath: '/' })).toMatchObject({ ok: true, result: { name: 'OPAMP2', libId: 'Amplifier:OPAMP2', text: DOC } });
    expect(await s.request('symbol.forEditor', { uuid: P1, sheetPath: '/' })).toMatchObject({ ok: false, error: { code: 'not_found', message: P1 } });
    const push = { uuid: SYM, sheetPath: '/', text: DOC, name: 'OPAMP2', libId: '' };
    expect(await s.request('symbol.push', push)).toMatchObject({ ok: true, result: { uuid: SYM, libId: 'Amplifier:OPAMP2' } });
    expect(await s.request('symbol.push', { ...push, libId: 'card_parts:OPAMP2' })).toMatchObject({ ok: true, result: { libId: 'card_parts:OPAMP2' } });
    const sent = s.calls.filter((c) => c[0] === 'push').map((c) => c[1] as Record<string, string>);
    expect(sent[0]).toMatchObject(push);
    expect(sent[0].token).toMatch(/^t[0-9a-f]{24}$/);
    expect(await s.request('lib.update', { lib: 'card_parts', names: ['OPAMP2'] })).toMatchObject({ ok: true, result: { updated: 4, missing: [] } });
    expect(s.calls.find((c) => c[0] === 'update')?.[1]).toEqual(['symbol', 'card_parts', ['OPAMP2']]);
  });
});

describe('the simulator: the sim ops, ev.sim and the held Simulator (island v0.2.3-cc23)', () => {
  const started: Array<{ close: () => void }> = [];
  afterEach(() => { for (const r of started.splice(0)) r.close(); });
  const OPEN_SCH = { name: 'x', files: [{ path: 'rc.kicad_sch', bytes: b('(kicad_sch)') }] };
  const OPTS = { voltages: true, currents: true, dissipations: false, events: false };
  const U1 = 'ca2704bd-cd2e-427d-8825-1d89e09f5ad7';
  const NETLIST = '.title rc\nV1 in 0 PULSE( 0 5 0 1n 1n 10m 20m )\nR1 in out 1k\nC1 out 0 1u\n.tran 1u 5m\n.end\n';
  const TRAN = { kind: 'tran', step: '1u', stop: '5m' };
  const sheet = (o: Record<string, unknown> = {}) => ({
    uuid: U1, sheetPath: '/', ref: 'V1', enabled: true, source: 'inferred', device: 'V', type: 'V', typeName: 'DC', file: null,
    pins: [{ symbolPin: '1', modelPin: '+' }, { symbolPin: '2', modelPin: '-' }], params: [{ name: 'dc', value: '5', default: '0', unit: 'V', given: true }], problems: [], ...o,
  });
  type Notice = Parameters<Parameters<NonNullable<Parameters<typeof startResponder>[0]['sim']>['listen']>[0]>[0];
  type RunPlan = { acceptMs?: number; endMs?: number; error?: string; kind?: string; plots?: unknown[]; op?: unknown; never?: boolean; neverEnd?: boolean };

  /**
   * A schematic engine with the simulator's exports and a service stand-in:
   * kicadSimRun accepts the run `acceptMs` after the call (accepted.json),
   * then writes result.json and the record `endMs` later, as the plan for the
   * next run says (the record alone, with its error, when the plan says
   * `never` accepted). kicadSimStop ends the live run as stopped.
   */
  function simulator(opts: { frame?: 'sch' | 'pcb'; service?: boolean; exports?: boolean } = {}) {
    const { page, parent } = fakePage(`?frame=${opts.frame ?? 'sch'}&theme=day`);
    let listener: ((n: Notice) => void) | null = null;
    const vecs = new Map<string, { real?: Float64Array; comp?: Float64Array }>();
    const service = {
      request: vi.fn(async (req: { kind: string; name?: string }) => {
        const v = req.name != null ? vecs.get(req.name) : undefined;
        return v == null ? { found: false } : { found: true, real: v.real ?? null, comp: v.comp ?? null };
      }),
      release: vi.fn(() => true),
      live: () => true,
      listen: (fn: (n: Notice) => void) => { listener = fn; return () => { listener = null; }; },
    };
    const r = startResponder({ parentOrigin: PARENT, page, sim: opts.service === false ? null : service });
    started.push(r);
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    const mod = eng.Module as Record<string, unknown>;
    const state = { sheet: sheet() as Record<string, unknown>, depth: 0, plans: [] as RunPlan[], runs: [] as Array<Record<string, unknown>>, stops: 0, live: null as null | { dir: string; run: number; end: (error: string) => void } };
    const queue = { until: 0 };
    const write = (path: string, v: unknown) => eng.win.FS!.writeFile(path, JSON.stringify(v));
    if (opts.exports !== false) {
      mod.kicadCollabBusy = () => Date.now() < queue.until;
      mod.kicadCollabTestUndoDepth = () => state.depth;
      mod.kicadSimModelCatalog = vi.fn((json: string) => {
        const a = JSON.parse(json) as { type?: string };
        if (a.type === undefined) return JSON.stringify({ devices: [{ device: 'V', description: 'Voltage Source', types: [{ type: 'V.PULSE', name: 'PULSE', description: 'Pulse' }] }] });
        if (a.type !== 'R') return '';
        return JSON.stringify({ type: 'R', device: 'R', name: '', description: 'Ideal', pins: [{ name: '+', symbolPinHint: '1' }, { name: '-', symbolPinHint: '2' }], params: [{ name: 'r', unit: 'Ω', default: '', category: 'principal', description: 'Resistance', kind: 'instance', tuner: true }] });
      });
      mod.kicadSimModelGet = vi.fn((json: string) => (JSON.parse(json).uuid === U1 ? JSON.stringify(state.sheet) : ''));
      mod.kicadSimModelSet = vi.fn((json: string) => {
        const a = JSON.parse(json) as { model: { source: string; type: string } | null };
        if (a.model != null && a.model.type === 'V.BAD') return false;
        queue.until = Date.now() + 10;
        setTimeout(() => {
          state.sheet = a.model == null ? sheet() : sheet({ source: 'builtin', type: a.model.type });
          state.depth += 1;
        }, 10);
        return true;
      });
      mod.kicadSimFileRead = vi.fn(() => JSON.stringify({ kind: 'spice', models: [{ name: 'Q2N3904', kind: 'model', type: 'NPN.GUMMELPOON', pins: ['C', 'B', 'E'] }], problems: [] }));
      mod.kicadSimNetlist = vi.fn(async (json: string) => (state.live != null ? '' : JSON.stringify({ netlist: NETLIST.replace('.tran 1u 5m', JSON.parse(json).command), problems: [], directive: '.tran 1u 5m' })));
      mod.kicadSimRun = vi.fn((json: string) => {
        const a = JSON.parse(json) as { run: number; dir: string };
        state.runs.push(a);
        if (state.live != null) return false;
        const plan = state.plans.shift() ?? {};
        let ended = false;
        const end = (error: string) => {
          if (ended) return;
          ended = true;
          state.live = null;
          if (error === '' || error === 'stopped' || error === 'sim_failed') {
            write(`${a.dir}/result.json`, { run: a.run, kind: plan.kind ?? 'tran', ended: error === '' ? 'done' : error === 'stopped' ? 'stopped' : 'failed', depth: state.depth,
              plots: plan.plots ?? [{ name: 'tran1', x: 'time', vectors: [{ name: 'time', signal: 'time', trace: 'other', complex: false, length: 3 }, { name: 'v(out)', signal: 'V(out)', trace: 'voltage', complex: false, length: 3 }] }],
              op: plan.op ?? null, console: ['Circuit: rc'], problems: [] });
          }
          write(`${a.dir}/.cc-sim.json`, { run: a.run, error, message: error === 'circuit' ? 'the netlist could not be made' : '', lines: [], problems: error === 'circuit' ? [{ code: 'model_error', severity: 'error', ref: 'Q1', text: 'Q1 has no model' }] : [] });
        };
        state.live = { dir: a.dir, run: a.run, end };
        if (plan.never) { setTimeout(() => end(plan.error ?? 'circuit'), plan.acceptMs ?? 5); return true; }
        setTimeout(() => {
          if (ended) return;
          write(`${a.dir}/accepted.json`, { run: a.run, plot: 'tran1', problems: [] });
          if (!plan.neverEnd) setTimeout(() => end(plan.error ?? ''), plan.endMs ?? 20);
        }, plan.acceptMs ?? 5);
        return true;
      });
      mod.kicadSimStop = vi.fn(() => {
        state.stops += 1;
        if (state.live == null) return false;
        const live = state.live;
        setTimeout(() => live.end('stopped'), 5);
        return true;
      });
      mod.kicadSimOpOnSheet = vi.fn(() => true);
      mod.kicadHostActions = () => undefined;
    }
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    let id = 0;
    const send = (op: string, args?: unknown) => { const n = ++id; port.postMessage(args === undefined ? { id: n, op } : { id: n, op, args }); return n; };
    const answer = async (n: number, tries = 400) => { for (let i = 0; i < tries && !got.some((m) => m.id === n); i++) await settle(5); return got.find((m) => m.id === n); };
    const request = async (op: string, args?: unknown) => answer(send(op, args));
    const sims = () => got.filter((m) => m.type === 'ev.sim');
    const waitSim = async (phase: string) => { for (let i = 0; i < 400 && !sims().some((m) => m.phase === phase); i++) await settle(5); };
    const notify = (n: Notice) => listener?.(n);
    return { eng, got, mod, state, service, send, answer, request, sims, waitSim, notify, vecs, slots: eng.win as unknown as { kicadHostAction?: { onRequest?: (j: unknown) => boolean } }, page };
  }

  it('lists simModel and sim in a sch frame only, sim only with the service the island serves', async () => {
    const full = simulator();
    await settle();
    const caps = full.got.find((m) => m.type === 'ev.ready')?.caps as string[];
    expect(caps).toEqual(expect.arrayContaining(['sim', 'simModel']));
    expect(caps).toEqual([...caps].sort());
    const noService = simulator({ service: false });
    await settle();
    const caps2 = noService.got.find((m) => m.type === 'ev.ready')?.caps as string[];
    expect(caps2).toContain('simModel');
    expect(caps2).not.toContain('sim');
    expect(await noService.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    expect(await noService.request('sim.run', { analysis: { kind: 'op' }, options: OPTS, overrides: [] })).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'ngspice_service.wasm' } });
    expect(await noService.request('sim.catalog')).toMatchObject({ ok: true });
    const board = simulator({ frame: 'pcb' });
    await settle();
    const caps3 = board.got.find((m) => m.type === 'ev.ready')?.caps as string[];
    expect(caps3).not.toContain('sim');
    expect(caps3).not.toContain('simModel');
    for (const [op, args] of [['sim.catalog', {}], ['sim.netlist', { analysis: { kind: 'op' }, options: OPTS }], ['sim.stop', {}], ['sim.release', {}]] as const) {
      expect(await board.request(op, args)).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'the simulator runs in a sch frame' } });
    }
    const old = simulator({ exports: false });
    await settle();
    expect(old.got.find((m) => m.type === 'ev.ready')?.caps).not.toContain('simModel');
  });

  it('refuses before an open, and a bad shape at once', async () => {
    const s = simulator();
    expect(await s.request('sim.catalog')).toMatchObject({ ok: false, error: { code: 'not_ready' } });
    expect(await s.request('sim.run', { analysis: { kind: 'op' }, options: OPTS, overrides: [] })).toMatchObject({ ok: false, error: { code: 'not_ready' } });
    expect(await s.request('sim.run', { analysis: { kind: 'op', x: 1 }, options: OPTS, overrides: [] })).toMatchObject({ ok: false, error: { code: 'bad_args' } });
    expect(await s.request('sim.stop', { x: 1 })).toMatchObject({ ok: false, error: { code: 'bad_args' } });
  });

  it('a run: the island\'s line, answered at its acceptance, running then its progress, one end, its result, its folder removed', async () => {
    const s = simulator();
    expect(await s.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    s.state.plans.push({ acceptMs: 10, endMs: 400 });
    const answer = await s.request('sim.run', { analysis: TRAN, options: OPTS, overrides: [{ ref: 'R1', value: '2k' }] }) as { ok: boolean; result: Record<string, unknown> };
    expect(answer).toMatchObject({ ok: true, result: { run: 1, problems: [] } });
    expect(Object.keys(answer.result).sort()).toEqual(['problems', 'run']);
    expect(s.state.runs).toEqual([{ run: 1, dir: '/tmp/cc-sim/1', command: '.tran 1u 5m', options: OPTS, overrides: [{ ref: 'R1', value: '2k' }], fftOf: null }]);
    s.notify({ type: 'event', evt: { kind: 'stat', lines: ['Source Deck', 'tran: 40.0%'] } });
    s.notify({ type: 'event', evt: { kind: 'stat', lines: ['tran: 50.0%'] } });
    await s.waitSim('done');
    expect(s.sims()).toEqual([{ type: 'ev.sim', run: 1, phase: 'running' }, { type: 'ev.sim', run: 1, phase: 'running', percent: 50 }, { type: 'ev.sim', run: 1, phase: 'done' }]);
    const result = await s.request('sim.result', { run: 1 }) as { result: { run: number; kind: string; plots: unknown[] } };
    expect(result).toMatchObject({ ok: true, result: { run: 1, kind: 'tran', ended: 'done' } });
    expect([...s.eng.files.keys()].filter((p) => p.startsWith('/tmp/cc-sim/'))).toEqual([]);
  });

  it('ev.sim loading while the service loads, its percent at most every 250 ms, before the run is accepted', async () => {
    const s = simulator();
    expect(await s.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    s.state.plans.push({ acceptMs: 60, endMs: 10 });
    const n = s.send('sim.run', { analysis: { kind: 'op' }, options: OPTS, overrides: [] });
    await settle(10);
    s.notify({ type: 'progress', loaded: 1_000_000, total: 4_000_000 });
    s.notify({ type: 'progress', loaded: 2_000_000, total: 4_000_000 });
    expect(await s.answer(n)).toMatchObject({ ok: true });
    await s.waitSim('done');
    expect(s.sims().map((m) => [m.phase, m.percent])).toEqual([['loading', 25], ['running', undefined], ['done', undefined]]);
  });

  it('one run at a time: a second run, a netlist and vectors answer busy while one is live', async () => {
    const s = simulator();
    expect(await s.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    s.state.plans.push({ neverEnd: true });
    expect(await s.request('sim.run', { analysis: { kind: 'op' }, options: OPTS, overrides: [] })).toMatchObject({ ok: true });
    expect(await s.request('sim.run', { analysis: { kind: 'op' }, options: OPTS, overrides: [] })).toMatchObject({ ok: false, error: { code: 'busy' } });
    expect(await s.request('sim.netlist', { analysis: { kind: 'op' }, options: OPTS })).toMatchObject({ ok: false, error: { code: 'busy' } });
    expect(await s.request('sim.result', { run: 1 })).toMatchObject({ ok: false, error: { code: 'busy' } });
    expect(await s.request('sim.release')).toMatchObject({ ok: false, error: { code: 'busy' } });
    expect(s.service.release).not.toHaveBeenCalled();
  });

  it('sim.stop is answered outside the queue, ahead of a run still waiting for its acceptance, and the run ends stopped', async () => {
    const s = simulator();
    expect(await s.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    s.state.plans.push({ acceptMs: 150, endMs: 10_000 });
    const run = s.send('sim.run', { analysis: TRAN, options: OPTS, overrides: [] });
    await settle(20);
    const stop = s.send('sim.stop');
    expect(await s.answer(stop, 20)).toMatchObject({ ok: true, result: {} });
    expect(s.got.some((m) => m.id === run)).toBe(false);
    expect(s.state.stops).toBe(1);
    expect(await s.answer(run)).toMatchObject({ ok: false, error: { code: 'stopped' } });
    await s.waitSim('stopped');
    expect(s.sims().at(-1)).toEqual({ type: 'ev.sim', run: 1, phase: 'stopped' });
    // With no run live, Stop is answered {} and stops nothing.
    expect(await s.request('sim.stop')).toMatchObject({ ok: true, result: {} });
  });

  it('a run that ends before its acceptance answers its record\'s error and still sends its one end', async () => {
    const s = simulator();
    expect(await s.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    s.state.plans.push({ never: true, error: 'circuit' });
    expect(await s.request('sim.run', { analysis: { kind: 'op' }, options: OPTS, overrides: [] })).toMatchObject({ ok: false, error: { code: 'circuit', message: 'Q1 has no model' } });
    await s.waitSim('failed');
    expect(s.sims()).toEqual([{ type: 'ev.sim', run: 1, phase: 'failed', code: 'circuit' }]);
  });

  it('not_applied when the run is neither accepted nor ended in time; the engine refusing it too', async () => {
    const s = simulator();
    expect(await s.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    const was = timing.simAcceptMs;
    timing.simAcceptMs = 60;
    try {
      s.state.plans.push({ acceptMs: 100_000 });
      expect(await s.request('sim.run', { analysis: { kind: 'op' }, options: OPTS, overrides: [] })).toMatchObject({ ok: false, error: { code: 'not_applied' } });
    } finally { timing.simAcceptMs = was; }
    // The island stopped the run it gave up on: its record ends it.
    expect(s.state.stops).toBe(1);
    await s.waitSim('stopped');
    expect(s.sims()).toEqual([{ type: 'ev.sim', run: 1, phase: 'stopped' }]);
    (s.mod.kicadSimRun as ReturnType<typeof vi.fn>).mockImplementationOnce(() => false);
    expect(await s.request('sim.run', { analysis: { kind: 'op' }, options: OPTS, overrides: [] })).toMatchObject({ ok: false, error: { code: 'not_applied' } });
  });

  it('names the netlist does not hold are refused after one fresh read; a netlist answers its text, problems and directive', async () => {
    const s = simulator();
    expect(await s.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    expect(await s.request('sim.run', { analysis: { kind: 'dc', source: 'V9', start: '0', stop: '1', step: '0.1' }, options: OPTS, overrides: [] })).toMatchObject({ ok: false, error: { code: 'bad_args', message: 'the netlist names no V9' } });
    expect(s.state.runs).toEqual([]);
    const net = await s.request('sim.netlist', { analysis: { kind: 'dc', source: 'V1', start: '0', stop: '1', step: '0.1' }, options: OPTS }) as { result: Record<string, unknown> };
    expect(net).toMatchObject({ ok: true, result: { problems: [], directive: '.tran 1u 5m' } });
    expect(String(net.result.netlist)).toContain('.dc V1 0 1 0.1');
    expect((s.mod.kicadSimNetlist as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0]).toBe(JSON.stringify({ command: '.dc V1 0 1 0.1', options: OPTS }));
  });

  it('only the latest run of a kind is kept; an FFT reads the latest transient in its own spelling', async () => {
    const s = simulator();
    expect(await s.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    for (let i = 0; i < 2; i++) {
      expect(await s.request('sim.run', { analysis: TRAN, options: OPTS, overrides: [] })).toMatchObject({ ok: true });
      await s.waitSim('done');
      for (let k = 0; k < 100 && s.sims().filter((m) => m.phase === 'done').length <= i; k++) await settle(5);
    }
    expect(await s.request('sim.result', { run: 1 })).toMatchObject({ ok: false, error: { code: 'no_simulation' } });
    expect(await s.request('sim.result', { run: 2 })).toMatchObject({ ok: true });
    expect(await s.request('sim.run', { analysis: { kind: 'fft', of: 1, signals: ['v(out)'] }, options: OPTS, overrides: [] })).toMatchObject({ ok: false, error: { code: 'no_simulation' } });
    expect(await s.request('sim.run', { analysis: { kind: 'fft', of: 2, signals: ['v(nowhere)'] }, options: OPTS, overrides: [] })).toMatchObject({ ok: false, error: { code: 'bad_args' } });
    s.state.plans.push({ kind: 'fft', plots: [{ name: 'spec1', x: 'frequency', vectors: [{ name: 'frequency', signal: 'frequency', trace: 'other', complex: false, length: 2 }, { name: 'v(out)', signal: 'V(out)', trace: 'voltage', complex: true, length: 2 }] }] });
    expect(await s.request('sim.run', { analysis: { kind: 'fft', of: 2, signals: ['V(OUT)'], window: 'hanning' }, options: OPTS, overrides: [] })).toMatchObject({ ok: true, result: { run: 3 } });
    expect(s.state.runs.at(-1)).toMatchObject({ run: 3, command: 'set specwindow=hanning\nlinearize V(out)\nfft V(out)', fftOf: 2 });
  });

  it('sim.vectors reads the service directly by plot and name, splits a complex vector, transfers fresh arrays, and knows a released service', async () => {
    const s = simulator();
    expect(await s.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    s.state.plans.push({ kind: 'ac', plots: [{ name: 'ac1', x: 'frequency', vectors: [{ name: 'frequency', signal: 'frequency', trace: 'other', complex: true, length: 2 }, { name: 'v(out)', signal: 'V(out)', trace: 'voltage', complex: true, length: 2 }] }] });
    expect(await s.request('sim.run', { analysis: { kind: 'ac', scale: 'dec', points: 10, fStart: '1', fStop: '1meg' }, options: OPTS, overrides: [] })).toMatchObject({ ok: true });
    await s.waitSim('done');
    s.vecs.set('ac1.v(out)', { comp: new Float64Array([1, 2, 3, 4]) });
    s.vecs.set('ac1.frequency', { comp: new Float64Array([10, 0, 100, 0]) });
    const got = await s.request('sim.vectors', { run: 1, names: ['v(out)', 'frequency'] }) as { ok: boolean; result: { vectors: Array<{ name: string; real: Float64Array; imag: Float64Array | null }> } };
    expect(got.ok).toBe(true);
    expect(got.result.vectors.map((v) => [v.name, [...v.real], v.imag == null ? null : [...v.imag]])).toEqual([['v(out)', [1, 3], [2, 4]], ['frequency', [10, 100], [0, 0]]]);
    expect(s.service.request).toHaveBeenCalledWith({ kind: 'get_vec_info', name: 'ac1.v(out)' });
    expect(await s.request('sim.vectors', { run: 1, names: ['v(nowhere)'] })).toMatchObject({ ok: false, error: { code: 'bad_args' } });
    expect(await s.request('sim.vectors', { run: 9, names: ['v(out)'] })).toMatchObject({ ok: false, error: { code: 'no_simulation' } });
    expect(await s.request('sim.release')).toMatchObject({ ok: true, result: {} });
    expect(s.service.release).toHaveBeenCalledTimes(1);
    s.notify({ type: 'released' });
    expect(await s.request('sim.vectors', { run: 1, names: ['v(out)'] })).toMatchObject({ ok: false, error: { code: 'no_simulation' } });
  });

  it('a service that dies mid run ends it failed with service_failed', async () => {
    const s = simulator();
    expect(await s.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    s.state.plans.push({ endMs: 60, error: 'sim_failed' });
    expect(await s.request('sim.run', { analysis: TRAN, options: OPTS, overrides: [] })).toMatchObject({ ok: true });
    s.notify({ type: 'died', why: 'ngspice_service crashed: out of memory' });
    await s.waitSim('failed');
    expect(s.sims().at(-1)).toEqual({ type: 'ev.sim', run: 1, phase: 'failed', code: 'service_failed' });
  });

  it('the island ends a run whose service died and whose record never came', async () => {
    const s = simulator();
    expect(await s.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    const was = timing.simDeathMs;
    timing.simDeathMs = 30;
    try {
      s.state.plans.push({ neverEnd: true });
      expect(await s.request('sim.run', { analysis: TRAN, options: OPTS, overrides: [] })).toMatchObject({ ok: true });
      s.notify({ type: 'died', why: 'gone' });
      await s.waitSim('failed');
      expect(s.state.stops).toBe(1);
      expect(s.sims().at(-1)).toEqual({ type: 'ev.sim', run: 1, phase: 'failed', code: 'service_failed' });
    } finally { timing.simDeathMs = was; }
  });

  it('the model ops: the catalog, a symbol\'s model, a set read back as one edit, model_invalid, not_found, a model file', async () => {
    const s = simulator();
    expect(await s.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    expect(await s.request('sim.catalog')).toMatchObject({ ok: true, result: { devices: [{ device: 'V' }] } });
    expect(await s.request('sim.catalog', { type: 'R' })).toMatchObject({ ok: true, result: { type: 'R', params: [{ name: 'r', tuner: true }] } });
    expect(await s.request('sim.catalog', { type: 'X' })).toMatchObject({ ok: false, error: { code: 'bad_args' } });
    expect(await s.request('sim.model.get', { uuid: U1, sheetPath: '/' })).toMatchObject({ ok: true, result: { ref: 'V1', source: 'inferred' } });
    expect(await s.request('sim.model.get', { uuid: '11111111-1111-4111-8111-111111111111', sheetPath: '/' })).toMatchObject({ ok: false, error: { code: 'not_found' } });
    const set = await s.request('sim.model.set', { uuid: U1, sheetPath: '/', model: { source: 'builtin', type: 'V.PULSE', params: { y2: '5' }, pins: [] } });
    expect(set).toMatchObject({ ok: true, result: { source: 'builtin', type: 'V.PULSE' } });
    expect(s.state.depth).toBe(1);
    expect(await s.request('sim.model.set', { uuid: U1, sheetPath: '/', model: { source: 'builtin', type: 'V.BAD', params: {}, pins: [] } })).toMatchObject({ ok: false, error: { code: 'model_invalid' } });
    expect(await s.request('sim.model.set', { uuid: U1, sheetPath: `/${U1}/`, model: null })).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(await s.request('sim.file', { path: 'models/bjt.lib' })).toMatchObject({ ok: true, result: { kind: 'spice', models: [{ name: 'Q2N3904' }] } });
    expect(await s.request('sim.opOnSheet', { voltages: true, currents: false })).toMatchObject({ ok: true, result: {} });
    expect(s.mod.kicadSimOpOnSheet).toHaveBeenCalledWith(JSON.stringify({ voltages: true, currents: false }));
  });

  it('holds KiCad\'s Simulator under sim in a sch frame: ev.held, no window', async () => {
    const s = simulator();
    await settle();
    expect(await s.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    expect(s.slots.kicadHostAction?.onRequest?.(JSON.stringify({ action: 'eeschema.EditorControl.showSimulator' }))).toBe(true);
    await settle();
    expect(s.got.filter((m) => m.type === 'ev.held')).toEqual([{ type: 'ev.held', action: 'eeschema.EditorControl.showSimulator' }]);
    const noService = simulator({ service: false });
    await settle();
    expect(await noService.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    expect(noService.slots.kicadHostAction?.onRequest?.(JSON.stringify({ action: 'eeschema.EditorControl.showSimulator' }))).toBe(false);
  });
});

describe('outputs: project.export and board.rules (island v0.2.3-cc23)', () => {
  const started: Array<{ close: () => void }> = [];
  afterEach(() => { for (const r of started.splice(0)) r.close(); });
  const OPEN_PCB = { name: 'x', files: [{ path: 'card.kicad_pcb', bytes: b('(kicad_pcb)') }] };
  const OPEN_SCH = { name: 'x', files: [{ path: 'card.kicad_sch', bytes: b('(kicad_sch)') }] };
  const A = 'bbbbbbbb-0000-4000-8000-000000000001';
  const B = 'bbbbbbbb-0000-4000-8000-000000000002';
  const POS = { job: 'pcb_export_pos', settings: { format: 'csv', units: 'mm' } };
  const rule = (o: Record<string, unknown> = {}) => ({
    constraint: 'clearance', unit: 'mm', min: 0.2, opt: null, max: null, verdict: '', source: 'netclass', name: 'Default',
    condition: '', layer: 'F.Cu', items: [{ uuid: A, netclass: 'Default' }, { uuid: B, netclass: 'Default' }], ...o,
  });

  /**
   * A booted engine with run 14's output exports. Each export writes `files`
   * (path relative to its folder, a trailing "/" a folder) and its record
   * `applyMs` after the call (never at -1), holding the apply queue busy until
   * then; kicadResolveRules answers `rules` (a function of its args) at once.
   */
  function engine(opts: { frame?: 'sch' | 'pcb'; exports?: boolean; applyMs?: number; refuse?: boolean; files?: Record<string, string>; done?: unknown; rules?: (a: { a: string; b: string }) => string; dialogDuring?: boolean } = {}) {
    const { page, parent } = fakePage(`?frame=${opts.frame ?? 'pcb'}&theme=day`);
    const r = startResponder({ parentOrigin: PARENT, page });
    started.push(r);
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    const queue = { until: 0, hold: false };
    const state = { depth: 0, calls: [] as Array<Record<string, unknown>> };
    const mod = eng.Module as Record<string, unknown>;
    const exportFn = (json: string): boolean => {
      const a = JSON.parse(json) as { dir: string };
      state.calls.push(a);
      if (opts.refuse) return false;
      if (opts.dialogDuring) {
        const m = eng.showModal({ id: 'd1', title: 'Save Changes?', x: 10, y: 10, w: 200, h: 100, buttons: [{ label: 'Save' }, { label: 'Cancel', on: () => eng.hideModal(m) }] });
      }
      const ms = opts.applyMs ?? 5;
      if (ms < 0) { queue.hold = true; return true; }
      queue.until = Date.now() + ms;
      setTimeout(() => {
        const FS = eng.win.FS!;
        FS.mkdirTree(a.dir);
        for (const [path, text] of Object.entries(opts.files ?? { 'card-pos.csv': 'Ref,Val\n' })) {
          if (path.endsWith('/')) FS.mkdirTree(`${a.dir}/${path.slice(0, -1)}`);
          else { FS.mkdirTree(`${a.dir}/${path}`.slice(0, `${a.dir}/${path}`.lastIndexOf('/'))); FS.writeFile(`${a.dir}/${path}`, text); }
        }
        FS.writeFile(`${a.dir}/.cc-export.json`, JSON.stringify(opts.done ?? { code: 0, lines: [{ severity: 'action', text: `Wrote '${a.dir}/card-pos.csv'.` }, { severity: 'warning', text: `A warning about '${ROOT}/card.kicad_pcb'` }], dropped: [] }));
      }, ms);
      return true;
    };
    if (opts.exports !== false) {
      mod.kicadCollabBusy = () => queue.hold || Date.now() < queue.until || eng.modals.length > 0;
      mod.kicadCollabTestUndoDepth = () => state.depth;
      mod.kicadExportBoardOutput = vi.fn(exportFn);
      mod.kicadExportSchematicOutput = vi.fn(exportFn);
      mod.kicadResolveRules = vi.fn((json: string) => {
        const a = JSON.parse(json) as { a: string; b: string };
        state.calls.push({ rules: a });
        return opts.rules ? opts.rules(a) : JSON.stringify({ rules: [rule()], notes: ['A note.'], error: '' });
      });
    }
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    let id = 0;
    const send = (op: string, args?: unknown): number => {
      const n = ++id;
      port.postMessage(args === undefined ? { id: n, op } : { id: n, op, args });
      return n;
    };
    const answer = async (n: number) => {
      for (let i = 0; i < 400 && !got.some((m) => m.id === n); i++) await settle(5);
      return got.find((m) => m.id === n);
    };
    const request = (op: string, args?: unknown) => answer(send(op, args));
    const runPaths = () => [...eng.files.keys(), ...eng.dirs].filter((p) => p.startsWith('/tmp/cc-out/'));
    return { eng, got, state, send, answer, request, runPaths, queue };
  }

  it('lists export by the frame\'s own kind\'s export and rules in either document frame, none on an older engine, and both ops in ops.json', async () => {
    for (const frame of ['pcb', 'sch'] as const) {
      const s = engine({ frame });
      await settle();
      const caps = s.got.find((m) => m.type === 'ev.ready')?.caps as string[];
      expect(caps).toEqual(expect.arrayContaining(['export', 'rules']));
      expect(caps).toEqual([...caps].sort());
    }
    // A pcb frame on an engine with only the schematic export lists no export.
    const half = engine();
    delete (half.eng.Module as Record<string, unknown>).kicadExportBoardOutput;
    const { page, parent } = fakePage('?frame=pcb&theme=day');
    const r = startResponder({ parentOrigin: PARENT, page });
    started.push(r);
    const c = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    r.engineReady(half.eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    await settle();
    expect(c.got.find((m) => m.type === 'ev.ready')?.caps).not.toContain('export');
    const old = engine({ exports: false });
    await settle();
    const caps = old.got.find((m) => m.type === 'ev.ready')?.caps as string[];
    expect(caps).not.toContain('export');
    expect(caps).not.toContain('rules');
    expect(await old.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    expect(await old.request('project.export', POS)).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'kicadExportBoardOutput' } });
    expect(await old.request('board.rules', { a: A })).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'kicadResolveRules' } });
    const ops = (await import('./ops.json')).default as string[];
    expect(ops).toEqual(expect.arrayContaining(['project.export', 'board.rules']));
  });

  it('exports into a fresh folder under /tmp/cc-out/, answers every file by its relative path with the notes and dropped keys, and removes the folder', async () => {
    const files = { 'card-pos.csv': 'Ref,Val\n', 'devices/r.txt': 'R', 'devices/c.txt': 'C', 'empty/': '' };
    const s = engine({ applyMs: 30, files, done: { code: 0, lines: [{ severity: 'info', text: 'Done.' }, { severity: 'warning', text: `Unknown layer in '${ROOT}/card.kicad_pcb'` }, { severity: 'error', text: `Odd thing at '/tmp/cc-out/1/card-pos.csv'` }], dropped: ['hpgl_page_size'] } });
    expect(await s.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    const t0 = Date.now();
    const answer = await s.request('project.export', { ...POS, settings: { ...POS.settings, hpgl_page_size: 'A4' } }) as { ok: boolean; result: { files: Array<{ path: string; bytes: Uint8Array }>; notes: string[]; dropped: string[] } };
    expect(Date.now() - t0).toBeGreaterThanOrEqual(25);
    expect(answer.ok).toBe(true);
    expect(Object.keys(answer.result).sort()).toEqual(['dropped', 'files', 'notes']);
    expect(answer.result.files.map((f) => f.path)).toEqual(['card-pos.csv', 'devices/c.txt', 'devices/r.txt']);
    expect(new TextDecoder().decode(answer.result.files[0].bytes)).toBe('Ref,Val\n');
    expect(answer.result.notes).toEqual(["Unknown layer in 'card.kicad_pcb'", "Odd thing at 'card-pos.csv'"]);
    expect(answer.result.dropped).toEqual(['hpgl_page_size']);
    expect(s.state.calls).toEqual([{ run: 1, dir: '/tmp/cc-out/1', job: 'pcb_export_pos', settings: { format: 'csv', units: 'mm', hpgl_page_size: 'A4' } }]);
    expect(s.runPaths()).toEqual([]);
    // The next run takes the next folder; a schematic job in a sch frame carries its pages.
    const sch = engine({ frame: 'sch' });
    expect(await sch.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    expect(await sch.request('project.export', { job: 'sch_export_plot_pdf', settings: {}, pages: ['2'] })).toMatchObject({ ok: true });
    expect(await sch.request('project.export', { job: 'cc_symbols', settings: {} })).toMatchObject({ ok: true });
    expect(sch.state.calls).toEqual([
      { run: 1, dir: '/tmp/cc-out/1', job: 'sch_export_plot_pdf', settings: {}, pages: ['2'] },
      { run: 2, dir: '/tmp/cc-out/2', job: 'cc_symbols', settings: {} },
    ]);
  });

  it('refuses whole, before any effect, in order: the args, the face, the engine, the document, busy', async () => {
    const s = engine();
    for (const args of [undefined, {}, { job: 'pcb_export_pos' }, { settings: {} }, { ...POS, extra: 1 }, { ...POS, job: 'pcb_export_hpgl' },
      { ...POS, settings: { x: { y: 1 } } }, { ...POS, settings: { x: null } }, { ...POS, settings: { x: Infinity } }, { ...POS, settings: { x: [1] } },
      { ...POS, settings: { x: 'a'.repeat(1025) } }, { ...POS, settings: Object.fromEntries(Array.from({ length: 129 }, (_, i) => [`k${i}`, 1])) },
      { ...POS, pages: [] }, { job: 'sch_export_netlist', settings: {}, pages: ['1'] }, { job: 'sch_export_plot_pdf', settings: {}, pages: [''] }]) {
      expect(await s.request('project.export', args)).toMatchObject({ ok: false, error: { code: 'bad_args', message: 'project.export' } });
    }
    expect(await s.request('project.export', { job: 'sch_export_bom', settings: {} })).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'a schematic output runs in a sch frame' } });
    expect(await s.request('project.export', POS)).toMatchObject({ ok: false, error: { code: 'not_ready', message: 'project.export' } });
    expect(await s.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    s.eng.dialogs.push({ typeName: 'wxDialog', visible: true });
    expect(await s.request('project.export', POS)).toMatchObject({ ok: false, error: { code: 'busy', message: 'project.export' } });
    s.eng.dialogs.length = 0;
    expect(s.state.calls).toEqual([]);
    const sch = engine({ frame: 'sch' });
    expect(await sch.request('project.export', POS)).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'a board output runs in a pcb frame' } });
    // A symedit frame opens symbols, not documents.
    const sym = engine({ frame: 'symedit' as 'sch' });
    expect(await sym.request('project.export', POS)).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'a symbol editor opens symbols, not documents' } });
    expect(await sym.request('board.rules', { a: A })).toMatchObject({ ok: false, error: { code: 'unsupported' } });
    // Before ev.ready there is no engine at all.
    const { page, parent } = fakePage('?frame=pcb&theme=day');
    const early = startResponder({ parentOrigin: PARENT, page });
    started.push(early);
    const c = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    c.port.postMessage({ id: 1, op: 'project.export', args: POS });
    for (let i = 0; i < 50 && !c.got.some((m) => m.id === 1); i++) await settle(5);
    expect(c.got.find((m) => m.id === 1)).toMatchObject({ ok: false, error: { code: 'not_ready' } });
  });

  it('answers bad_args when the engine refuses the settings, not_applied past its time with the folder removed, island_error for a dialog met', async () => {
    const refused = engine({ refuse: true });
    expect(await refused.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    expect(await refused.request('project.export', POS)).toMatchObject({ ok: false, error: { code: 'bad_args', message: 'the engine refused the settings' } });
    expect(refused.runPaths()).toEqual([]);
    const stuck = engine({ applyMs: -1 });
    stuck.queue.hold = false;
    expect(await stuck.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    const saved = timing.exportMs;
    timing.exportMs = 60;
    try {
      expect(await stuck.request('project.export', POS)).toMatchObject({ ok: false, error: { code: 'not_applied', message: 'project.export' } });
    } finally { timing.exportMs = saved; }
    expect(stuck.runPaths()).toEqual([]);
    const dialog = engine({ dialogDuring: true });
    expect(await dialog.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    expect(await dialog.request('project.export', POS)).toMatchObject({ ok: false, error: { code: 'island_error', message: 'Save Changes?' } });
    expect(dialog.eng.clicks).toContain('Save Changes?:Cancel');
    expect(dialog.runPaths()).toEqual([]);
  });

  it('answers export_failed with the first error line, else the engine refusal\'s last line, else the code; no files', async () => {
    const cases: Array<[unknown, string]> = [
      [{ code: 1, lines: [{ severity: 'info', text: 'Starting.' }, { severity: 'error', text: `Unable to export '${ROOT}/card.dsn': REF** twice` }], dropped: [] }, "Unable to export 'card.dsn': REF** twice"],
      [{ code: -1, lines: [{ severity: 'info', text: `Successfully exported VRML to /tmp/cc-out/1/card.wrl` }, { severity: 'info', text: 'The VRML exporter wrote no board (an empty scene).' }], dropped: [] }, 'The VRML exporter wrote no board (an empty scene).'],
      [{ code: 4, lines: [{ severity: 'action', text: 'Created file.' }, { severity: 'info', text: 'Done.' }], dropped: [] }, 'the export ended with code 4'],
      [{ code: 3, lines: [], dropped: [] }, 'the export ended with code 3'],
    ];
    for (const [done, message] of cases) {
      const s = engine({ done });
      expect(await s.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
      expect(await s.request('project.export', POS)).toEqual({ id: expect.any(Number), ok: false, error: { code: 'export_failed', message } });
      expect(s.runPaths()).toEqual([]);
    }
  });

  it('answers island_error for a folder deeper than one level, or more than the protocol carries', async () => {
    const deep = engine({ files: { 'a/b/c.txt': 'x' } });
    expect(await deep.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    expect(await deep.request('project.export', POS)).toMatchObject({ ok: false, error: { code: 'island_error', message: 'the export wrote a folder inside a folder' } });
    expect(deep.runPaths()).toEqual([]);
    const many = engine({ files: Object.fromEntries(Array.from({ length: 1025 }, (_, i) => [`f${i}.txt`, 'x'])) });
    expect(await many.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    expect(await many.request('project.export', POS)).toMatchObject({ ok: false, error: { code: 'island_error', message: 'the export wrote more than the protocol carries' } });
  });

  it('board.rules answers the records and notes, not_found, rules_invalid, no_rule, and island_error for another shape', async () => {
    const s = engine();
    expect(await s.request('board.rules', { a: A })).toMatchObject({ ok: false, error: { code: 'not_ready', message: 'board.rules' } });
    expect(await s.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    for (const args of [undefined, {}, { a: A.toUpperCase() }, { a: A, b: A }, { a: A, b: '' }, { a: A, c: B }]) {
      expect(await s.request('board.rules', args)).toMatchObject({ ok: false, error: { code: 'bad_args', message: 'board.rules' } });
    }
    expect(await s.request('board.rules', { a: A, b: B })).toEqual({ id: expect.any(Number), ok: true, result: { rules: [rule()], notes: ['A note.'] } });
    expect(s.state.calls).toEqual([{ rules: { a: A, b: B } }]);
    expect(await s.request('board.rules', { a: A })).toMatchObject({ ok: true });
    expect(s.state.calls[1]).toEqual({ rules: { a: A, b: '' } });
    const answers: Array<[string, string, string]> = [
      [JSON.stringify({ rules: [], notes: [], error: 'not_found' }), 'not_found', `${A} ${B}`],
      [JSON.stringify({ rules: [], notes: [], error: 'rules_invalid' }), 'rules_invalid', 'board.rules'],
      [JSON.stringify({ rules: [], notes: [], error: '' }), 'no_rule', `${A} ${B}`],
      ['', 'island_error', 'the engine refused the rules read'],
      [JSON.stringify({ rules: [rule({ unit: 'deg' })], notes: [], error: '' }), 'island_error', 'the engine answered rules of another shape'],
    ];
    for (const [text, code, message] of answers) {
      const e = engine({ rules: () => text });
      expect(await e.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
      expect(await e.request('board.rules', { a: A, b: B })).toMatchObject({ ok: false, error: { code, message } });
    }
    const sch = engine({ frame: 'sch' });
    expect(await sch.request('board.rules', { a: A })).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'a board op runs in a pcb frame' } });
  });

  it('while a board check runs, board.rules is answered and project.export answers busy', async () => {
    const s = engine({ applyMs: 150 });
    const mod = s.eng.Module as Record<string, unknown>;
    mod.kicadCheckBoard = (json: string) => {
      const a = JSON.parse(json) as { dir: string };
      s.queue.until = Date.now() + 150;
      setTimeout(() => {
        s.eng.win.FS!.mkdirTree(a.dir);
        s.eng.win.FS!.writeFile(`${a.dir}/drc.json`, JSON.stringify({ violations: [], unconnected: [], parity: [], parityRun: 'no', filled: false, skipped: [], ignored: [], errors: 0, warnings: 0, excludedCount: 0, depth: 0 }));
        s.eng.win.FS!.writeFile(`${a.dir}/.cc-drc.json`, JSON.stringify({ code: 0, error: '', message: '', lines: [] }));
      }, 150);
      return true;
    };
    expect(await s.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    const check = s.send('board.check', { fill: false, parity: false, allTrackErrors: false });
    await settle(20);
    expect(await s.request('board.rules', { a: A })).toMatchObject({ ok: true });
    expect(await s.request('project.export', POS)).toMatchObject({ ok: false, error: { code: 'busy', message: 'project.export' } });
    expect(await s.answer(check)).toMatchObject({ id: check });
  });
});

describe('properties, numbering and rules: the nine ops (island v0.2.3-cc23)', () => {
  const started: Array<{ close: () => void }> = [];
  afterEach(() => { for (const r of started.splice(0)) r.close(); });
  const OPEN_PCB = { name: 'x', files: [{ path: 'card.kicad_pcb', bytes: b('(kicad_pcb)') }] };
  const OPEN_SCH = { name: 'x', files: [{ path: 'card.kicad_sch', bytes: b('(kicad_sch)') }] };
  const U1 = 'cccccccc-0000-4000-8000-000000000001';
  const U2 = 'cccccccc-0000-4000-8000-000000000002';
  const U3 = 'cccccccc-0000-4000-8000-000000000003';
  const row = (uuid: string, ref: string, o: Record<string, unknown> = {}) => ({
    uuid, sheetPath: '/', sheetName: 'Root', ref, unit: 1, units: 1, libId: 'Device:R', value: '10k', footprint: 'Resistor_SMD:R_0603_1608Metric',
    fields: [], inBom: true, onBoard: true, inSim: true, inPos: true, dnp: false, sheetHeld: [], overrides: [], filters: ['R_*'], pins: 2, ...o,
  });
  const fp = (uuid: string, ref: string) => ({ uuid, ref, value: '10k', libId: 'Resistor_SMD:R_0603_1608Metric', symbolPath: `/${uuid}`, side: 'front', locked: false, dnp: false, inBom: true, inPos: true, boardOnly: false, fields: [] });
  const TRACKS = { op: 'tracksVias', preview: true, filter: { tracks: true }, set: { width: 0.3 } };

  /**
   * A booted engine with run 14's properties exports. The design holds U1 and
   * U2 (and U3, a power symbol, counted); variants Lite and Pro. Each write
   * writes its report and its last file `applyMs` after the call, holding the
   * apply queue busy until then (never at -1); `done` and `report` override
   * the written files per root. An apply raises the undo depth by one.
   */
  function engine(opts: { frame?: 'sch' | 'pcb' | 'symedit'; exports?: boolean; applyMs?: number; refuse?: boolean; done?: Record<string, unknown>; report?: Record<string, unknown>; get?: () => string } = {}) {
    const { page, parent } = fakePage(`?frame=${opts.frame ?? 'sch'}&theme=day`);
    const r = startResponder({ parentOrigin: PARENT, page });
    started.push(r);
    const { port, got } = connect(page, parent.postMessage.mock.calls[0][0].nonce);
    const eng = fakeEngine();
    const queue = { until: 0, hold: false };
    const state = { depth: 0, calls: [] as Array<{ fn: string; args: Record<string, unknown> }>, variants: ['Lite', 'Pro'], section: { classes: [{ name: 'Default', clearance: 0.2 }] } as Record<string, unknown> };
    const mod = eng.Module as Record<string, unknown>;
    const writeRun = (fn: string, name: string, report: (a: Record<string, unknown>) => unknown) => vi.fn((json: string): boolean => {
      const a = JSON.parse(json) as Record<string, unknown>;
      state.calls.push({ fn, args: a });
      if (opts.refuse) return false;
      const ms = opts.applyMs ?? 5;
      if (ms < 0) { queue.hold = true; return true; }
      queue.until = Date.now() + ms;
      setTimeout(() => {
        const FS = eng.win.FS!;
        const dir = a.dir as string;
        FS.mkdirTree(dir);
        const done = (opts.done?.[name] ?? { error: '', message: '' }) as { error: string };
        if (a.preview !== true && a.dryRun !== true && done.error === '') state.depth += 1;
        FS.writeFile(`${dir}/${name}.json`, JSON.stringify(opts.report?.[name] ?? report(a)));
        FS.writeFile(`${dir}/.cc-${name}.json`, JSON.stringify(done));
      }, ms);
      return true;
    });
    if (opts.exports !== false) {
      mod.kicadCollabBusy = () => queue.hold || Date.now() < queue.until || eng.modals.length > 0;
      mod.kicadCollabTestUndoDepth = () => state.depth;
      mod.kicadSymbolsGet = vi.fn((json: string) => {
        const a = JSON.parse(json) as { variant: string; scope?: string; items?: Array<{ uuid: string; sheetPath: string }> };
        state.calls.push({ fn: 'get', args: a });
        if (opts.get) return opts.get();
        if (a.variant !== '' && !state.variants.includes(a.variant)) return '';
        const all = [row(U1, 'R1'), row(U2, 'R2', { dnp: a.variant === 'Lite', overrides: a.variant === 'Lite' ? ['dnp'] : [] })];
        const asked = a.items == null ? all : all.filter((x) => a.items!.some((i) => i.uuid === x.uuid && i.sheetPath === x.sheetPath));
        const power = a.items == null ? 1 : a.items.filter((i) => i.uuid === U3).length;
        return JSON.stringify({ variant: a.variant, variants: state.variants, rows: asked, power, truncated: false, depth: state.depth });
      });
      mod.kicadSymbolsSet = writeRun('kicadSymbolsSet', 'symbols', (a) => ({ applied: (a.changes as unknown[]).length, depth: state.depth }));
      mod.kicadSymbolsExchange = writeRun('kicadSymbolsExchange', 'exchange', (a) => ({ preview: a.preview, rows: [{ uuid: U1, sheetPath: '/', ref: 'R1', from: 'Device:R', to: (a.libId as string) || 'Device:R', status: 'changed' }], applied: 1, truncated: false, depth: state.depth }));
      mod.kicadFootprintsExchange = writeRun('kicadFootprintsExchange', 'exchange', (a) => ({ preview: a.preview, rows: [{ uuid: U1, ref: 'R1', from: 'R:A', to: 'R:B', status: 'same' }], applied: 0, truncated: false, depth: state.depth }));
      const edit = (a: Record<string, unknown>) => ({ op: a.op, preview: a.preview, rows: [{ uuid: U1, kind: a.op === 'reannotate' ? 'footprint' : 'track', words: 'R1 to R7', from: 'R1', to: 'R7', ...(a.op === 'reannotate' ? { symbolPath: `/${U1}` } : {}) }], count: 1, truncated: false, depth: state.depth });
      mod.kicadSchEdit = writeRun('kicadSchEdit', 'edit', (a) => ({ ...edit(a), rows: [{ uuid: U1, kind: 'reference', words: 'R1 Reference: size' }] }));
      mod.kicadBoardEdit = writeRun('kicadBoardEdit', 'edit', edit);
      mod.kicadBoardFootprints = vi.fn(() => JSON.stringify({ footprints: [fp(U1, 'R1'), fp(U2, 'R2')], variant: '', truncated: false }));
      mod.kicadSettingsGet = vi.fn((section: string) => (section === 'customRules' ? JSON.stringify({ text: '' }) : JSON.stringify(state.section)));
      mod.kicadSettingsSet = writeRun('kicadSettingsSet', 'settings', (a) => {
        if (a.section === 'customRules' && a.dryRun !== true) eng.win.FS!.writeFile(`${ROOT}/card.kicad_dru`, (a.value as { text: string }).text);
        return { value: a.value };
      });
    }
    r.engineReady(eng.win, { tag: 't', kicad: '10.0' }, { attempts: () => 0 });
    let id = 0;
    const send = (op: string, args?: unknown): number => {
      const n = ++id;
      port.postMessage(args === undefined ? { id: n, op } : { id: n, op, args });
      return n;
    };
    const answer = async (n: number) => {
      for (let i = 0; i < 400 && !got.some((m) => m.id === n); i++) await settle(5);
      return got.find((m) => m.id === n);
    };
    const request = (op: string, args?: unknown) => answer(send(op, args));
    const runPaths = () => [...eng.files.keys(), ...eng.dirs].filter((p) => /^\/tmp\/cc-(symbols|exchange|edit|settings)\/./.test(p));
    const writes = () => state.calls.filter((c) => c.fn !== 'get');
    return { eng, got, state, send, answer, request, runPaths, queue, writes };
  }

  it('lists each frame\'s own caps, none on an older engine or in a symedit frame, and the nine ops in ops.json', async () => {
    const sch = engine();
    const pcb = engine({ frame: 'pcb' });
    await settle();
    const capsOf = (s: ReturnType<typeof engine>) => s.got.find((m) => m.type === 'ev.ready')?.caps as string[];
    expect(capsOf(sch)).toEqual(expect.arrayContaining(['symbols', 'symbolExchange', 'schEdit', 'settings']));
    expect(capsOf(sch)).not.toEqual(expect.arrayContaining(['boardFootprints']));
    for (const c of ['boardFootprints', 'boardEdit', 'footprintExchange']) expect(capsOf(sch)).not.toContain(c);
    expect(capsOf(pcb)).toEqual(expect.arrayContaining(['boardFootprints', 'boardEdit', 'footprintExchange', 'settings']));
    for (const c of ['symbols', 'symbolExchange', 'schEdit']) expect(capsOf(pcb)).not.toContain(c);
    expect(capsOf(pcb)).toEqual([...capsOf(pcb)].sort());
    const old = engine({ exports: false });
    await settle();
    for (const c of ['symbols', 'symbolExchange', 'schEdit', 'settings']) expect(capsOf(old)).not.toContain(c);
    expect(await old.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    expect(await old.request('symbols.get', { variant: '', scope: 'all' })).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'kicadSymbolsGet' } });
    expect(await old.request('settings.get', { section: 'netClasses' })).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'kicadSettingsGet' } });
    const sym = engine({ frame: 'symedit' });
    await settle();
    for (const c of ['symbols', 'settings', 'boardEdit']) expect(capsOf(sym)).not.toContain(c);
    for (const op of ['symbols.get', 'symbols.set', 'symbols.exchange', 'sch.edit', 'board.footprints', 'board.edit', 'footprints.exchange', 'settings.get', 'settings.set']) {
      expect(await sym.request(op, {})).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'a symbol editor opens symbols, not documents' } });
    }
    const ops = (await import('./ops.json')).default as string[];
    expect(ops).toEqual(expect.arrayContaining(['symbols.get', 'symbols.set', 'symbols.exchange', 'sch.edit', 'board.footprints', 'board.edit', 'footprints.exchange', 'settings.get', 'settings.set']));
  });

  it('symbols.get answers the table under a variant, no_variant for one the design lacks, and refuses in order', async () => {
    const s = engine();
    expect(await s.request('symbols.get', { variant: '', scope: 'all' })).toMatchObject({ ok: false, error: { code: 'not_ready', message: 'symbols.get' } });
    expect(await s.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    const all = await s.request('symbols.get', { variant: '', scope: 'all' }) as { ok: boolean; result: { rows: Array<{ ref: string }>; power: number; variants: string[] } };
    expect(all.ok).toBe(true);
    expect(all.result.rows.map((x) => x.ref)).toEqual(['R1', 'R2']);
    expect(all.result.power).toBe(1);
    expect(all.result.variants).toEqual(['Lite', 'Pro']);
    const lite = await s.request('symbols.get', { variant: 'Lite', items: [{ uuid: U2, sheetPath: '/' }] }) as { result: { rows: Array<{ dnp: boolean; overrides: string[] }> } };
    expect(lite.result.rows).toEqual([expect.objectContaining({ dnp: true, overrides: ['dnp'] })]);
    expect(await s.request('symbols.get', { variant: 'Max', scope: 'all' })).toMatchObject({ ok: false, error: { code: 'no_variant', message: 'Max' } });
    for (const a of [undefined, {}, { variant: '', scope: 'some' }, { variant: '', items: [] }]) {
      expect(await s.request('symbols.get', a)).toMatchObject({ ok: false, error: { code: 'bad_args', message: 'symbols.get' } });
    }
    const bad = engine({ get: () => JSON.stringify({ rows: [] }) });
    expect(await bad.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    expect(await bad.request('symbols.get', { variant: '', scope: 'all' })).toMatchObject({ ok: false, error: { code: 'island_error', message: 'the engine answered a table of another shape' } });
    const pcb = engine({ frame: 'pcb' });
    expect(await pcb.request('symbols.get', { variant: '', scope: 'all' })).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'a schematic edits in a sch frame' } });
  });

  it('symbols.set runs ONE set in a fresh folder, answers its record, removes the folder and an ev.edited follows', async () => {
    const s = engine({ applyMs: 30 });
    expect(await s.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    await settle(30);
    const changes = [{ uuid: U1, sheetPath: '/', set: { value: '4k7', inPos: false } }, { uuid: U2, sheetPath: '/', set: { dnp: true } }];
    const t0 = Date.now();
    expect(await s.request('symbols.set', { variant: '', changes })).toEqual({ id: expect.any(Number), ok: true, result: { applied: 2, depth: 1 } });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(25);
    expect(s.writes()).toEqual([{ fn: 'kicadSymbolsSet', args: { run: 1, dir: '/tmp/cc-symbols/1', variant: '', changes } }]);
    expect(s.runPaths()).toEqual([]);
    for (let i = 0; i < 40 && !s.got.some((m) => m.type === 'ev.edited'); i++) await settle(5);
    expect(s.got.filter((m) => m.type === 'ev.edited')).toEqual([{ type: 'ev.edited', depth: 1 }]);
    // Under a variant: a clear, a value.
    expect(await s.request('symbols.set', { variant: 'Lite', changes: [{ uuid: U2, sheetPath: '/', set: { clear: ['dnp'] } }] })).toMatchObject({ ok: true });
    expect(s.writes()[1].args).toMatchObject({ run: 2, dir: '/tmp/cc-symbols/2', variant: 'Lite' });
  });

  it('symbols.set refuses before any effect: no_variant, not_found, the variant\'s own refusals; and answers the engine\'s', async () => {
    const s = engine();
    expect(await s.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    expect(await s.request('symbols.set', { variant: 'Max', changes: [{ uuid: U1, sheetPath: '/', set: { dnp: true } }] })).toMatchObject({ ok: false, error: { code: 'no_variant', message: 'Max' } });
    const ghost = 'cccccccc-0000-4000-8000-0000000000ff';
    expect(await s.request('symbols.set', { variant: '', changes: [{ uuid: ghost, sheetPath: '/', set: { dnp: true } }] })).toMatchObject({ ok: false, error: { code: 'not_found', message: `${ghost} on /` } });
    // A power symbol counts as held: the engine sets it.
    expect(await s.request('symbols.set', { variant: '', changes: [{ uuid: U3, sheetPath: '/', set: { inBom: false } }] })).toMatchObject({ ok: true });
    for (const set of [{ ref: 'R9' }, { addField: { name: 'N', value: '', shown: true } }, { fields: [{ name: 'MPN', shown: true }] }]) {
      expect(await s.request('symbols.set', { variant: 'Lite', changes: [{ uuid: U1, sheetPath: '/', set }] })).toMatchObject({ ok: false, error: { code: 'bad_args', message: 'symbols.set' } });
    }
    expect(s.writes()).toHaveLength(1);
    const refused = engine({ refuse: true });
    expect(await refused.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    expect(await refused.request('symbols.set', { variant: '', changes: [{ uuid: U1, sheetPath: '/', set: { dnp: true } }] })).toMatchObject({ ok: false, error: { code: 'bad_args', message: 'the engine refused the set' } });
    expect(refused.runPaths()).toEqual([]);
    const gone = engine({ done: { symbols: { error: 'no_variant', message: 'the design has no such variant' } } });
    expect(await gone.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    expect(await gone.request('symbols.set', { variant: 'Pro', changes: [{ uuid: U1, sheetPath: '/', set: { value: '1k' } }] })).toMatchObject({ ok: false, error: { code: 'no_variant', message: 'Pro' } });
    const odd = engine({ report: { symbols: { applied: 'x' } } });
    expect(await odd.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    expect(await odd.request('symbols.set', { variant: '', changes: [{ uuid: U1, sheetPath: '/', set: { dnp: true } }] })).toMatchObject({ ok: false, error: { code: 'island_error', message: 'the set report was of another shape' } });
    const stuck = engine({ applyMs: -1 });
    expect(await stuck.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    const saved = timing.symbolsMs;
    timing.symbolsMs = 60;
    try {
      expect(await stuck.request('symbols.set', { variant: '', changes: [{ uuid: U1, sheetPath: '/', set: { dnp: true } }] })).toMatchObject({ ok: false, error: { code: 'not_applied', message: 'symbols.set' } });
    } finally { timing.symbolsMs = saved; }
    expect(stuck.runPaths()).toEqual([]);
  });

  it('the exchanges and the edits answer their reports, previews and applies, each in its own frame', async () => {
    const sch = engine();
    expect(await sch.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    const ex = { mode: 'change', targets: [{ uuid: U1, sheetPath: '/' }], libId: 'Device:R_Small', fields: 'all', options: { resetText: true }, preview: true };
    expect(await sch.request('symbols.exchange', ex)).toEqual({ id: expect.any(Number), ok: true, result: { preview: true, rows: [{ uuid: U1, sheetPath: '/', ref: 'R1', from: 'Device:R', to: 'Device:R_Small', status: 'changed' }], applied: 1, truncated: false, depth: 0 } });
    expect(sch.writes()[0]).toEqual({ fn: 'kicadSymbolsExchange', args: { run: 1, dir: '/tmp/cc-exchange/1', ...ex } });
    const text = { op: 'textGraphics', preview: false, filter: { references: true }, set: { size: 1.5 } };
    expect(await sch.request('sch.edit', text)).toMatchObject({ ok: true, result: { op: 'textGraphics', preview: false, count: 1, depth: 1, notes: [], rows: [{ kind: 'reference' }] } });
    expect(sch.writes()[1]).toEqual({ fn: 'kicadSchEdit', args: { run: 2, dir: '/tmp/cc-edit/2', ...text } });
    expect(await sch.request('board.edit', TRACKS)).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'a board op runs in a pcb frame' } });
    expect(await sch.request('footprints.exchange', { mode: 'update', match: { all: true }, libId: '', options: {}, preview: true })).toMatchObject({ ok: false, error: { code: 'unsupported' } });
    expect(sch.runPaths()).toEqual([]);
    const pcb = engine({ frame: 'pcb' });
    expect(await pcb.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    expect(await pcb.request('board.edit', TRACKS)).toMatchObject({ ok: true, result: { op: 'tracksVias', preview: true, depth: 0 } });
    expect(await pcb.request('board.edit', { op: 'reannotate', preview: false, filter: {}, set: { order: 2 } })).toMatchObject({ ok: true, result: { rows: [{ symbolPath: `/${U1}`, from: 'R1', to: 'R7' }] } });
    expect(await pcb.request('footprints.exchange', { mode: 'update', match: { ref: 'R*' }, libId: '', options: { reset3D: true }, preview: false })).toMatchObject({ ok: true, result: { rows: [{ uuid: U1, status: 'same' }], applied: 0 } });
    expect(await pcb.request('board.edit', { ...TRACKS, set: {} })).toMatchObject({ ok: false, error: { code: 'bad_args', message: 'board.edit' } });
    expect(await pcb.request('sch.edit', text)).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'a schematic edits in a sch frame' } });
    const dup = engine({ frame: 'pcb', done: { edit: { error: 'duplicate_designator', message: 'two parts would share a designator' } } });
    expect(await dup.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    expect(await dup.request('board.edit', { op: 'reannotate', preview: false, filter: {}, set: {} })).toMatchObject({ ok: false, error: { code: 'duplicate_designator', message: 'two parts would share a designator' } });
    const named = engine({ frame: 'pcb', done: { edit: { error: 'duplicate_designator', message: 'two parts would share a designator' } },
      report: { edit: { op: 'reannotate', preview: true, rows: [], count: 0, truncated: false, depth: 0, lines: [{ severity: 'warning', text: 'REF** is not numbered and keeps its designator' }, { severity: 'error', text: 'Duplicate instances of REF**' }] } } });
    expect(await named.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    expect(await named.request('board.edit', { op: 'reannotate', preview: true, filter: {}, set: {} })).toMatchObject({ ok: false, error: { code: 'duplicate_designator', message: 'two parts would share a designator: Duplicate instances of REF**' } });
    expect(dup.runPaths()).toEqual([]);
    const wrong = engine({ frame: 'pcb', report: { edit: { op: 'repair', preview: true, rows: [], count: 0, truncated: false, depth: 0 } } });
    expect(await wrong.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    expect(await wrong.request('board.edit', TRACKS)).toMatchObject({ ok: false, error: { code: 'island_error', message: 'the edit report was of another shape' } });
  });

  it('board.footprints answers every footprint; settings.get and settings.set by the frame\'s sections', async () => {
    const pcb = engine({ frame: 'pcb' });
    expect(await pcb.request('board.footprints')).toMatchObject({ ok: false, error: { code: 'not_ready' } });
    expect(await pcb.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    expect(await pcb.request('board.footprints', { x: 1 })).toMatchObject({ ok: false, error: { code: 'bad_args', message: 'board.footprints' } });
    expect(await pcb.request('board.footprints')).toMatchObject({ ok: true, result: { footprints: [{ ref: 'R1' }, { ref: 'R2' }], variant: '', truncated: false } });
    expect(await pcb.request('settings.get', { section: 'netClasses' })).toEqual({ id: expect.any(Number), ok: true, result: { classes: [{ name: 'Default', clearance: 0.2 }] } });
    expect(await pcb.request('settings.get', { section: 'pinMap' })).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'pinMap is a schematic setting' } });
    expect(await pcb.request('settings.set', { section: 'variants', value: { add: 'Max' } })).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'the board takes variants through Update the board' } });
    const patch = { section: 'constraints', value: { rules: { min_clearance: 0.15 } } };
    expect(await pcb.request('settings.set', patch)).toEqual({ id: expect.any(Number), ok: true, result: { value: patch.value } });
    expect(pcb.writes().at(-1)).toEqual({ fn: 'kicadSettingsSet', args: { run: 1, dir: '/tmp/cc-settings/1', ...patch } });
    // A dry run of the custom rules sends no ev.saved; an apply sends the file, before the answer.
    const dry = await pcb.request('settings.set', { section: 'customRules', value: { text: '(version 1)' }, dryRun: true });
    expect(dry).toMatchObject({ ok: true });
    expect(pcb.got.filter((m) => m.type === 'ev.saved')).toEqual([]);
    const n = pcb.send('settings.set', { section: 'customRules', value: { text: '(version 1)\n' } });
    expect(await pcb.answer(n)).toMatchObject({ ok: true });
    const saved = pcb.got.filter((m) => m.type === 'ev.saved');
    expect(saved).toHaveLength(1);
    expect(saved[0].path).toBe('card.kicad_dru');
    expect(new TextDecoder().decode(saved[0].bytes as Uint8Array)).toBe('(version 1)\n');
    expect(pcb.got.indexOf(saved[0])).toBeLessThan(pcb.got.findIndex((m) => m.id === n));
    expect(pcb.runPaths()).toEqual([]);
    const sch = engine();
    expect(await sch.request('project.open', OPEN_SCH)).toMatchObject({ ok: true });
    expect(await sch.request('settings.get', { section: 'customRules' })).toMatchObject({ ok: false, error: { code: 'unsupported', message: 'customRules is a board setting' } });
    expect(await sch.request('settings.set', { section: 'variants', value: { add: 'Max' } })).toMatchObject({ ok: true });
    for (const a of [undefined, {}, { section: 'netClasses', value: {} }, { section: 'variants', value: { add: 'A', delete: 'B' } }]) {
      expect(await sch.request('settings.set', a)).toMatchObject({ ok: false, error: { code: 'bad_args', message: 'settings.set' } });
    }
    for (const [code, message] of [['rules_invalid', 'Line 4: unknown keyword clearanse'], ['bad_args', 'the section did not take this value'], ['island_error', 'the setting was not applied']]) {
      const e = engine({ frame: 'pcb', done: { settings: { error: code, message } } });
      expect(await e.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
      expect(await e.request('settings.set', { section: 'customRules', value: { text: '(rule' } })).toMatchObject({ ok: false, error: { code, message } });
      expect(e.got.filter((m) => m.type === 'ev.saved')).toEqual([]);
    }
  });

  it('while a board check runs, the reads are answered and the writes answer busy', async () => {
    const s = engine({ frame: 'pcb', applyMs: 150 });
    const mod = s.eng.Module as Record<string, unknown>;
    mod.kicadCheckBoard = (json: string) => {
      const a = JSON.parse(json) as { dir: string };
      s.queue.until = Date.now() + 150;
      setTimeout(() => {
        s.eng.win.FS!.mkdirTree(a.dir);
        s.eng.win.FS!.writeFile(`${a.dir}/drc.json`, JSON.stringify({ violations: [], unconnected: [], parity: [], parityRun: 'no', filled: false, skipped: [], ignored: [], errors: 0, warnings: 0, excludedCount: 0, depth: 0 }));
        s.eng.win.FS!.writeFile(`${a.dir}/.cc-drc.json`, JSON.stringify({ code: 0, error: '', message: '', lines: [] }));
      }, 150);
      return true;
    };
    expect(await s.request('project.open', OPEN_PCB)).toMatchObject({ ok: true });
    const check = s.send('board.check', { fill: false, parity: false, allTrackErrors: false });
    await settle(20);
    expect(await s.request('board.footprints')).toMatchObject({ ok: true });
    expect(await s.request('settings.get', { section: 'constraints' })).toMatchObject({ ok: true });
    for (const [op, args] of [['board.edit', TRACKS], ['settings.set', { section: 'constraints', value: { rules: { a: 1 } } }], ['footprints.exchange', { mode: 'update', match: { all: true }, libId: '', options: {}, preview: true }]] as const) {
      expect(await s.request(op, args)).toMatchObject({ ok: false, error: { code: 'busy', message: op } });
    }
    expect(await s.answer(check)).toMatchObject({ id: check });
    expect(s.writes()).toEqual([]);
  });
});
