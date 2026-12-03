// Copyright (C) 2026 Circuit Center Inc
// SPDX-License-Identifier: GPL-3.0-or-later
// tool-start-i over the local pair (PROTOCOL.md, tool.start) on the Glasgow
// fixture: a pcb frame of an engine with kicadStartTool (engine build T19c)
// lists the cap toolStart, tool.start arms the router as KiCad's own toolbar
// button does and reports the tool, a held action answers held and closed
// args bad_args; and the router section reads and takes can_violate_drc,
// KiCad's Allow DRC violations. On an older engine the cap is not listed and
// the op answers unsupported.
import { expect, test, type Frame, type Page } from '@playwright/test';

import { ISLAND } from '../ports';

interface Ev { type: string; name?: string; caps?: string[]; phase?: string }
interface Harness { __events: Ev[]; __bridge: { request(op: string, args?: unknown): Promise<Record<string, unknown>> } }
type Answer = { error?: { code: string; message: string } } & Record<string, unknown>;

const ROUTE = 'pcbnew.InteractiveRouter.SingleTrack';
const SETTINGS_DIALOG = 'pcbnew.InteractiveRouter.SettingsDialog';
const CAP = 'toolStart';
const T19C = 'waits for kicadStartTool (engine build T19c)';

const events = (page: Page): Promise<Ev[]> => page.evaluate(() => (window as unknown as Harness).__events);
const of = async (page: Page, type: string): Promise<Ev[]> => (await events(page)).filter((e) => e.type === type);
const request = (page: Page, op: string, args?: unknown): Promise<Answer> =>
  page.evaluate(async ([o, a]) => {
    try { return await (window as unknown as Harness).__bridge.request(o as string, a); } catch (e) {
      const m = /^([a-z_]+): ([\s\S]*)$/.exec(String((e as { message?: string }).message ?? e));
      return { error: { code: m?.[1] ?? 'thrown', message: m?.[2] ?? String(e) } };
    }
  }, [op, args] as const);

async function open(page: Page, kind: 'sch' | 'pcb'): Promise<{ frame: Frame | null; caps: string[] }> {
  await page.goto(`/parent.html?fixture=glasgow&frame=${kind}`);
  await page.waitForFunction(() => (window as unknown as Harness).__events.some((e) => e.type === 'ev.ready' || (e.type === 'ev.state' && (e.phase === 'blocked' || e.phase === 'fatal'))), null, { timeout: 170_000 });
  expect((await of(page, 'ev.state')).filter((e) => e.phase === 'fatal' || e.phase === 'blocked')).toEqual([]);
  await expect(page.locator('#state')).toContainText(`opened glasgow.kicad_${kind}`, { timeout: 120_000 });
  await page.waitForTimeout(1_500);
  const caps = (await of(page, 'ev.ready'))[0]?.caps ?? [];
  return { frame: page.frames().find((f) => f.url().startsWith(`${ISLAND}/`)) ?? null, caps };
}

const hasStart = (frame: Frame): Promise<boolean> => frame.evaluate(() => typeof (window as unknown as { Module?: Record<string, unknown> }).Module?.kicadStartTool === 'function');

test('pcb: the cap toolStart follows the engine, and tool.start arms the router with no window', async ({ page }) => {
  const { frame, caps } = await open(page, 'pcb');
  expect(frame).not.toBeNull();
  const start = await hasStart(frame!);
  expect(caps.includes(CAP)).toBe(start);
  if (!start) {
    expect((await request(page, 'tool.start', { name: ROUTE })).error?.code).toBe('unsupported');
    return;
  }
  const menus = (await of(page, 'ev.menu')).length;
  const edited = (await of(page, 'ev.edited')).length;
  expect(await request(page, 'tool.start', { name: ROUTE })).toEqual({});
  await page.waitForTimeout(1_200);
  // The engine says which tool is in hand where it reports tools.
  if (caps.includes('activeTool')) await expect.poll(async () => (await of(page, 'ev.tool')).at(-1)?.name, { timeout: 4_000 }).toBe(ROUTE);
  expect((await of(page, 'ev.menu')).length, 'no window of KiCad\'s opens').toBe(menus);
  expect((await of(page, 'ev.edited')).length, 'arming a tool edits nothing').toBe(edited);
  // The checks before the engine.
  expect((await request(page, 'tool.start', { name: 'no' })).error?.code).toBe('bad_args');
  expect((await request(page, 'tool.start', { name: ROUTE, at: 1 })).error?.code).toBe('bad_args');
  expect((await request(page, 'tool.start', { name: 'no.Such.thing' })).error?.code).toBe('unknown_action');
  if (caps.includes('settings:router')) expect((await request(page, 'tool.start', { name: SETTINGS_DIALOG })).error?.code).toBe('held');
});

test('pcb build T19c: the router reads and takes Allow DRC violations', async ({ page }) => {
  const { frame, caps } = await open(page, 'pcb');
  test.skip(!caps.includes('settings:router') || !(await hasStart(frame!)), T19C);
  const router = await request(page, 'settings.get', { section: 'router' });
  expect(router.error).toBeUndefined();
  expect(typeof router.can_violate_drc).toBe('boolean');
  const next = router.can_violate_drc !== true;
  const set = await request(page, 'settings.set', { section: 'router', value: { mode: 0, can_violate_drc: next } });
  expect(set.error).toBeUndefined();
  const after = await request(page, 'settings.get', { section: 'router' });
  expect(after.mode).toBe(0);
  expect(after.can_violate_drc).toBe(next);
  await request(page, 'settings.set', { section: 'router', value: { can_violate_drc: !next } });
  expect((await request(page, 'settings.get', { section: 'router' })).can_violate_drc).toBe(!next);
});
