// Copyright (C) 2026 Circuit Center Inc
// SPDX-License-Identifier: GPL-3.0-or-later
// drag-route-i over the local pair on the Glasgow fixture (engine build T19f,
// kicad cc/main b41b6763): with the router started by tool.start, a press and
// drag on the board draws ONE stretch of track from the press to the release,
// never the selection tool's box, and the router stays in hand; a press that
// moves a little (12 px) and comes back up is a click, so no stub is placed
// and the route goes on following the pointer until Escape. Presses reach the
// frame in Chromium only (firefox-pointer.spec.ts), so Firefox skips.
import { expect, test, type Page } from '@playwright/test';

interface Ev { type: string; name?: string; caps?: string[]; phase?: string }
interface Harness { __events: Ev[]; __saved: Record<string, Uint8Array>; __bridge: { request(op: string, args?: unknown): Promise<Record<string, unknown>> } }
type Answer = { error?: { code: string; message: string } } & Record<string, unknown>;

const PCB = 'glasgow.kicad_pcb';
const ROUTE = 'pcbnew.InteractiveRouter.SingleTrack';
const SELECT = 'common.InteractiveSelection.selectionTool';
const ESCAPE = { key: 'Escape', code: 'Escape' } as const;
/** A track segment in the saved board, as KiCad writes it: its start and end. */
const SEGMENT = /\(segment\s+\(start ([-\d.]+) ([-\d.]+)\)\s+\(end ([-\d.]+) ([-\d.]+)\)/g;
const AT = { x: 420, y: 420 } as const;

const events = (page: Page): Promise<Ev[]> => page.evaluate(() => (window as unknown as Harness).__events);
const of = async (page: Page, type: string): Promise<Ev[]> => (await events(page)).filter((e) => e.type === type);
const request = (page: Page, op: string, args?: unknown): Promise<Answer> =>
  page.evaluate(async ([o, a]) => {
    try { return await (window as unknown as Harness).__bridge.request(o as string, a); } catch (e) {
      const m = /^([a-z_]+): ([\s\S]*)$/.exec(String((e as { message?: string }).message ?? e));
      return { error: { code: m?.[1] ?? 'thrown', message: m?.[2] ?? String(e) } };
    }
  }, [op, args] as const);

/** The board's track segments as KiCad saves them now (project.save, the bytes ev.saved brought), as "x1,y1>x2,y2" in mm. */
async function segments(page: Page): Promise<string[]> {
  const r = await request(page, 'project.save');
  expect(r.error, 'project.save').toBeUndefined();
  const text = await page.evaluate((p) => new TextDecoder().decode((window as unknown as Harness).__saved[p]), PCB);
  return [...text.matchAll(SEGMENT)].map((m) => `${m[1]},${m[2]}>${m[3]},${m[4]}`);
}
const tracks = async (page: Page): Promise<number> => (await segments(page)).length;

async function open(page: Page): Promise<string[]> {
  await page.goto('/parent.html?fixture=glasgow&frame=pcb');
  await page.waitForFunction(() => (window as unknown as Harness).__events.some((e) => e.type === 'ev.ready' || (e.type === 'ev.state' && (e.phase === 'blocked' || e.phase === 'fatal'))), null, { timeout: 170_000 });
  await expect(page.locator('#state')).toContainText(`opened ${PCB}`, { timeout: 120_000 });
  await page.waitForTimeout(1_500);
  return (await of(page, 'ev.ready'))[0]?.caps ?? [];
}

test('pcb build T19f: a press and drag with the router in hand draws one stretch of track, never a box', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'presses reach the frame in Chromium only (firefox-pointer.spec.ts)');
  const caps = await open(page);
  test.skip(!caps.includes('toolStart'), 'waits for tool.start (engine build T19c)');
  const before = new Set(await segments(page));
  const t0 = before.size;
  expect(await request(page, 'tool.start', { name: ROUTE })).toEqual({});
  await page.waitForTimeout(800);
  const selected = (await of(page, 'ev.selected')).length;
  const tools = (await of(page, 'ev.tool')).length;

  await page.mouse.move(AT.x, AT.y, { steps: 4 });
  await page.mouse.down();
  await page.mouse.move(AT.x + 160, AT.y + 40, { steps: 30 });
  await page.mouse.up();
  await page.waitForTimeout(1_000);
  const after = await segments(page);
  const t1 = after.length;
  console.log(`[measure] new segments: ${JSON.stringify(after.filter((x) => !before.has(x)))}`);
  const placed = after.filter((x) => !before.has(x));
  expect(t1 - t0, 'the drag placed track').toBeGreaterThan(0);
  // One stretch: the new segments join end to end into ONE path (the router bends it around what
  // stands in its way), far fewer than the 30 pointer moves, which a corner per move would give.
  expect(placed.length, 'no corner per pointer move').toBeLessThan(15);
  const ends = new Map<string, number>();
  for (const seg of placed) for (const end of seg.split('>')) ends.set(end, (ends.get(end) ?? 0) + 1);
  expect([...ends.values()].filter((n) => n === 1).length, 'one path: two free ends').toBe(2);
  expect((await of(page, 'ev.selected')).length, 'no box selected anything').toBe(selected);
  if (caps.includes('activeTool')) {
    expect((await of(page, 'ev.tool')).slice(tools).map((e) => e.name), 'the router stays in hand').not.toContain(SELECT);
  }

  // A press that moves 12 px is a click: nothing placed at the release, the route follows the pointer.
  await page.mouse.move(AT.x, AT.y + 120, { steps: 6 });
  await page.mouse.down();
  await page.mouse.move(AT.x + 12, AT.y + 120, { steps: 4 });
  await page.mouse.up();
  await page.waitForTimeout(600);
  await page.mouse.move(AT.x + 12, AT.y + 220, { steps: 10 });
  await page.waitForTimeout(400);
  // The first Escape drops the route that follows the pointer (nothing of it was fixed), the second the router.
  expect(await request(page, 'key.press', ESCAPE)).toEqual({});
  await page.waitForTimeout(400);
  expect(await tracks(page), 'no stub at a short press').toBe(t1);
  expect(await request(page, 'key.press', ESCAPE)).toEqual({});
  if (caps.includes('activeTool')) await expect.poll(async () => (await of(page, 'ev.tool')).at(-1)?.name, { timeout: 4_000 }).toBe(SELECT);
});

/** The tool the engine says is in hand now. */
const inHand = async (page: Page): Promise<string | undefined> => (await of(page, 'ev.tool')).at(-1)?.name;

/** A route that only follows the pointer: started by a press that moves 12 px and comes back up. */
async function followingFrom(page: Page, x: number, y: number): Promise<void> {
  await page.mouse.move(x, y, { steps: 4 });
  await page.mouse.down();
  await page.mouse.move(x + 12, y, { steps: 4 });
  await page.mouse.up();
  await page.waitForTimeout(500);
}

test('pcb build T19g: a press and drag in a live route fixes the corner and lays a stretch to the release', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'presses reach the frame in Chromium only (firefox-pointer.spec.ts)');
  const caps = await open(page);
  test.skip(!caps.includes('toolStart') || !caps.includes('activeTool'), 'waits for tool.start and the tool report');
  const before = new Set(await segments(page));
  expect(await request(page, 'tool.start', { name: ROUTE })).toEqual({});
  await page.waitForTimeout(800);
  await followingFrom(page, AT.x, AT.y);
  await page.mouse.move(AT.x + 60, AT.y + 80, { steps: 10 });
  await page.waitForTimeout(300);
  await page.mouse.down();
  await page.mouse.move(AT.x + 210, AT.y + 120, { steps: 30 });
  await page.mouse.up();
  await page.waitForTimeout(800);
  // The release ended the route: one Escape now hands Select back (a live route would take it first).
  expect(await request(page, 'key.press', ESCAPE)).toEqual({});
  await expect.poll(() => inHand(page), { timeout: 4_000, message: 'the stretch ended the route at the release' }).toBe(SELECT);
  const placed = (await segments(page)).filter((x) => !before.has(x));
  console.log(`[measure] live route then drag: ${JSON.stringify(placed)}`);
  expect(placed.length, 'the corner and the stretch were laid').toBeGreaterThanOrEqual(2);
});

test('pcb build T19g: a stretch the router may not lay keeps following the pointer', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'presses reach the frame in Chromium only (firefox-pointer.spec.ts)');
  const caps = await open(page);
  test.skip(!caps.includes('settings:router') || !caps.includes('activeTool'), 'waits for the router settings and the tool report');
  const was = await request(page, 'settings.get', { section: 'router' });
  expect((await request(page, 'settings.set', { section: 'router', value: { mode: 0, can_violate_drc: false } })).error).toBeUndefined();
  try {
    const t0 = await tracks(page);
    expect(await request(page, 'tool.start', { name: ROUTE })).toEqual({});
    await page.waitForTimeout(800);
    // Highlight collisions: a straight stretch across the other nets that the router may not lay.
    await page.mouse.move(AT.x, AT.y, { steps: 4 });
    await page.mouse.down();
    await page.mouse.move(AT.x + 160, AT.y + 40, { steps: 30 });
    await page.mouse.up();
    await page.waitForTimeout(800);
    expect(await tracks(page), 'nothing laid across the collision').toBe(t0);
    // The route is still alive: the first Escape drops it and the router stays in hand, the second hands Select back.
    expect(await request(page, 'key.press', ESCAPE)).toEqual({});
    await page.waitForTimeout(600);
    expect(await inHand(page), 'the first Escape took the live route, not the tool').toBe(ROUTE);
    expect(await request(page, 'key.press', ESCAPE)).toEqual({});
    await expect.poll(() => inHand(page), { timeout: 4_000 }).toBe(SELECT);
  } finally {
    await request(page, 'settings.set', { section: 'router', value: { mode: was.mode, can_violate_drc: was.can_violate_drc } });
  }
});

test('pcb build T19g: a stretch let go outside the frame ends there, and coming back in lays nothing more', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'presses reach the frame in Chromium only (firefox-pointer.spec.ts)');
  const caps = await open(page);
  test.skip(!caps.includes('toolStart'), 'waits for tool.start (engine build T19c)');
  const before = new Set(await segments(page));
  expect(await request(page, 'tool.start', { name: ROUTE })).toEqual({});
  await page.waitForTimeout(800);
  await page.mouse.move(420, 700, { steps: 4 });
  await page.mouse.down();
  // Below the 1280 by 800 frame, on the host page.
  await page.mouse.move(560, 870, { steps: 30 });
  await page.mouse.up();
  await page.waitForTimeout(800);
  const atRelease = await segments(page);
  await page.mouse.move(600, 600, { steps: 12 });
  await page.waitForTimeout(800);
  const atReentry = await segments(page);
  const placed = atRelease.filter((x) => !before.has(x));
  console.log(`[measure] released outside: ${JSON.stringify(placed)}; after re-entry ${atReentry.length - atRelease.length} more`);
  expect(placed.length, 'the release outside laid the stretch').toBeGreaterThan(0);
  expect(atReentry, 'coming back in lays nothing').toEqual(atRelease);
  expect(await request(page, 'key.press', ESCAPE)).toEqual({});
});

/** The board's GND vias as KiCad saved them, in mm. */
async function gndVias(page: Page): Promise<{ x: number; y: number }[]> {
  await request(page, 'project.save');
  const text = await page.evaluate((p) => new TextDecoder().decode((window as unknown as Harness).__saved[p]), PCB);
  const codes = new Set([...text.matchAll(/\(net (\d+) "GND"\)/g)].map((m) => m[1]));
  const vias: { x: number; y: number }[] = [];
  for (const m of text.matchAll(/\(via\b[\s\S]*?\(at ([-\d.]+) ([-\d.]+)\)[\s\S]*?\(net (?:(\d+)|"([^"]*)")\)/g)) {
    if (m[4] === 'GND' || (m[3] != null && codes.has(m[3]))) vias.push({ x: Number(m[1]), y: Number(m[2]) });
  }
  return vias;
}

test('pcb build T19g: a press that ends a route is used once, never starting a second route', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'presses reach the frame in Chromium only (firefox-pointer.spec.ts)');
  const caps = await open(page);
  test.skip(!caps.includes('toolStart') || !caps.includes('activeTool') || !caps.includes('viewBox'), 'waits for tool.start, the tool report and view.get');
  const view = await request(page, 'view.get') as unknown as { x: number; y: number; w: number; h: number };
  const frame = await page.locator('iframe').boundingBox();
  expect(frame).not.toBeNull();
  const toPage = (p: { x: number; y: number }) => ({ x: frame!.x + ((p.x - view.x) / view.w) * frame!.width, y: frame!.y + ((p.y - view.y) / view.h) * frame!.height });
  const inside = (p: { x: number; y: number }) => p.x > frame!.x + 60 && p.x < frame!.x + frame!.width - 60 && p.y > frame!.y + 60 && p.y < frame!.y + frame!.height - 60;
  // Two GND vias 2 to 8 mm apart, both well inside the frame.
  const vias = (await gndVias(page)).filter((v) => inside(toPage(v)));
  let pair: [{ x: number; y: number }, { x: number; y: number }] | null = null;
  for (const a of vias) for (const b of vias) {
    const d = Math.hypot(a.x - b.x, a.y - b.y);
    if (pair == null && d >= 2 && d <= 8) pair = [a, b];
  }
  test.skip(pair == null, 'no two GND vias 2 to 8 mm apart in view');
  const [a, b] = [toPage(pair![0]), toPage(pair![1])];
  const before = new Set(await segments(page));
  expect(await request(page, 'tool.start', { name: ROUTE })).toEqual({});
  await page.waitForTimeout(800);
  // A click on the first via starts the route; a press on the second via ends it there, slipping 30 px before it comes up.
  await page.mouse.move(a.x, a.y, { steps: 6 });
  await page.mouse.down();
  await page.mouse.up();
  await page.waitForTimeout(500);
  await page.mouse.move(b.x, b.y, { steps: 12 });
  await page.waitForTimeout(400);
  await page.mouse.down();
  await page.mouse.move(b.x + 30, b.y + 20, { steps: 12 });
  await page.mouse.up();
  await page.waitForTimeout(800);
  const placed = (await segments(page)).filter((x) => !before.has(x));
  console.log(`[measure] route ended on a press: vias ${JSON.stringify(pair)}, new ${JSON.stringify(placed)}`);
  // Every new segment stays between the two vias: nothing runs on to where the press came up.
  const lo = { x: Math.min(pair![0].x, pair![1].x) - 0.6, y: Math.min(pair![0].y, pair![1].y) - 0.6 };
  const hi = { x: Math.max(pair![0].x, pair![1].x) + 0.6, y: Math.max(pair![0].y, pair![1].y) + 0.6 };
  for (const seg of placed) for (const end of seg.split('>')) {
    const [x, y] = end.split(',').map(Number);
    expect(x >= lo.x && x <= hi.x && y >= lo.y && y <= hi.y, `segment end ${end} lies between the vias`).toBe(true);
  }
  // Nothing is following the pointer: one Escape hands Select back.
  expect(await request(page, 'key.press', ESCAPE)).toEqual({});
  await expect.poll(() => inHand(page), { timeout: 4_000 }).toBe(SELECT);
});
