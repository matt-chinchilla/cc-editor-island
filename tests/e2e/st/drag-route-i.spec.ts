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
