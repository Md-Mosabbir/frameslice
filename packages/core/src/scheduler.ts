import { ema } from './estimator';
import { assertAcyclic, depsSatisfied, topoSort } from './eligibility';
import { Emitter } from './events';
import { findDeadlock, pickVictim } from './locks';
import { requestSafe, resourceTable, safetyCheck } from './bankers';
import { computeMetrics, type Metrics } from './metrics';
import { createPCB, transition } from './pcb';
import type {
  Adapter,
  BankerFrame,
  BatchResult,
  Deadlock,
  Decision,
  DecisionOutcome,
  FrameRecord,
  JobSpec,
  PCB,
  Policy,
  SchedContext,
  State,
  TransitionEvent,
} from './types';

export interface SchedulerOptions {
  policy: Policy;
  adapter: Adapter;
  /** Frame-time budget in ms that the batch is planned against. */
  frameBudgetMs: number;
  /** Max batches submitted but not finished. Default 2. */
  maxInFlight?: number;
  /** EMA weight for new measurements. Default 0.3. */
  emaAlpha?: number;
  /** Cost guess for jobs with no costHintMs. Default 1 ms. */
  defaultCostMs?: number;
  /** Clock for overhead measurement; injectable for tests. */
  now?: () => number;
  /** Frame records kept for metrics and the dashboard. Default 5000. */
  traceLimit?: number;
  /** A batch that has not finished after this many ms counts as failed: its
   * jobs go back to READY and an 'error' is emitted, so one lost batch (a
   * lost GPU device, a fence that never signals) cannot hold a slot of
   * maxInFlight forever and freeze the frame loop. 0 turns it off. Default 3000. */
  batchTimeoutMs?: number;
  /** What to do when jobs deadlock on locks: 'preempt' takes the locks back
   * from one job in the cycle (it retries later), 'wait' only reports it.
   * Default 'preempt'. */
  deadlockRecovery?: DeadlockRecovery;
  /** A job estimated larger than the whole budget runs alone only after it
   * has waited this many frames, so a heavy job cannot add a long frame
   * every time it reaches the head of the queue. Default 0 (no wait). */
  oversizeWaitFrames?: number;
}

export type DeadlockRecovery = 'preempt' | 'wait';
/** 'bankers' grants a resource unit only if a safe order remains (Banker's algorithm); 'none' grants any free unit. */
export type DeadlockAvoidance = 'none' | 'bankers';

/** Emitted on 'error' when a batch took longer than batchTimeoutMs. */
export class BatchTimeoutError extends Error {
  constructor(
    readonly frame: number,
    ms: number,
  ) {
    super(`Batch of frame ${frame} did not finish within ${ms} ms`);
    this.name = 'BatchTimeoutError';
  }
}

export type SchedulerEvents = {
  transition: TransitionEvent;
  frame: FrameRecord;
  settled: FrameRecord;
  error: unknown;
};

/**
 * Cooperative frame scheduler. Call tick() once per animation frame.
 * Decisions happen only here, between batches: nothing is ever preempted.
 */
export class Scheduler {
  readonly events = new Emitter<SchedulerEvents>();
  policy: Policy;
  frameBudgetMs: number;
  /**
   * Multiplies the budget when planning a batch. A pacing controller (see
   * HeadroomGate) raises it while frames reach the screen on time and lowers
   * it back to 1 when they come late, so cost estimates that read high (some
   * GPUs report waits as GPU time) cannot leave jobs out of frames that had
   * room. 1 plans against frameBudgetMs as given.
   */
  budgetScale = 1;
  deadlockRecovery: DeadlockRecovery;
  /** Deadlock avoidance for resource requests (see DeadlockAvoidance). */
  avoidance: DeadlockAvoidance = 'none';
  /** Units of each resource type; a type not listed has one unit. */
  resources: Record<string, number> = {};
  oversizeWaitFrames: number;

  private readonly adapter: Adapter;
  private readonly maxInFlight: number;
  private readonly alpha: number;
  private readonly defaultCostMs: number;
  private readonly now: () => number;
  private readonly traceLimit: number;
  private readonly batchTimeoutMs: number;

  private readonly jobs: PCB[] = [];
  private readonly byId = new Map<number, PCB>();
  private readonly byName = new Map<string, PCB>();
  private readonly pendingDeps = new Map<number, string[]>();
  private readonly trace: FrameRecord[] = [];
  private readonly completed: BatchResult[] = [];
  /** Job ids of every batch still on the GPU, by frame. Kept apart from the
   * trace so resetStats() or trace trimming can never strand jobs in SUBMITTED. */
  private readonly pending = new Map<number, number[]>();
  private readonly inFlight = new Set<Promise<void>>();
  /** A job that just lost its locks to break a deadlock sits out one frame,
   * so the job it was blocking takes the freed lock first. */
  private readonly backoff = new Map<number, number>();
  private graphDirty = false;
  private nextId = 0;
  private frame = 0;

  constructor(opts: SchedulerOptions) {
    this.policy = opts.policy;
    this.adapter = opts.adapter;
    this.frameBudgetMs = opts.frameBudgetMs;
    this.maxInFlight = opts.maxInFlight ?? 2;
    this.alpha = opts.emaAlpha ?? 0.3;
    this.defaultCostMs = opts.defaultCostMs ?? 1;
    this.now = opts.now ?? (() => globalThis.performance.now());
    this.traceLimit = opts.traceLimit ?? 5000;
    this.batchTimeoutMs = opts.batchTimeoutMs ?? 3000;
    this.deadlockRecovery = opts.deadlockRecovery ?? 'preempt';
    this.oversizeWaitFrames = opts.oversizeWaitFrames ?? 0;
  }

  /** The budget this frame is planned against: frameBudgetMs times budgetScale. */
  get effectiveBudgetMs(): number {
    return this.frameBudgetMs * Math.max(1, this.budgetScale);
  }

  /** Zero the counters and trace (e.g. after switching policy in the demo),
   * so metrics describe only what happened since. Jobs and states are kept. */
  resetStats(): void {
    this.trace.length = 0;
    for (const j of this.jobs) {
      j.served = 0;
      j.totalMs = 0;
      j.maxWaitFrames = j.waitFrames;
    }
  }

  private record(r: FrameRecord): void {
    this.trace.push(r);
    // Drop the oldest quarter in one go so a long-running demo stays bounded.
    if (this.trace.length > this.traceLimit) this.trace.splice(0, Math.ceil(this.traceLimit / 4));
  }

  /** Adds a job in state NEW. It is admitted to READY at the next tick.
   * The name of a terminated job can be used again; the new job replaces it. */
  register<H>(spec: JobSpec<H>): PCB<H> {
    const old = this.byName.get(spec.name);
    if (old && old.state !== 'TERMINATED') throw new Error(`Job "${spec.name}" is already registered`);
    if (old) this.forget(old);
    const pcb = createPCB(this.nextId++, spec, this.frame, this.defaultCostMs);
    this.jobs.push(pcb);
    this.byId.set(pcb.id, pcb);
    this.byName.set(pcb.name, pcb);
    this.pendingDeps.set(pcb.id, spec.deps ?? []);
    this.graphDirty = true;
    return pcb;
  }

  terminate(name: string): void {
    const pcb = this.byName.get(name);
    if (!pcb || pcb.state === 'TERMINATED') return;
    this.releaseLocks(pcb);
    this.move(pcb, 'TERMINATED');
  }

  /**
   * Changes the locks a job needs. Locks it holds are given back first, and
   * a job waiting on a lock goes back to READY to start over.
   */
  setLocks(name: string, locks: readonly string[]): void {
    const pcb = this.byName.get(name);
    if (!pcb || pcb.state === 'TERMINATED') return;
    this.releaseLocks(pcb);
    pcb.locks = [...locks];
    if (pcb.state === 'BLOCKED' && pcb.waitingFor === 'lock') {
      pcb.waitingFor = null;
      this.move(pcb, 'READY');
    }
  }

  /**
   * Breaks the current deadlock, if any, by taking every lock back from one
   * job in the cycle. Works while paused too. Returns the job, or null.
   */
  breakDeadlock(): PCB | null {
    const dl = findDeadlock(this.jobs, this.resources);
    if (!dl) return null;
    const victim = this.preempt(dl);
    const last = this.trace.at(-1);
    if (last?.deadlock) last.deadlock.broken = victim.id;
    return victim;
  }

  /** Runs one scheduling decision. Returns the frame record. */
  tick(): FrameRecord {
    const frame = this.frame++;
    const t0 = this.now();
    if (this.graphDirty) this.resolveGraph();

    this.settle(frame);
    this.admit(frame);
    this.parkIdle(frame);
    const banker = this.acquireLocks(frame);
    const deadlock = this.detectDeadlock();

    const record: FrameRecord = {
      frame,
      budgetMs: this.effectiveBudgetMs,
      deferred: false,
      batch: [],
      predictedMs: 0,
      actualMs: null,
      overheadMs: 0,
      timeMs: t0,
      ...(deadlock ? { deadlock } : {}),
      ...(banker ? { banker } : {}),
    };

    if (this.inFlight.size >= this.maxInFlight || this.adapter.busy?.() === true) {
      record.deferred = true;
      record.decisions = this.jobs
        .filter(j => j.state !== 'TERMINATED')
        .map(j => this.decision(j, j.state === 'SUBMITTED' ? 'in-flight' : 'deferred', this.frameBudgetMs));
      this.ageWaiting(new Set());
      record.overheadMs = this.now() - t0;
      this.record(record);
      this.events.emit('frame', record);
      return record;
    }

    const decided = new Map<number, Decision>();
    const batch = this.pickBatch(frame, decided);
    const picked = new Set(batch.map(j => j.id));

    // Unpicked READY jobs whose deps are missing become BLOCKED; everyone
    // left waiting ages by one frame.
    for (const j of this.jobs) {
      if (j.state === 'READY' && !picked.has(j.id) && !depsSatisfied(j, this.byId, batch)) {
        j.waitingFor = 'deps';
        this.move(j, 'BLOCKED', frame);
      }
    }
    this.ageWaiting(picked);

    const ordered = topoSort(batch);
    for (const j of ordered) {
      j.waitFrames = 0;
      j.lastServedFrame = frame;
      this.move(j, 'SUBMITTED', frame);
    }
    record.batch = ordered.map(j => j.id);
    record.decisions = this.collectDecisions(decided);
    record.predictedMs = ordered.reduce((a, j) => a + j.costEstMs, 0);

    this.policy.onFrameEnd?.(this.jobs, frame);

    if (ordered.length > 0) this.submit(ordered, frame);
    record.overheadMs = this.now() - t0;
    this.record(record);
    this.events.emit('frame', record);
    return record;
  }

  /** Resolves when every submitted batch has finished. Then call tick() or settleNow(). */
  async idle(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.all([...this.inFlight]);
  }

  /** Applies finished batches without scheduling a new frame (useful at the end of a run). */
  settleNow(): void {
    this.settle(this.frame);
  }

  getJobs(): readonly PCB[] {
    return this.jobs;
  }

  getJob(name: string): PCB | undefined {
    return this.byName.get(name);
  }

  getTrace(): readonly FrameRecord[] {
    return this.trace;
  }

  get inFlightCount(): number {
    return this.inFlight.size;
  }

  metrics(): Metrics {
    return computeMetrics(this.trace, this.jobs, this.frame);
  }

  on<K extends keyof SchedulerEvents>(event: K, handler: (p: SchedulerEvents[K]) => void): () => void {
    return this.events.on(event, handler);
  }

  // ---- internals ----

  /** Drops a terminated job. If its last batch is still running, settle() skips it. */
  private forget(pcb: PCB): void {
    this.jobs.splice(this.jobs.indexOf(pcb), 1);
    this.byId.delete(pcb.id);
    this.byName.delete(pcb.name);
    this.pendingDeps.delete(pcb.id);
    this.backoff.delete(pcb.id);
  }

  private resolveGraph(): void {
    for (const j of this.jobs) {
      const names = this.pendingDeps.get(j.id) ?? [];
      j.deps = names.map(n => {
        const dep = this.byName.get(n);
        if (!dep) throw new Error(`Job "${j.name}" depends on unknown job "${n}"`);
        return dep.id;
      });
    }
    assertAcyclic(this.jobs);
    this.graphDirty = false;
  }

  private admit(frame: number): void {
    for (const j of this.jobs) {
      if (j.state === 'NEW') this.move(j, 'READY', frame);
      else if (j.state === 'BLOCKED' && j.waitingFor !== 'lock' && depsSatisfied(j, this.byId, []) && this.hasWork(j)) {
        j.waitingFor = null;
        this.move(j, 'READY', frame);
      }
    }
  }

  private hasWork(j: PCB): boolean {
    if (!j.hasWork) return true;
    try {
      return j.hasWork();
    } catch {
      return true;
    }
  }

  /** READY jobs with nothing to do wait in BLOCKED until they have work. */
  private parkIdle(frame: number): void {
    for (const j of this.jobs) {
      if (j.state === 'READY' && j.hasWork && !this.hasWork(j)) {
        this.releaseLocks(j);
        j.waitingFor = 'work';
        this.move(j, 'BLOCKED', frame);
      }
    }
  }

  /**
   * Each job that needs resources takes the next unit on its list, one per
   * frame, and keeps it (hold and wait). A job missing any unit waits in
   * BLOCKED; with all of them it is READY and can be picked. The job that has
   * waited longest asks first, so a free unit goes to whoever wanted it
   * longest. With Banker's algorithm on, a free unit is granted only if a
   * safe order still exists afterwards; otherwise the request waits.
   */
  private acquireLocks(frame: number): BankerFrame | null {
    const inUse = new Map<string, number>();
    for (const j of this.jobs) for (const l of j.held) inUse.set(l, (inUse.get(l) ?? 0) + 1);
    const units = (t: string) => Math.max(1, this.resources[t] ?? 1);
    const bankers = this.avoidance === 'bankers';
    const denied: { id: number; lock: string }[] = [];
    const granted: { id: number; lock: string }[] = [];
    const askers = this.jobs.filter(j => j.locks.length > 0).sort((a, b) => b.waitFrames - a.waitFrames || a.id - b.id);
    for (const j of askers) {
      if (j.locks.length === 0 || j.mandatory) continue;
      const waiting = j.state === 'BLOCKED' && j.waitingFor === 'lock';
      if (j.state !== 'READY' && !waiting) continue;
      const next = j.locks[j.held.length];
      const sittingOut = (this.backoff.get(j.id) ?? -1) >= frame;
      if (next !== undefined && (inUse.get(next) ?? 0) < units(next) && !sittingOut) {
        let ok = true;
        if (bankers) {
          const t = resourceTable(this.jobs, this.resources);
          const row = t.jobs.indexOf(j.id);
          const req = t.types.map(r => (r === next ? 1 : 0));
          ok = row >= 0 && requestSafe(row, req, t.available, t.max, t.alloc).safe;
        }
        if (ok) {
          j.held.push(next);
          inUse.set(next, (inUse.get(next) ?? 0) + 1);
          granted.push({ id: j.id, lock: next });
        } else denied.push({ id: j.id, lock: next });
      }
      const missing = j.locks[j.held.length] ?? null;
      j.wantsLock = missing;
      if (missing === null && waiting) {
        j.waitingFor = null;
        this.move(j, 'READY', frame);
      } else if (missing !== null && j.state === 'READY') {
        j.waitingFor = 'lock';
        this.move(j, 'BLOCKED', frame);
      }
    }
    if (!bankers || !this.jobs.some(j => j.locks.length > 0)) return null;
    const t = resourceTable(this.jobs, this.resources);
    const check = safetyCheck(t.available, t.max, t.alloc);
    return { denied, granted, safeSequence: check.safe ? check.sequence.map(i => t.jobs[i]!) : null };
  }

  /** Finds a wait-for cycle and, under 'preempt', breaks it at once. */
  private detectDeadlock(): Deadlock | null {
    const dl = findDeadlock(this.jobs, this.resources);
    if (dl && this.deadlockRecovery === 'preempt') dl.broken = this.preempt(dl).id;
    return dl;
  }

  /** Takes every lock back from the cheapest job in the cycle. It keeps
   * waiting and starts taking its locks again from the first one. */
  private preempt(dl: Deadlock): PCB {
    const victim = pickVictim(dl.cycle.map(id => this.byId.get(id)!));
    this.releaseLocks(victim);
    victim.wantsLock = victim.locks[0] ?? null;
    this.backoff.set(victim.id, this.frame);
    return victim;
  }

  private releaseLocks(j: PCB): void {
    j.held.length = 0;
    j.wantsLock = null;
  }

  private decision(j: PCB, outcome: DecisionOutcome, budgetLeftMs: number): Decision {
    return {
      id: j.id,
      name: j.name,
      outcome,
      costEstMs: j.costEstMs,
      budgetLeftMs,
      ...(j.mandatory ? { mandatory: true } : {}),
    };
  }

  /** Decisions made while picking, then one for every job the picker never looked at. */
  private collectDecisions(decided: Map<number, Decision>): Decision[] {
    const out = [...decided.values()];
    for (const j of this.jobs) {
      if (decided.has(j.id) || j.state === 'TERMINATED') continue;
      let outcome: DecisionOutcome;
      if (j.state === 'SUBMITTED') outcome = 'in-flight';
      else if (j.state === 'BLOCKED')
        outcome = j.waitingFor === 'work' ? 'no-work' : j.waitingFor === 'lock' ? 'waiting-lock' : 'waiting-deps';
      else outcome = 'not-picked';
      out.push(this.decision(j, outcome, 0));
    }
    return out;
  }

  private pickBatch(frame: number, decided: Map<number, Decision>): PCB[] {
    const batch: PCB[] = [];
    let budget = this.effectiveBudgetMs;

    // Mandatory jobs always run and come off the budget first.
    for (const j of this.jobs) {
      if (j.mandatory && j.state === 'READY' && depsSatisfied(j, this.byId, batch)) {
        decided.set(j.id, this.decision(j, 'ran', budget));
        batch.push(j);
        budget -= j.costEstMs;
      }
    }

    const skipped = new Set<number>();
    let scheduledCount = 0;
    for (;;) {
      const eligible = this.jobs.filter(
        j =>
          j.state === 'READY' &&
          !j.mandatory &&
          !skipped.has(j.id) &&
          !batch.includes(j) &&
          depsSatisfied(j, this.byId, batch),
      );
      if (eligible.length === 0) break;

      const ctx: SchedContext = { frame, budgetLeftMs: budget, batch };
      const pick = this.policy.pick(eligible, ctx);
      if (!pick) break;

      // A job larger than the whole budget may still run when nothing else
      // has been scheduled, so it is never stuck forever just for its size;
      // with oversizeWaitFrames it must also have waited that long first.
      const fits =
        pick.costEstMs <= budget || (scheduledCount === 0 && pick.waitFrames >= this.oversizeWaitFrames);
      if (!fits) {
        decided.set(pick.id, this.decision(pick, 'too-big', budget));
        if (this.policy.blocksOnMiss) {
          for (const j of eligible) if (!decided.has(j.id)) decided.set(j.id, this.decision(j, 'behind-miss', budget));
          break;
        }
        skipped.add(pick.id);
        continue;
      }
      decided.set(pick.id, this.decision(pick, 'ran', budget));
      batch.push(pick);
      budget -= pick.costEstMs;
      scheduledCount++;
    }
    return batch;
  }

  private ageWaiting(picked: ReadonlySet<number>): void {
    for (const j of this.jobs) {
      if ((j.state === 'READY' || j.state === 'BLOCKED') && !picked.has(j.id) && j.waitingFor !== 'work') {
        j.waitFrames++;
        if (j.waitFrames > j.maxWaitFrames) j.maxWaitFrames = j.waitFrames;
      }
    }
  }

  private submit(batch: readonly PCB[], frame: number): void {
    this.pending.set(frame, batch.map(j => j.id));
    let run: Promise<BatchResult>;
    try {
      run = this.adapter.runBatch(batch, frame);
    } catch (err) {
      run = Promise.reject(err);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = this.batchTimeoutMs;
    const guarded =
      limit > 0
        ? Promise.race([
            run,
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new BatchTimeoutError(frame, limit)), limit);
            }),
          ])
        : run;
    // A batch that times out and then finishes late is simply ignored.
    run.catch(() => {});
    const p: Promise<void> = guarded
      .then(result => {
        this.completed.push(result);
      })
      .catch(err => {
        // Return the jobs to the pool so the scheduler keeps going.
        this.completed.push({ frame, perJobMs: null, totalMs: Number.NaN });
        this.events.emit('error', err);
      })
      .finally(() => {
        if (timer !== undefined) clearTimeout(timer);
        this.inFlight.delete(p);
      });
    this.inFlight.add(p);
  }

  private settle(now: number): void {
    while (this.completed.length > 0) {
      const result = this.completed.shift()!;
      const ids = this.pending.get(result.frame) ?? [];
      this.pending.delete(result.frame);
      // The record may be gone if stats were reset while this batch ran.
      const record = this.trace.find(r => r.frame === result.frame);
      const failed = Number.isNaN(result.totalMs);
      if (record) record.actualMs = failed ? null : result.totalMs;

      const jobs = ids.map(id => this.byId.get(id)).filter((j): j is PCB => j !== undefined);
      const predicted = jobs.reduce((a, j) => a + j.costEstMs, 0);
      for (const j of jobs) {
        if (!failed) {
          // Without per-job timing, split the batch time in proportion to estimates.
          const measured =
            result.perJobMs?.get(j.id) ??
            (predicted > 0 ? (result.totalMs * j.costEstMs) / predicted : result.totalMs / jobs.length);
          j.costEstMs = ema(j.costEstMs, measured, this.alpha);
          j.totalMs += measured;
          j.served++;
        }
        if (j.state === 'SUBMITTED') {
          this.releaseLocks(j);
          this.move(j, 'COMPLETED', result.frame);
          this.move(j, 'READY', now);
        }
      }
      if (record) this.events.emit('settled', record);
    }
  }

  private move(pcb: PCB, to: State, frame = this.frame): void {
    const from = transition(pcb, to);
    if (to === 'READY') pcb.readySince = frame;
    this.events.emit('transition', { frame, id: pcb.id, name: pcb.name, from, to });
  }
}
