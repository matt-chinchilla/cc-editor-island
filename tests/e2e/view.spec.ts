// Copyright (C) 2026 Circuit Center Inc
// SPDX-License-Identifier: GPL-3.0-or-later
// view-i over the local pair, on the bundled example's board (Glasgow):
// view.get answers the part of the board the frame shows as a box in
// millimeters, view.set brings a box into view whole and centered, and a set
// of the box a get answered leaves the view as it was. Read against the
// engine's own viewport, so the two ops and the engine can never disagree
// about where the reader is looking.
import { expect, test, type Frame, type Page } from '@playwright/test';
import { ISLAND } from './ports';

// The proof reads the engine's viewport inside the island frame.
test.skip(({ browserName }) => browserName === 'firefox', 'Playwright Firefox reaches no context in the cross-site island frame');

interface Ev { type: string; phase?: string; caps?: string[] }
interface Harness { __events: Ev[]; __bridge: { request(op: string, args?: unknown): Promise<Record<string, unknown>> } }
interface View { cx: number; cy: number; w: number; h: number; scale: number }
interface Box { x: number; y: number; w: number; h: number }

const events = (page: Page): Promise<Ev[]> => page.evaluate(() => (window as unknown as Harness).__events);
const request = (page: Page, op: string, args?: unknown): Promise<Record<string, unknown>> =>
  page.evaluate(([o, a]) => (window as unknown as Harness).__bridge.request(o as string, a), [op, args] as const);
const refusal = (page: Page, op: string, args?: unknown): Promise<string> =>
  request(page, op, args).then(() => 'ok', (err: Error) => err.message.split('\n')[0].replace(/^.*?page\.evaluate:\s*/, '').replace(/^Error:\s*/, ''));

async function boot(page: Page, frame: 'sch' | 'pcb'): Promise<{ island: Frame; caps: string[] }> {
  await page.goto(`/parent.html?fixture=glasgow&frame=${frame}`);
  await page.waitForFunction(() => (window as unknown as Harness).__events.some((e) => e.type === 'ev.ready' || (e.type === 'ev.state' && (e.phase === 'blocked' || e.phase === 'fatal'))), null, { timeout: 120_000 });
  await expect(page.locator('#state')).toContainText(`opened glasgow.kicad_${frame}`, { timeout: 120_000 });
  const island = page.frames().find((f) => f.url().startsWith(`${ISLAND}/`));
  if (island == null) throw new Error('no island frame');
  return { island, caps: (await events(page)).find((e) => e.type === 'ev.ready')?.caps ?? [] };
}

const viewport = async (f: Frame): Promise<View> =>
  JSON.parse(await f.evaluate(() => (window as unknown as { Module: { kicadCollabGetViewport(): string } }).Module.kicadCollabGetViewport()));
/** The engine's viewport as a box in mm (a board's units are nanometers). */
const boxOf = (v: View): Box => {
  const w = v.w / v.scale / 1e6;
  const h = v.h / v.scale / 1e6;
  return { x: v.cx / 1e6 - w / 2, y: v.cy / 1e6 - h / 2, w, h };
};

test('view.get answers the engine\'s own view, view.set shows a box whole and centered, and the box read back holds the view', async ({ page }) => {
  test.setTimeout(240_000);
  const { island, caps } = await boot(page, 'pcb');
  expect(caps).toContain('viewBox');

  // The fitted board, as the engine has it.
  const fitted = (await request(page, 'view.get')) as unknown as Box;
  const engine = boxOf(await viewport(island));
  for (const k of ['x', 'y', 'w', 'h'] as const) expect(fitted[k]).toBeCloseTo(engine[k], 6);
  expect(Object.keys(fitted).sort()).toEqual(['h', 'w', 'x', 'y']);

  // A part of it: a 20 by 10 mm box inside the fitted view.
  const part: Box = { x: fitted.x + fitted.w * 0.25, y: fitted.y + fitted.h * 0.3, w: 20, h: 10 };
  expect(await request(page, 'view.set', part)).toEqual({});
  const shown = (await request(page, 'view.get')) as unknown as Box;
  // Centered on the box, and all of it in view: one side fits exactly, the other has room.
  expect(shown.x + shown.w / 2).toBeCloseTo(part.x + part.w / 2, 3);
  expect(shown.y + shown.h / 2).toBeCloseTo(part.y + part.h / 2, 3);
  expect(shown.w).toBeGreaterThanOrEqual(part.w - 1e-6);
  expect(shown.h).toBeGreaterThanOrEqual(part.h - 1e-6);
  expect(Math.min(shown.w / part.w, shown.h / part.h)).toBeCloseTo(1, 3);
  expect(shown.w).toBeLessThan(fitted.w);

  // The box a get answered, set again: the view does not move.
  expect(await request(page, 'view.set', shown)).toEqual({});
  const again = (await request(page, 'view.get')) as unknown as Box;
  for (const k of ['x', 'y', 'w', 'h'] as const) expect(again[k]).toBeCloseTo(shown[k], 4);

  // Back to the fitted board by its own box.
  expect(await request(page, 'view.set', fitted)).toEqual({});
  const back = (await request(page, 'view.get')) as unknown as Box;
  for (const k of ['x', 'y', 'w', 'h'] as const) expect(back[k]).toBeCloseTo(fitted[k], 4);

  // Args read closed.
  expect(await refusal(page, 'view.get', { x: 1 })).toContain('bad_args');
  expect(await refusal(page, 'view.set', { x: 1, y: 2, w: 3 })).toContain('bad_args');
  expect(await refusal(page, 'view.set', { x: 1, y: 2, w: 0, h: 4 })).toContain('bad_args');
});

test('a schematic frame lists no viewBox and answers both ops unsupported', async ({ page }) => {
  test.setTimeout(240_000);
  const { caps } = await boot(page, 'sch');
  expect(caps).not.toContain('viewBox');
  expect(await refusal(page, 'view.get')).toContain('unsupported');
  expect(await refusal(page, 'view.set', { x: 1, y: 2, w: 3, h: 4 })).toContain('unsupported');
});
