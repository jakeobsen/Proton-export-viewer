// SPDX-License-Identifier: AGPL-3.0-or-later
// The gate mode's deadlines: its window's first load, and its calls into
// main's sources and core, each end by the step deadline. A launch whose
// load never finishes, or whose core never answers, writes an error result
// within the step time and quits, instead of waiting until the runner kills it.

import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { GateConfig } from '../../src/testhooks/gate-config';
import {
  Timeout,
  boundedCalls,
  firstLoad,
  gateBatches,
  within,
} from '../../src/testhooks/gate-wait';
import { createWorkspace } from '../../tools/bench/workspace.mjs';
import { testDir } from '../paths';

const fake = vi.hoisted(() => ({
  quit: { count: 0 },
  window: null as unknown,
}));

vi.mock('electron', () => ({
  app: {
    getVersion: () => '0.0.0',
    getPath: () => '/nonexistent',
    isPackaged: false,
    quit: () => {
      fake.quit.count += 1;
    },
  },
  screen: { getDisplayMatching: () => ({ displayFrequency: 60 }) },
}));

vi.mock('../../src/main/windows', () => ({
  createAppWindow: () => fake.window,
}));

const { runGate } = await import('../../src/testhooks/gate');
type AppContext = import('../../src/main/context').AppContext;
type WindowEventRecorder = import('../../src/testhooks/window-events').WindowEventRecorder;

const never = <T>(): Promise<T> => new Promise<T>(() => {});

const loading = (busy: boolean) => Object.assign(new EventEmitter(), { isLoading: () => busy });
const listeners = (e: EventEmitter) =>
  e.listenerCount('did-finish-load') + e.listenerCount('did-fail-load');

describe("the gate window's first load", () => {
  it('ends when the load finishes, and at once when nothing is loading', async () => {
    await firstLoad(loading(false), 60_000);
    const contents = loading(true);
    let settled = false;
    const done = firstLoad(contents, 60_000).then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    contents.emit('did-finish-load');
    await done;
    expect(listeners(contents)).toBe(0);
  });

  it('ends a load that never finishes at the deadline, with an error', async () => {
    const contents = loading(true);
    const started = performance.now();
    await expect(firstLoad(contents, 50)).rejects.toThrow('timed out: shell load');
    expect(performance.now() - started).toBeGreaterThanOrEqual(40);
    expect(listeners(contents)).toBe(0);
  });

  it('ends with an error when the page fails to load, not when a subframe does', async () => {
    const contents = loading(true);
    const outcome = firstLoad(contents, 60_000).then(
      () => 'loaded',
      (err: Error) => err.message,
    );
    contents.emit('did-fail-load', {}, -2, 'failed', 'about:blank', false);
    contents.emit('did-fail-load', {}, -3, 'aborted', 'app://shell/', true);
    expect(await outcome).toBe('shell load failed: -3');
    expect(listeners(contents)).toBe(0);
  });
});

describe("the gate's calls into main and core", () => {
  it('pass an answer or a failure through, and end a wait with no answer at the deadline', async () => {
    expect(await within(Promise.resolve(7), 50, 'x')).toBe(7);
    await expect(within(Promise.reject(new Error('no')), 50, 'x')).rejects.toThrow('no');
    const started = performance.now();
    const late = within(never<number>(), 50, 'the answer');
    await expect(late).rejects.toThrow(Timeout);
    await expect(late).rejects.toThrow('timed out: the answer');
    expect(performance.now() - started).toBeGreaterThanOrEqual(40);
  });

  it('end each of the index, restore and core calls at the deadline when nothing answers', async () => {
    const asked: string[] = [];
    const calls = boundedCalls(
      {
        sources: {
          queryIndex: (q: { op: string }) => {
            asked.push(q.op);
            return never();
          },
          restore: () => {
            asked.push('restore');
            return never();
          },
        },
        core: {
          request: (c: { type: string }) => {
            asked.push(c.type);
            return never();
          },
        },
      } as unknown as Parameters<typeof boundedCalls>[0],
      50,
    );
    const outcomes = await Promise.allSettled([
      calls.queryIndex({ op: 'totals' }),
      calls.restore(),
      calls.request({ type: 'test', action: 'gate-batches' }),
    ]);
    expect(
      outcomes.map((o) => (o.status === 'rejected' ? (o.reason as Error).message : 'ok')),
    ).toEqual(['timed out: index totals', 'timed out: restore', 'timed out: core test']);
    expect(asked).toEqual(['totals', 'restore', 'test']);
  });
});

describe("core's batch times", () => {
  it('are none when core has none, and end the launch when core never answers', async () => {
    const answer = (r: Promise<unknown>) =>
      ({ request: () => r }) as unknown as Parameters<typeof gateBatches>[0];
    expect(await gateBatches(answer(Promise.resolve({ ok: true, data: [3, 4] })))).toEqual([3, 4]);
    expect(await gateBatches(answer(Promise.resolve({ ok: false })))).toBeNull();
    expect(await gateBatches(answer(Promise.reject(new Error('no such action'))))).toBeNull();
    const silent = boundedCalls(
      { sources: {}, core: { request: () => never() } } as unknown as Parameters<
        typeof boundedCalls
      >[0],
      50,
    );
    await expect(gateBatches(silent)).rejects.toThrow('timed out: core test');
  });
});

describe('a gate launch', () => {
  const STEP_MS = 300;

  function setup(contents: EventEmitter) {
    const parent = testDir('gate-waits');
    const corpus = join(parent, 'corpus');
    mkdirSync(corpus, { recursive: true });
    const nonce = randomBytes(8).toString('hex');
    const workspace = createWorkspace(join(parent, 'ws'), nonce, []);
    const config: GateConfig = {
      nonce,
      workspace,
      mode: 'fresh',
      root: corpus,
      capBytes: 300_000_000,
      stepMs: STEP_MS,
      frameMs: 250,
      rafProbes: 0,
      cadenceFrames: 0,
      scrollSteps: 0,
      scrollWaitMs: 100,
      graceMs: 0,
      settleMs: 0,
      idleMs: 0,
      sample: null,
    };
    const file = join(parent, 'config.json');
    writeFileSync(file, JSON.stringify(config));
    fake.window = {
      win: {
        webContents: contents,
        getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
        isVisible: () => false,
        isFocused: () => false,
      },
    };
    const restored: string[] = [];
    const ctx = {
      core: { testInit: undefined, request: () => never() },
      sources: {
        setAccess: () => {},
        view: () => ({ active: null }),
        // Restoring waits on core, which never answers.
        restore: () => {
          restored.push('asked');
          return never();
        },
        queryIndex: () => never(),
      },
      log: { write: () => {} },
    } as unknown as AppContext;
    const events = { events: () => [] } as unknown as WindowEventRecorder;
    const result = () =>
      JSON.parse(readFileSync(join(workspace, `gate-result-${nonce}.json`), 'utf8')) as {
        ok: boolean;
        error?: string;
      };
    return { ctx, events, argv: [`--pev-gate=${file}`], result, restored };
  }

  function shellContents(busy: boolean) {
    let throttled = true;
    return Object.assign(loading(busy), {
      getBackgroundThrottling: () => throttled,
      setBackgroundThrottling: (on: boolean) => {
        throttled = on;
      },
      send: () => {},
      executeJavaScript: (code: string) => {
        if (code.includes('state().generation')) return Promise.resolve(true);
        if (code.includes('gate.timeOrigin()')) return Promise.resolve(performance.timeOrigin);
        return never();
      },
    });
  }

  it('whose window never finishes loading ends with an error result within the step time', async () => {
    const quits = fake.quit.count;
    const { ctx, events, argv, result, restored } = setup(shellContents(true));
    const started = performance.now();
    await runGate(ctx, argv, events);
    const took = performance.now() - started;
    expect(result()).toMatchObject({ ok: false, error: 'timed out: shell load' });
    expect(took).toBeGreaterThanOrEqual(STEP_MS - 10);
    expect(took).toBeLessThan(STEP_MS + 2000);
    expect(restored).toEqual([]);
    expect(fake.quit.count).toBe(quits + 1);
  });

  it('whose core never answers ends with an error result within the step time', async () => {
    const quits = fake.quit.count;
    const { ctx, events, argv, result, restored } = setup(shellContents(false));
    const started = performance.now();
    await runGate(ctx, argv, events);
    const took = performance.now() - started;
    expect(restored).toEqual(['asked']);
    expect(result()).toMatchObject({ ok: false, error: 'timed out: restore' });
    expect(took).toBeGreaterThanOrEqual(STEP_MS - 10);
    expect(took).toBeLessThan(STEP_MS + 2000);
    expect(fake.quit.count).toBe(quits + 1);
  });
});
