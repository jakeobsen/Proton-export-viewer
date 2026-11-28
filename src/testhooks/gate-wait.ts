// SPDX-License-Identifier: AGPL-3.0-or-later
// The gate's waits on its window's first load and on main and core, each
// with a deadline, apart from Electron so they can be tested on their own.

import type { AppContext } from '../main/context';

/** A wait that ran past its deadline. */
export class Timeout extends Error {}

/** `p`'s outcome, or a Timeout naming `what` once `ms` pass without one. */
export function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Timeout(`timed out: ${what}`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

type Sources = AppContext['sources'];
type Core = AppContext['core'];

/** The calls the gate makes into main's sources and core. */
export interface GateCalls {
  queryIndex: Sources['queryIndex'];
  restore: Sources['restore'];
  request: Core['request'];
}

/**
 * Main's and core's calls for the gate, each ended by a Timeout after `ms`.
 * A core that stops answering ends the launch with an error result.
 */
export function boundedCalls(
  ctx: { sources: Pick<Sources, 'queryIndex' | 'restore'>; core: Pick<Core, 'request'> },
  ms: number,
): GateCalls {
  return {
    queryIndex: (query) => within(ctx.sources.queryIndex(query), ms, `index ${query.op}`),
    restore: () => within(ctx.sources.restore(), ms, 'restore'),
    request: (call) => within(ctx.core.request(call), ms, `core ${call.type}`),
  };
}

/**
 * Core's phase 1 batch times. None when core has none to give; a Timeout
 * when it doesn't answer, so the launch ends with an error result.
 */
export async function gateBatches(calls: Pick<GateCalls, 'request'>): Promise<unknown> {
  const r = await calls.request({ type: 'test', action: 'gate-batches' }).catch((err: unknown) => {
    if (err instanceof Timeout) throw err;
    return null;
  });
  return r?.ok ? (r.data ?? null) : null;
}

/** What the wait needs of a window's web contents. */
export interface Loading {
  isLoading(): boolean;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off(event: string, listener: (...args: unknown[]) => void): unknown;
}

/**
 * Resolves once the contents have finished loading, at once when they aren't
 * loading. A main-frame load that fails or is abandoned, or no finished load
 * within `ms`, rejects, so the run ends with an error result instead of
 * waiting on.
 */
export function firstLoad(contents: Loading, ms: number): Promise<void> {
  if (!contents.isLoading()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const end = (err?: Error): void => {
      clearTimeout(timer);
      contents.off('did-finish-load', finished);
      contents.off('did-fail-load', failed);
      if (err) reject(err);
      else resolve();
    };
    const finished = (): void => end();
    // (event, errorCode, errorDescription, validatedURL, isMainFrame): a
    // subframe's failure leaves the page loading.
    const failed = (...args: unknown[]): void => {
      if (args[4] !== true) return;
      end(new Error(`shell load failed: ${String(args[1])}`));
    };
    const timer = setTimeout(() => end(new Timeout('timed out: shell load')), ms);
    contents.on('did-finish-load', finished);
    contents.on('did-fail-load', failed);
  });
}
