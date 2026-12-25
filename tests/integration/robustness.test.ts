import { describe, expect, it, vi } from 'vitest';
import { BatchTimeoutError, PriorityAging, Scheduler, type Adapter, type BatchResult, type PCB } from '@frameslice/core';

/** Adapter that finishes every batch at once, except the frames listed in `hang`. */
function adapter(hang: Set<number> = new Set()): Adapter & { batches: string[][] } {
  const batches: string[][] = [];
  return {
    batches,
    runBatch(batch: readonly PCB[], frame: number): Promise<BatchResult> {
      batches.push(batch.map(j => j.name));
      if (hang.has(frame)) return new Promise(() => {});
      return Promise.resolve({ frame, perJobMs: new Map(batch.map(j => [j.id, 1])), totalMs: batch.length });
    },
  };
}

const flush = () => new Promise(r => setTimeout(r, 0));

describe('batch watchdog', () => {
  it('a batch that never finishes is failed after batchTimeoutMs and the loop keeps going', async () => {
    vi.useFakeTimers();
    try {
      const a = adapter(new Set([0]));
      const s = new Scheduler({ policy: new PriorityAging(), adapter: a, frameBudgetMs: 16, maxInFlight: 1, batchTimeoutMs: 500 });
      s.register({ name: 'a', handle: null });
      const errors: unknown[] = [];
      s.on('error', e => errors.push(e));
      s.tick();
      expect(s.tick().deferred).toBe(true); // the hung batch holds the only slot
      await vi.advanceTimersByTimeAsync(600);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toBeInstanceOf(BatchTimeoutError);
      expect(s.inFlightCount).toBe(0);
      const r = s.tick();
      expect(r.deferred).toBe(false);
      expect(r.batch).toHaveLength(1);
      expect(s.getJob('a')!.state).toBe('SUBMITTED');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a runBatch that throws synchronously is reported, not thrown out of tick()', async () => {
    const s = new Scheduler({
      policy: new PriorityAging(),
      adapter: {
        runBatch() {
          throw new Error('boom');
        },
      },
      frameBudgetMs: 16,
    });
    s.register({ name: 'a', handle: null });
    const errors: unknown[] = [];
    s.on('error', e => errors.push(e));
    expect(() => s.tick()).not.toThrow();
    await flush();
    s.tick();
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(s.getJob('a')!.state).not.toBe('COMPLETED');
  });
});

describe('jobs with no work wait in BLOCKED (like waiting for I/O)', () => {
  it('is not picked and does not age while it has no work, and runs once it has', async () => {
    const a = adapter();
    const s = new Scheduler({ policy: new PriorityAging(), adapter: a, frameBudgetMs: 16 });
    let pending = 0;
    s.register({ name: 'chunks', priority: 5, hasWork: () => pending > 0, handle: null });
    s.register({ name: 'sky', handle: null });
    for (let i = 0; i < 10; i++) {
      s.tick();
      await flush();
    }
    const chunks = s.getJob('chunks')!;
    expect(chunks.state).toBe('BLOCKED');
    expect(chunks.waitingFor).toBe('work');
    expect(chunks.served).toBe(0);
    expect(chunks.maxWaitFrames).toBe(0);
    expect(a.batches.every(b => !b.includes('chunks'))).toBe(true);

    pending = 2;
    s.tick();
    expect(chunks.state).toBe('SUBMITTED');
    expect(chunks.waitingFor).toBe(null);
    await flush();
    pending = 0;
    s.tick();
    expect(chunks.state).toBe('BLOCKED');
    expect(chunks.served).toBe(1);
  });

  it('mandatory jobs ignore hasWork', () => {
    const s = new Scheduler({ policy: new PriorityAging(), adapter: adapter(), frameBudgetMs: 16 });
    s.register({ name: 'draw', mandatory: true, hasWork: () => false, handle: null });
    expect(s.tick().batch).toHaveLength(1);
  });
});

describe('registering a name again', () => {
  const make = () => {
    const a = adapter();
    return { a, s: new Scheduler({ policy: new PriorityAging(), adapter: a, frameBudgetMs: 16 }) };
  };

  it('replaces a terminated job, even while its last batch is in flight', async () => {
    const { a, s } = make();
    const old = s.register({ name: 'boss', handle: null });
    s.tick();
    s.terminate('boss'); // its batch has not settled yet
    const fresh = s.register({ name: 'boss', handle: null });
    await flush();
    s.tick();
    expect(s.getJobs()).toEqual([fresh]);
    expect(fresh.served).toBe(0); // the old batch is not credited to the new job
    expect(old.state).toBe('TERMINATED');
    expect(a.batches).toEqual([['boss'], ['boss']]);
  });

  it('points jobs that depend on the name at the new job', async () => {
    const { a, s } = make();
    s.register({ name: 'depth', handle: null });
    const fog = s.register({ name: 'fog', deps: ['depth'], handle: null });
    s.tick();
    await flush();
    s.terminate('depth');
    s.tick();
    await flush();
    expect(fog.state).toBe('BLOCKED');
    const depth = s.register({ name: 'depth', handle: null });
    s.tick();
    expect(fog.deps).toEqual([depth.id]);
    expect(a.batches.at(-1)).toContain('depth');
  });

  it('still throws while the first job is live', () => {
    const { s } = make();
    s.register({ name: 'boss', handle: null });
    expect(() => s.register({ name: 'boss', handle: null })).toThrow('already registered');
  });
});
