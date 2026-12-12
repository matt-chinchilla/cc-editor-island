// Copyright (C) 2026 Circuit Center Inc
// SPDX-License-Identifier: GPL-3.0-or-later
// tool-sweep-i over the local pair on the Glasgow fixture: every drawing and
// placing tool the host's tool band offers, started by tool.start as a tool
// button starts it, then used with presses whose first one slips a little
// (3 px, the hand movement that turned a click into a drag while the WASM drag
// thresholds answered 0, engine builds before T19d). Held for each tool: no
// press selects more than two items beyond the ones the tool itself is drawing
// (the selection tool's box never takes the press; KiCad's wire, bus and line
// tools keep the segments in progress in the selection, so their own count is
// not a box); a tool that draws with presses alone leaves its item in the
// saved file; a tool that asks for its settings opens its window; a tool that
// only acts on what it finds stays in hand; a tool that acts once (the grid
// and drill origins) changes the document and hands Select back by itself;
// and Escape hands Select back to every tool that opened no window and left
// the frame free (the symbol tools ask for a symbol first: with no host to
// answer, the frame stays busy and the tool in hand). Presses reach the frame
// in Chromium only, so Firefox skips.
import { expect, test, type Page } from '@playwright/test';

interface Ev { type: string; name?: string; caps?: string[]; phase?: string; token?: number; ask?: string; uuids?: string[] }
interface Harness { __events: Ev[]; __saved: Record<string, Uint8Array>; __bridge: { request(op: string, args?: unknown): Promise<Record<string, unknown>> } }
type Answer = { error?: { code: string; message: string } } & Record<string, unknown>;
type Gesture = 'c1' | 'c2' | 'c2d' | 'c3' | 'c3d' | 'c4';
/** What the slipped presses must come to: the item drawn, a window of the tool's own, the tool still in hand, or one act and Select back. */
type Outcome = 'draws' | 'window' | 'stays' | 'once';
interface Tool { name: string; gesture: Gesture; trace?: string; spots?: readonly (readonly [number, number])[]; expect?: Outcome }
interface Row { tool: string; start: string; inHand: string; events: Record<string, number>; trace: string; after: string; escaped: string; window: string; picked: number; added: number }

const SELECT = 'common.InteractiveSelection.selectionTool';
const ESCAPE = { key: 'Escape', code: 'Escape' } as const;
const SHOTS = process.env.CC_SWEEP_SHOTS ?? '';
declare const process: { env: Record<string, string | undefined> };

const BOARD: readonly Tool[] = [
  { name: 'pcbnew.InteractiveDrawing.via', gesture: 'c1', trace: '(via', spots: [[236, 236], [470, 560], [300, 300], [640, 560], [150, 420], [1100, 250], [560, 250], [330, 520]], expect: 'stays' },
  { name: 'pcbnew.InteractiveDrawing.line', gesture: 'c2d', trace: '(gr_line', expect: 'draws' },
  { name: 'pcbnew.InteractiveDrawing.rectangle', gesture: 'c2', trace: '(gr_rect', expect: 'draws' },
  { name: 'pcbnew.InteractiveDrawing.circle', gesture: 'c2', trace: '(gr_circle', expect: 'draws' },
  { name: 'pcbnew.InteractiveDrawing.arc', gesture: 'c3', trace: '(gr_arc', expect: 'draws' },
  { name: 'pcbnew.InteractiveDrawing.graphicPolygon', gesture: 'c3d', trace: '(gr_poly', expect: 'draws' },
  { name: 'pcbnew.InteractiveDrawing.bezier', gesture: 'c4', trace: '(gr_curve', expect: 'draws' },
  { name: 'common.Interactive.measureTool', gesture: 'c2', expect: 'stays' },
  { name: 'pcbnew.InteractiveDrawing.alignedDimension', gesture: 'c3', trace: '(dimension', expect: 'draws' },
  { name: 'pcbnew.InteractiveDrawing.orthogonalDimension', gesture: 'c3', trace: '(dimension', expect: 'draws' },
  { name: 'pcbnew.InteractiveDrawing.centerDimension', gesture: 'c2', trace: '(dimension', expect: 'draws' },
  { name: 'pcbnew.InteractiveDrawing.radialDimension', gesture: 'c3', trace: '(dimension', expect: 'draws' },
  { name: 'pcbnew.InteractiveDrawing.leader', gesture: 'c3', trace: '(dimension', expect: 'window' },
  { name: 'pcbnew.InteractiveDrawing.placePoint', gesture: 'c1', trace: '(point', expect: 'draws' },
  { name: 'common.Control.gridSetOrigin', gesture: 'c1', expect: 'once' },
  { name: 'pcbnew.EditorControl.drillOrigin', gesture: 'c1', expect: 'once' },
  { name: 'pcbnew.Control.localRatsnestTool', gesture: 'c1', expect: 'stays' },
  { name: 'common.Interactive.deleteTool', gesture: 'c1', expect: 'stays' },
  { name: 'pcbnew.InteractiveRouter.DiffPair', gesture: 'c1', expect: 'stays' },
  { name: 'pcbnew.LengthTuner.TuneSingleTrack', gesture: 'c1', expect: 'stays' },
  { name: 'pcbnew.InteractiveDrawing.zone', gesture: 'c1', trace: '(zone', expect: 'window' },
  { name: 'pcbnew.InteractiveDrawing.ruleArea', gesture: 'c1', trace: '(zone', expect: 'window' },
  { name: 'pcbnew.InteractiveDrawing.text', gesture: 'c1', trace: '(gr_text', expect: 'draws' },
  { name: 'pcbnew.InteractiveDrawing.textbox', gesture: 'c2', trace: '(gr_text_box', expect: 'draws' },
  { name: 'pcbnew.InteractiveDrawing.drawTable', gesture: 'c2', trace: '(table', expect: 'window' },
  { name: 'pcbnew.InteractiveDrawing.barcode', gesture: 'c1', trace: '(barcode', expect: 'draws' },
  { name: 'pcbnew.MicrowaveTool.createLine', gesture: 'c2', expect: 'window' },
  { name: 'pcbnew.EditorControl.placeFootprint', gesture: 'c1', trace: '(footprint' },
  { name: 'pcbnew.InteractiveDrawing.placeReferenceImage', gesture: 'c1', trace: '(image' },
];

const SCHEMATIC: readonly Tool[] = [
  { name: 'eeschema.InteractiveDrawingLineWireBus.drawWires', gesture: 'c2d', trace: '(wire', expect: 'draws' },
  { name: 'eeschema.InteractiveDrawingLineWireBus.drawBuses', gesture: 'c2d', trace: '(bus', expect: 'draws' },
  { name: 'eeschema.InteractiveDrawingLineWireBus.drawLines', gesture: 'c2d', trace: '(polyline', expect: 'draws' },
  { name: 'eeschema.InteractiveDrawing.placeNoConnect', gesture: 'c1', trace: '(no_connect', expect: 'draws' },
  { name: 'eeschema.InteractiveDrawing.placeJunction', gesture: 'c1', trace: '(junction' },
  { name: 'eeschema.InteractiveDrawing.placeBusWireEntry', gesture: 'c1', trace: '(bus_entry', expect: 'draws' },
  { name: 'eeschema.InteractiveDrawing.drawRectangle', gesture: 'c2', trace: '(rectangle', expect: 'draws' },
  { name: 'eeschema.InteractiveDrawing.drawCircle', gesture: 'c2', trace: '(circle', expect: 'draws' },
  { name: 'eeschema.InteractiveDrawing.drawArc', gesture: 'c3', trace: '(arc', expect: 'draws' },
  { name: 'eeschema.InteractiveDrawing.drawBezier', gesture: 'c4', trace: '(bezier', expect: 'draws' },
  { name: 'eeschema.InteractiveDrawing.drawRuleArea', gesture: 'c3d', trace: '(rule_area', expect: 'draws' },
  { name: 'eeschema.EditorControl.highlightNetTool', gesture: 'c1', expect: 'stays' },
  { name: 'common.Interactive.deleteTool', gesture: 'c1', expect: 'stays' },
  { name: 'eeschema.InteractiveDrawing.placeLabel', gesture: 'c1', trace: '(label', expect: 'draws' },
  { name: 'eeschema.InteractiveDrawing.placeGlobalLabel', gesture: 'c1', trace: '(global_label', expect: 'draws' },
  { name: 'eeschema.InteractiveDrawing.placeHierarchicalLabel', gesture: 'c1', trace: '(hierarchical_label', expect: 'draws' },
  { name: 'eeschema.InteractiveDrawing.placeClassLabel', gesture: 'c1', trace: '(netclass_flag', expect: 'draws' },
  { name: 'eeschema.InteractiveDrawing.placeSchematicText', gesture: 'c1', trace: '(text', expect: 'draws' },
  { name: 'eeschema.InteractiveDrawing.drawTextBox', gesture: 'c2', trace: '(text_box', expect: 'draws' },
  { name: 'eeschema.InteractiveDrawing.drawTable', gesture: 'c2', trace: '(table', expect: 'window' },
  { name: 'eeschema.InteractiveDrawing.drawSheet', gesture: 'c2', trace: '(sheet', expect: 'draws' },
  { name: 'eeschema.InteractiveDrawing.placeSheetPin', gesture: 'c1', trace: '(pin' },
  { name: 'eeschema.InteractiveDrawing.placeSymbol', gesture: 'c1', trace: '(symbol' },
  { name: 'eeschema.InteractiveDrawing.placePowerSymbol', gesture: 'c1', trace: '(symbol' },
  { name: 'eeschema.InteractiveDrawing.placeImage', gesture: 'c1', trace: '(image' },
];

const events = (page: Page): Promise<Ev[]> => page.evaluate(() => (window as unknown as Harness).__events);
const request = (page: Page, op: string, args?: unknown): Promise<Answer> =>
  page.evaluate(async ([o, a]) => {
    try { return await (window as unknown as Harness).__bridge.request(o as string, a); } catch (e) {
      const m = /^([a-z_]+): ([\s\S]*)$/.exec(String((e as { message?: string }).message ?? e));
      return { error: { code: m?.[1] ?? 'thrown', message: m?.[2] ?? String(e) } };
    }
  }, [op, args] as const);

async function open(page: Page, kind: 'sch' | 'pcb'): Promise<string[]> {
  await page.goto(`/parent.html?fixture=glasgow&frame=${kind}`);
  await page.waitForFunction(() => (window as unknown as Harness).__events.some((e) => e.type === 'ev.ready' || (e.type === 'ev.state' && (e.phase === 'blocked' || e.phase === 'fatal'))), null, { timeout: 170_000 });
  await expect(page.locator('#state')).toContainText(`opened glasgow.kicad_${kind}`, { timeout: 120_000 });
  await page.waitForTimeout(1_500);
  return (await events(page)).find((e) => e.type === 'ev.ready')?.caps ?? [];
}

/** How many times `needle` stands in the saved document (every saved file of the frame joined). */
async function traces(page: Page, needle: string): Promise<number | string> {
  const r = await request(page, 'project.save');
  if (r.error) return `save:${r.error.code}`;
  return page.evaluate((n) => {
    const saved = (window as unknown as Harness).__saved;
    let count = 0;
    for (const bytes of Object.values(saved)) {
      const text = new TextDecoder().decode(bytes);
      for (let i = text.indexOf(n); i !== -1; i = text.indexOf(n, i + 1)) {
        // A whole word: "(via" must not count "(via_drill", nor "(text" count "(text_box".
        if (!/[a-z_]/.test(text[i + n.length] ?? '')) count += 1;
      }
    }
    return count;
  }, needle);
}

/** A press that slips 3 px before it comes back up: a click, to any hand. */
async function slipped(page: Page, x: number, y: number): Promise<void> {
  await page.mouse.move(x, y, { steps: 4 });
  await page.mouse.down();
  await page.mouse.move(x + 3, y + 2, { steps: 2 });
  await page.mouse.up();
  await page.waitForTimeout(350);
}
async function clean(page: Page, x: number, y: number): Promise<void> {
  await page.mouse.move(x, y, { steps: 6 });
  await page.mouse.down();
  await page.mouse.up();
  await page.waitForTimeout(350);
}
async function gesture(page: Page, g: Gesture, x: number, y: number): Promise<void> {
  await slipped(page, x, y);
  if (g === 'c1') return;
  await clean(page, x + 90, y + 14);
  if (g === 'c2') return;
  if (g === 'c2d') { await page.mouse.move(x + 96, y + 70, { steps: 6 }); await page.mouse.dblclick(x + 96, y + 70); await page.waitForTimeout(350); return; }
  await clean(page, x + 96, y + 70);
  if (g === 'c3') return;
  if (g === 'c3d') { await page.mouse.move(x + 10, y + 80, { steps: 6 }); await page.mouse.dblclick(x + 10, y + 80); await page.waitForTimeout(350); return; }
  await clean(page, x + 10, y + 80);
}

const inHand = (caps: string[], seen: Ev[]): string => (caps.includes('activeTool') ? seen.filter((e) => e.type === 'ev.tool').at(-1)?.name ?? '(none)' : '(not reported)');

async function sweep(page: Page, kind: 'sch' | 'pcb', tools: readonly Tool[], at: { x: number; y: number }): Promise<Row[]> {
  const how = 'press';
  const rows: Row[] = [];
  let caps = await open(page, kind);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${kind}-${how}-0-open.png` });
  for (const [i, tool] of tools.entries()) {
    const row: Row = { tool: tool.name, start: '', inHand: '', events: {}, trace: '', after: '', escaped: '', window: '', picked: -1, added: 0 };
    let before: number | string = tool.trace ? await traces(page, tool.trace) : 0;
    let started = await request(page, 'tool.start', { name: tool.name });
    if (started.error?.code === 'busy' || started.error?.code === 'not_ready' || typeof before === 'string') {
      // Something of an earlier tool still stands: a fresh frame, so one tool's leftovers are never another's verdict.
      caps = await open(page, kind);
      before = tool.trace ? await traces(page, tool.trace) : 0;
      started = await request(page, 'tool.start', { name: tool.name });
      row.start = 'reopened;';
    }
    row.start += started.error ? `${started.error.code}: ${started.error.message.slice(0, 90)}` : 'ok';
    await page.waitForTimeout(700);
    const seen = await events(page);
    row.inHand = inHand(caps, seen);
    if (!started.error) {
      if (tool.spots && tool.trace) {
        // A tool KiCad lets act only where its rules allow: the first spot that takes it.
        let tried = 0;
        for (const [x, y] of tool.spots) {
          tried += 1;
          await slipped(page, x, y);
          const n = await traces(page, tool.trace);
          if (typeof n === 'string' || (typeof before === 'number' && n > before)) break;
        }
        row.window = `spots tried ${tried}`;
      } else await gesture(page, tool.gesture, at.x, at.y);
      await page.waitForTimeout(600);
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/${kind}-${how}-${String(i + 1).padStart(2, '0')}-${tool.name.split('.').at(-1)}.png` });
    }
    const now = await events(page);
    const fresh = now.slice(seen.length);
    for (const e of fresh) row.events[e.type] = (row.events[e.type] ?? 0) + 1;
    // The most any one selection of the presses held (a box would hold many).
    for (const e of fresh) if (e.type === 'ev.selected') row.picked = Math.max(row.picked, e.uuids?.length ?? 0);
    row.after = inHand(caps, now);
    // A window of KiCad's the press asked for: named, then sent away, so the next tool starts on a quiet frame.
    for (const e of fresh) {
      if (e.type === 'ev.prompt' && typeof e.token === 'number') { row.window += ` prompt:${e.ask ?? '?'}`; await request(page, 'prompt.cancel', { token: e.token }); }
      else if (e.type === 'ev.menu' || e.type === 'ev.pick' || e.type === 'ev.held' || e.type === 'ev.openTool') row.window += ` ${e.type.slice(3)}:${JSON.stringify(e).slice(0, 140)}`;
    }
    for (let k = 0; k < 3; k += 1) { await request(page, 'key.press', ESCAPE); await page.waitForTimeout(250); }
    if (tool.trace) {
      const after = await traces(page, tool.trace);
      row.trace = `${before}>${after}`;
      if (typeof before === 'number' && typeof after === 'number') row.added = after - before;
    }
    row.escaped = inHand(caps, await events(page));
    console.log(`[sweep ${kind} ${how}] ${JSON.stringify(row)}`);
    rows.push(row);
  }
  return rows;
}

const opened = (r: Row): boolean => /(prompt|menu|pick|held|openTool):/.test(r.window);
/** The tool's own ask holds the frame (the save that reads the trace is refused busy): Escape is not its to take. */
const busy = (r: Row): boolean => r.trace.includes('busy');
const stuck = (rows: Row[]): string[] => rows.filter((r) => r.inHand !== '(not reported)' && r.start === 'ok' && !opened(r) && !busy(r) && r.escaped !== SELECT).map((r) => r.tool);

/** Each tool against what its presses must come to; every failure named, none hidden behind the first. */
function verdicts(tools: readonly Tool[], rows: Row[]): string[] {
  const bad: string[] = [];
  for (const [i, tool] of tools.entries()) {
    const r = rows[i];
    if (r.start !== 'ok' && !r.start.endsWith(';ok')) { bad.push(`${tool.name}: start ${r.start}`); continue; }
    // A tool's own items in progress are its selection (the wire tools); a box holds what it did not draw.
    if (r.picked > Math.max(2, r.added)) bad.push(`${tool.name}: a press selected ${r.picked} items (a box)`);
    if (tool.expect === 'draws' && !(r.added > 0)) bad.push(`${tool.name}: drew nothing (${r.trace})`);
    if (tool.expect === 'window' && !opened(r)) bad.push(`${tool.name}: opened no window (${r.window || 'none'})`);
    if (tool.expect === 'stays' && r.after !== '(not reported)' && r.after !== tool.name) bad.push(`${tool.name}: not in hand after its presses (${r.after})`);
    if (tool.expect === 'once' && !(r.events['ev.edited'] > 0)) bad.push(`${tool.name}: its press changed nothing`);
    if (tool.expect === 'once' && r.after !== '(not reported)' && r.after !== SELECT) bad.push(`${tool.name}: Select not handed back after its press (${r.after})`);
  }
  return bad;
}

test('pcb: every board tool takes a slipped press as a click', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'presses reach the frame in Chromium only (firefox-pointer.spec.ts)');
  test.setTimeout(1_500_000);
  const rows = await sweep(page, 'pcb', BOARD, { x: 420, y: 420 });
  expect(rows.length).toBe(BOARD.length);
  expect(verdicts(BOARD, rows)).toEqual([]);
  expect(stuck(rows), 'Escape hands Select back').toEqual([]);
});

test('sch: every schematic tool takes a slipped press as a click', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'presses reach the frame in Chromium only (firefox-pointer.spec.ts)');
  test.setTimeout(1_500_000);
  const rows = await sweep(page, 'sch', SCHEMATIC, { x: 1100, y: 640 });
  expect(rows.length).toBe(SCHEMATIC.length);
  expect(verdicts(SCHEMATIC, rows)).toEqual([]);
  expect(stuck(rows), 'Escape hands Select back').toEqual([]);
});

test('pcb: a slipped press lays a via where the router may lay it', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'presses reach the frame in Chromium only (firefox-pointer.spec.ts)');
  test.setTimeout(600_000);
  const caps = await open(page, 'pcb');
  test.skip(!caps.includes('settings:router'), 'waits for the router settings section');
  const was = await request(page, 'settings.get', { section: 'router' });
  expect(was.error).toBeUndefined();
  expect((await request(page, 'settings.set', { section: 'router', value: { mode: 0, can_violate_drc: true } })).error).toBeUndefined();
  try {
    const before = await traces(page, '(via');
    expect(await request(page, 'tool.start', { name: 'pcbnew.InteractiveDrawing.via' })).toEqual({});
    await page.waitForTimeout(600);
    await slipped(page, 236, 236);
    await page.waitForTimeout(500);
    for (let k = 0; k < 2; k += 1) { await request(page, 'key.press', ESCAPE); await page.waitForTimeout(250); }
    const after = await traces(page, '(via');
    console.log(`[sweep pcb via] ${JSON.stringify({ before, after })}`);
    expect(after, 'the via tool laid one via').toBe((before as number) + 1);
  } finally {
    await request(page, 'settings.set', { section: 'router', value: { mode: was.mode, can_violate_drc: was.can_violate_drc } });
  }
});

test('sch: a junction lands where two wires cross', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'presses reach the frame in Chromium only (firefox-pointer.spec.ts)');
  test.setTimeout(600_000);
  await open(page, 'sch');
  const WIRE = 'eeschema.InteractiveDrawingLineWireBus.drawWires';
  const before = await traces(page, '(junction');
  for (const [a, b] of [[[1100, 680], [1220, 680]], [[1160, 640], [1160, 720]]] as const) {
    expect(await request(page, 'tool.start', { name: WIRE })).toEqual({});
    await page.waitForTimeout(500);
    await clean(page, a[0], a[1]);
    await page.mouse.move(b[0], b[1], { steps: 8 });
    await page.mouse.dblclick(b[0], b[1]);
    await page.waitForTimeout(400);
    for (let k = 0; k < 2; k += 1) { await request(page, 'key.press', ESCAPE); await page.waitForTimeout(250); }
  }
  const crossed = await traces(page, '(junction');
  expect(await request(page, 'tool.start', { name: 'eeschema.InteractiveDrawing.placeJunction' })).toEqual({});
  await page.waitForTimeout(500);
  // A clean press: the grid is about 4 px at this zoom, so a 3 px slip lands a grid point away from the crossing.
  await clean(page, 1160, 680);
  await page.waitForTimeout(500);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/sch-junction.png` });
  for (let k = 0; k < 2; k += 1) { await request(page, 'key.press', ESCAPE); await page.waitForTimeout(250); }
  const after = await traces(page, '(junction');
  console.log(`[sweep sch junction] ${JSON.stringify({ before, crossed, after })}`);
  expect(after, 'the junction tool placed its junction at the crossing').toBe((crossed as number) + 1);
});
