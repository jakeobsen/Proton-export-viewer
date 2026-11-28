// SPDX-License-Identifier: AGPL-3.0-or-later
// How often the index reports its progress: at once for a change that must
// show now, else at most every PROGRESS_MS with one report after the last
// change, timed on the monotonic clock so a wall clock set back never holds
// it up.

import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { scanRun } from '../../src/core/containment';
import { IndexService, PROGRESS_MS } from '../../src/core/index/service';
import { openDb } from '../../src/core/index/sql';
import type { Logger } from '../../src/shared/log/writer';
import { writeExport } from '../exports';
import { InlineThread, STAMP, storedChange } from '../index-helpers';
import { testDir } from '../paths';

const silent: Logger = { log: () => {}, error: () => {}, warn: () => {}, info: () => {} };

function service(onChange: () => void) {
  const s = new IndexService({
    indexDir: '/nonexistent',
    stamp: STAMP,
    root: '',
    log: silent,
    thread: (role) => new InlineThread(role),
    isCurrent: () => true,
    onChange,
  });
  // The progress report, as phase 1 calls it after each batch.
  const report = (now = false) => (s as unknown as { report(now?: boolean): void }).report(now);
  return { s, report };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('progress reports', () => {
  it('come at most every PROGRESS_MS, with one more after the last change', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
    let reports = 0;
    const { report } = service(() => (reports += 1));
    report();
    expect(reports).toBe(1);
    report();
    report();
    expect(reports).toBe(1);
    vi.advanceTimersByTime(PROGRESS_MS - 1);
    expect(reports).toBe(1);
    // The changes since the last report are reported once their time is up.
    vi.advanceTimersByTime(1);
    expect(reports).toBe(2);
    vi.advanceTimersByTime(10 * PROGRESS_MS);
    expect(reports).toBe(2);
    // A change that must show now (a phase or condition) doesn't wait.
    report(true);
    expect(reports).toBe(3);
  });

  it('are not held up when the wall clock is set back', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
    let reports = 0;
    const { report } = service(() => (reports += 1));
    report();
    vi.setSystemTime(Date.now() - 3_600_000);
    report();
    vi.advanceTimersByTime(PROGRESS_MS);
    expect(reports).toBe(2);
  });

  it('stop once the index is closed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
    let reports = 0;
    const { s, report } = service(() => (reports += 1));
    report();
    report();
    await s.close();
    vi.advanceTimersByTime(PROGRESS_MS);
    expect(reports).toBe(1);
  });
});

describe('the change time in progress', () => {
  it('progress carries the stored time from open, and the new one after a changing commit', async () => {
    const dir = testDir('progress-changed');
    const run = realpathSync(writeExport(join(dir, 'export'), { seed: 7, messages: 10 }).run);
    const indexDir = join(dir, 'index');
    const open = () =>
      new IndexService({
        indexDir,
        stamp: STAMP,
        root: run,
        log: silent,
        thread: (role) => new InlineThread(role),
        isCurrent: () => true,
      });
    const stored = (s: IndexService) => {
      const db = openDb(s.dbPath, true);
      try {
        return storedChange(db);
      } finally {
        db.close();
      }
    };
    const before = Date.now();
    const first = open();
    expect(first.progress.changedAt).toBeNull();
    const opened = await first.open(null);
    const made = first.progress.changedAt!;
    expect(made).toBeGreaterThanOrEqual(before);
    expect(stored(first)).toBe(made);
    // Later than the index was made, so a commit can't share its time.
    await new Promise((r) => setTimeout(r, 5));
    await first.startIndexing(scanRun(run));
    expect(first.progress.changedAt).toBeGreaterThan(made);
    expect(first.progress.changedAt).toBe(stored(first));
    const at = first.progress.changedAt;
    await first.close();

    // Opened again: the stored time, before anything is written.
    const second = open();
    await second.open(opened.dbUuid);
    expect(second.progress.changedAt).toBe(at);
    await second.close();
    // Read-only, for an unavailable export: the same.
    const third = open();
    await third.open(opened.dbUuid, false);
    expect(third.progress.changedAt).toBe(at);
    await third.close();
  });
});
