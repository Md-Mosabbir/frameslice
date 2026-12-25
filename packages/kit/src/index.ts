/**
 * @frameslice/kit: Frameslice as a package for any game.
 *
 * Wrap each piece of per-frame work as a job, call tick() once per animation
 * frame, and the scheduler decides which jobs fit this frame's budget. The
 * game keeps its own renderer and loop; only work passed to submit() is
 * scheduled.
 *
 *   const fs = createScheduler({ budgetMs: 10, policy: 'priority-aging' });
 *   fs.submit({ name: 'draw', mandatory: true, run: () => renderer.render(scene, camera) });
 *   fs.submit({ name: 'water', priority: 1, run: ({ dt }) => water.update(dt) });
 *   fs.submit({ name: 'minimap', priority: 1, every: 4, run: () => minimap.draw() });
 *   renderer.setAnimationLoop(() => fs.tick());
 *
 * Timing: each job is timed with the wall clock around its run() call. That
 * is its CPU time plus the time to record its GPU commands, not GPU time.
 */
import {
  FCFS,
  Governor,
  PriorityAging,
  RoundRobin,
  SJF,
  Scheduler,
  type Adapter,
  type BatchResult,
  type FrameRecord,
  type GovPolicy,
  type PCB,
  type Policy,
} from '@frameslice/core';

export type PolicyName = 'fcfs' | 'sjf' | 'rr' | 'priority' | 'priority-aging';

export const POLICIES: Record<PolicyName, string> = {
  fcfs: 'FCFS',
  sjf: 'SJF',
  rr: 'Round Robin',
  priority: 'Priority',
  'priority-aging': 'Priority + aging',
};

export function makePolicy(name: PolicyName): Policy {
  switch (name) {
    case 'fcfs':
      return new FCFS();
    case 'sjf':
      return new SJF();
    case 'rr':
      return new RoundRobin();
    case 'priority':
      return new PriorityAging({ k: 0 });
    default:
      return new PriorityAging({ k: 0.2 });
  }
}

/** What a job's run() receives. */
export interface RunContext {
  /** Seconds since the last frame (clamped to 0.1). */
  dt: number;
  /** Scheduler frame number. */
  frame: number;
  /** Seconds since the job last ran: use it to catch up after being skipped. */
  sinceLastRun: number;
  /** True for the extra copies a heavy multiplier adds; results can be thrown away. */
  extra: boolean;
}

export interface KitJob {
  name: string;
  /** Higher runs first under the priority policies. Default 0. */
  priority?: number;
  /** Runs every frame, outside the budget (the final draw, input). */
  mandatory?: boolean;
  /** Run at most once every N frames. Default 1. */
  every?: number;
  /** False while the job has nothing to do; it then waits like a process on I/O. */
  hasWork?: () => boolean;
  /** First cost guess in ms, before any measurement. */
  costHintMs?: number;
  /** Display colour for panels. */
  color?: string;
  /** Short plain description for panels and the AI helper. */
  about?: string;
  /** Names of jobs whose output this one reads. */
  deps?: string[];
  /** Run after every other job picked this frame (the final draw). */
  last?: boolean;
  run(ctx: RunContext): void;
}

export interface JobHandle {
  readonly name: string;
  /** Runs the job's code n times per turn (1 = normal). For load tests. */
  heavy: number;
  remove(): void;
}

export interface JobStats {
  name: string;
  about: string;
  priority: number;
  mandatory: boolean;
  heavy: number;
  /** Current cost estimate (ms). */
  costMs: number;
  /** Turns out of the last `window` frames. */
  ran: number;
  /** Frames with nothing to do out of the last `window`. */
  idle: number;
  /** Frames it had work but was not picked, out of the last `window`. */
  waited: number;
  /** Frames since it last ran. */
  waitFrames: number;
  /** Longest wait seen since the last reset. */
  maxWaitFrames: number;
  state: string;
}

export interface FrameStats {
  mode: Mode;
  policy: PolicyName;
  budgetMs: number;
  fps: number;
  /** Mean frame interval over the window (ms). */
  avgMs: number;
  /** 95th percentile frame interval (ms). */
  p95Ms: number;
  /** Late frames per minute: frames longer than 1.5x the display interval. */
  missesPerMin: number;
  /** Mean ms per frame spent inside jobs (wall clock). */
  workMs: number;
  /** Frames in the window. */
  window: number;
  jobs: JobStats[];
}

export type Mode = 'scheduled' | 'baseline';

/** What the governor is doing, for a panel or a log. */
export interface GovernorState {
  on: boolean;
  load: string;
  reason: string;
  switches: { atMs: number; from: PolicyName; to: PolicyName; reason: string }[];
}

const FROM_GOV: Record<GovPolicy, PolicyName> = { FCFS: 'fcfs', 'Round Robin': 'rr', SJF: 'sjf', 'Priority + aging': 'priority-aging' };
const TO_GOV: Partial<Record<PolicyName, GovPolicy>> = { fcfs: 'FCFS', rr: 'Round Robin', sjf: 'SJF', 'priority-aging': 'Priority + aging' };

export interface CreateOptions {
  /** Start with the governor on: it picks the policy from the load (see @frameslice/core's Governor). Default false. */
  governor?: boolean;
  /** Frame budget the batch is planned against, in ms. Default 10. */
  budgetMs?: number;
  policy?: PolicyName;
  /** Frames kept for stats. Default 120 (about 2 s). */
  window?: number;
  /** Display interval in ms used for "late frame". Default 1000/60. */
  displayMs?: number;
  now?: () => number;
}

interface Entry {
  job: KitJob;
  handle: JobHandle;
  lastRunFrame: number;
  lastRunAt: number;
  /** Per-frame outcome history, newest last: r = ran, i = idle, w = waited. */
  hist: string[];
}

class CpuAdapter implements Adapter {
  constructor(private readonly kit: Kit) {}
  runBatch(batch: readonly PCB[], frame: number): Promise<BatchResult> {
    const per = new Map<number, number>();
    let total = 0;
    // Keep the scheduler's order, but jobs marked `last` (the draw) go at the end.
    const order = [...batch].sort((a, b) => Number((a.handle as Entry).job.last ?? false) - Number((b.handle as Entry).job.last ?? false));
    for (const p of order) {
      const ms = this.kit.runEntry(p.handle as Entry, frame);
      per.set(p.id, ms);
      total += ms;
    }
    return Promise.resolve({ frame, perJobMs: per, totalMs: total });
  }
}

export interface BenchRow {
  mode: Mode;
  pressure: number;
  fps: number;
  avgMs: number;
  p95Ms: number;
  missesPerMin: number;
  workMs: number;
  /** The longest frame in the row, in ms. */
  worstMs?: number;
  /** Scheduled work in the frame before that gap. Small means the GPU, the browser or garbage collection took the time. */
  worstWorkMs?: number;
  /** The costliest jobs in that frame, as "name ms". */
  worstJobs?: string[];
}

/** The longest gap between ticks since the last reset, and what ran just before it. */
export interface WorstFrame {
  gapMs: number;
  workMs: number;
  jobs: string[];
}

export interface BenchOptions {
  /** Seconds measured per row. Default 4. */
  seconds?: number;
  /** Seconds to settle before each row. Default 2; the first scheduled row gets 1 s more, since the switch from no scheduler can hitch. */
  warmup?: number;
  /** Heavy multipliers applied to every optional job. Default [1, 4, 8]. */
  pressures?: number[];
  onProgress?: (text: string, done: number, total: number) => void;
}

export class Kit {
  readonly core: Scheduler;
  mode: Mode = 'scheduled';
  paused = false;
  private gov: Governor | null = null;
  private govNextAt = 0;
  private govLastFrame = -1;
  private readonly govLog: GovernorState['switches'] = [];
  /** Longest frame since the last resetStats(), with the jobs that ran before it. */
  worst: WorstFrame = { gapMs: 0, workMs: 0, jobs: [] };
  private frameJobs: Array<[string, number]> = [];
  private policyName: PolicyName;
  private readonly entries = new Map<string, Entry>();
  private readonly now: () => number;
  private readonly windowSize: number;
  private readonly displayMs: number;
  private readonly intervals: number[] = [];
  private readonly work: number[] = [];
  private lastTick = -1;
  private frameNo = 0;
  private dt = 1 / 60;
  private frameWork = 0;
  private ranThisFrame = new Set<string>();
  private benching = false;

  constructor(opts: CreateOptions = {}) {
    this.now = opts.now ?? (() => performance.now());
    this.windowSize = opts.window ?? 120;
    this.displayMs = opts.displayMs ?? 1000 / 60;
    this.policyName = opts.policy ?? 'priority-aging';
    this.core = new Scheduler({
      policy: makePolicy(this.policyName),
      adapter: new CpuAdapter(this),
      frameBudgetMs: opts.budgetMs ?? 10,
      now: this.now,
      traceLimit: 600,
      oversizeWaitFrames: 30,
    });
    if (opts.governor) this.governor = true;
  }

  get policy(): PolicyName {
    return this.policyName;
  }
  set policy(name: PolicyName) {
    this.policyName = name;
    this.core.policy = makePolicy(name);
  }
  get budgetMs(): number {
    return this.core.frameBudgetMs;
  }
  set budgetMs(ms: number) {
    this.core.frameBudgetMs = ms;
  }
  get frame(): number {
    return this.frameNo;
  }
  /**
   * The governor: every half second it reads the frames the scheduler planned
   * and switches the policy to suit the load (light FCFS, medium Round Robin,
   * heavy SJF on trial, Priority + aging when a job starves). It is the same
   * Governor class the main Frameslice app uses.
   */
  get governor(): boolean {
    return this.gov !== null;
  }
  set governor(on: boolean) {
    if (on === this.governor) return;
    this.gov = on ? new Governor(TO_GOV[this.policyName] ?? 'Priority + aging') : null;
    this.govLastFrame = this.core.getTrace().at(-1)?.frame ?? -1;
    this.govNextAt = this.now() + 500;
  }
  get governorState(): GovernorState {
    return { on: this.governor, load: this.gov?.load ?? '', reason: this.gov?.reason ?? 'Off: the policy stays as chosen', switches: [...this.govLog] };
  }

  private governorStep(t: number): void {
    if (!this.gov || this.mode !== 'scheduled' || this.paused || t < this.govNextAt) return;
    this.govNextAt = t + 500;
    const fresh = this.core.getTrace().filter(r => r.frame > this.govLastFrame);
    if (!fresh.length) return;
    this.govLastFrame = fresh.at(-1)!.frame;
    const iv = this.intervals;
    const sorted = [...iv].sort((a, b) => a - b);
    const p95 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]! : 0;
    const late = iv.filter(g => g > this.displayMs * 1.5).length;
    const step = this.gov.observe(t, fresh, this.core.getJobs(), { p95Ms: p95, targetMs: this.displayMs, missShare: iv.length ? late / iv.length : 0 });
    const want = FROM_GOV[step.policy];
    if (want !== this.policyName) {
      this.govLog.push({ atMs: t, from: this.policyName, to: want, reason: step.reason });
      if (this.govLog.length > 20) this.govLog.shift();
      // Not the public setter: a switch must not reset the stats a bench is reading.
      this.policyName = want;
      this.core.policy = makePolicy(want);
    }
  }

  get isBenching(): boolean {
    return this.benching;
  }

  submit(job: KitJob): JobHandle {
    if (this.entries.has(job.name)) throw new Error(`Job "${job.name}" already exists`);
    const kit = this;
    const handle: JobHandle = {
      name: job.name,
      heavy: 1,
      remove() {
        // The name may belong to a newer job by now: leave that one alone.
        if (kit.entries.get(job.name)?.handle !== handle) return;
        kit.entries.delete(job.name);
        kit.core.terminate(job.name);
      },
    };
    const entry: Entry = { job, handle, lastRunFrame: -1e9, lastRunAt: this.now(), hist: [] };
    this.entries.set(job.name, entry);
    this.core.register({
      name: job.name,
      priority: job.priority ?? 0,
      mandatory: job.mandatory ?? false,
      costHintMs: job.costHintMs ?? 0.5,
      ...(job.deps ? { deps: job.deps } : {}),
      ...(job.color ? { color: job.color } : {}),
      handle: entry,
      hasWork: () => this.hasWork(entry),
    });
    return handle;
  }

  job(name: string): JobHandle | undefined {
    return this.entries.get(name)?.handle;
  }

  jobs(): KitJob[] {
    return [...this.entries.values()].map(e => e.job);
  }

  private hasWork(e: Entry): boolean {
    const every = Math.max(1, e.job.every ?? 1);
    if (this.frameNo - e.lastRunFrame < every) return false;
    return e.job.hasWork ? e.job.hasWork() : true;
  }

  /** Runs one job (with its heavy copies) and returns the measured ms. Used by the adapter. */
  runEntry(e: Entry, frame: number): number {
    const t0 = this.now();
    const since = (t0 - e.lastRunAt) / 1000;
    const n = Math.max(1, Math.round(e.handle.heavy));
    for (let i = 0; i < n; i++) e.job.run({ dt: this.dt, frame, sinceLastRun: Math.min(since, 1), extra: i > 0 });
    const ms = this.now() - t0;
    e.lastRunFrame = this.frameNo;
    e.lastRunAt = t0;
    this.frameWork += ms;
    this.frameJobs.push([e.job.name, ms]);
    this.ranThisFrame.add(e.job.name);
    return ms;
  }

  /** Call once per animation frame. */
  tick(): FrameRecord | null {
    const t = this.now();
    if (this.lastTick >= 0) {
      const gap = t - this.lastTick;
      this.dt = Math.min(gap / 1000, 0.1);
      push(this.intervals, gap, this.windowSize);
      if (gap > this.worst.gapMs) {
        const top = [...this.frameJobs].sort((a, b) => b[1] - a[1]).slice(0, 3);
        this.worst = { gapMs: round(gap, 1), workMs: round(this.frameWork, 2), jobs: top.map(([n, ms]) => `${n} ${round(ms, 2)}`) };
      }
    }
    this.lastTick = t;
    this.frameJobs = [];
    this.frameWork = 0;
    this.ranThisFrame = new Set();
    let rec: FrameRecord | null = null;

    if (this.paused) {
      // Only mandatory work runs, so the game still draws.
      for (const e of this.inOrder()) if (e.job.mandatory) this.runEntry(e, this.frameNo);
    } else if (this.mode === 'baseline') {
      // No scheduler: every job with work runs every frame, in submit order.
      for (const e of this.inOrder()) {
        if (e.job.mandatory || this.hasWork(e)) this.runEntry(e, this.frameNo);
      }
    } else {
      this.core.settleNow();
      rec = this.core.tick();
      this.governorStep(t);
    }

    for (const e of this.entries.values()) {
      const ran = this.ranThisFrame.has(e.job.name);
      const code = ran ? 'r' : this.hasWorkNoEvery(e) ? 'w' : 'i';
      push(e.hist, code, this.windowSize);
    }
    push(this.work, this.frameWork, this.windowSize);
    this.frameNo++;
    return rec;
  }

  /** Submit order, with `last` jobs moved to the end. */
  private inOrder(): Entry[] {
    const all = [...this.entries.values()];
    return [...all.filter(e => !e.job.last), ...all.filter(e => e.job.last)];
  }

  private hasWorkNoEvery(e: Entry): boolean {
    // A job resting between its `every` turns counts as idle, not waiting.
    const every = Math.max(1, e.job.every ?? 1);
    if (this.frameNo - e.lastRunFrame < every) return false;
    return e.job.hasWork ? e.job.hasWork() : true;
  }

  resetStats(): void {
    this.intervals.length = 0;
    this.work.length = 0;
    for (const e of this.entries.values()) e.hist.length = 0;
    this.worst = { gapMs: 0, workMs: 0, jobs: [] };
    this.core.resetStats();
  }

  stats(): FrameStats {
    const iv = this.intervals;
    const avg = iv.length ? iv.reduce((a, b) => a + b, 0) / iv.length : 0;
    const sorted = [...iv].sort((a, b) => a - b);
    const p95 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]! : 0;
    const span = iv.reduce((a, b) => a + b, 0);
    const late = iv.filter(g => g > this.displayMs * 1.5).length;
    const jobs: JobStats[] = [];
    for (const e of this.entries.values()) {
      const pcb = this.core.getJob(e.job.name);
      jobs.push({
        name: e.job.name,
        about: e.job.about ?? '',
        priority: e.job.priority ?? 0,
        mandatory: e.job.mandatory ?? false,
        heavy: e.handle.heavy,
        costMs: round(pcb?.costEstMs ?? 0, 3),
        ran: count(e.hist, 'r'),
        idle: count(e.hist, 'i'),
        waited: count(e.hist, 'w'),
        waitFrames: pcb?.waitFrames ?? 0,
        maxWaitFrames: pcb?.maxWaitFrames ?? 0,
        state: pcb?.state ?? 'NEW',
      });
    }
    return {
      mode: this.mode,
      policy: this.policyName,
      budgetMs: this.budgetMs,
      fps: avg > 0 ? round(1000 / avg, 1) : 0,
      avgMs: round(avg, 2),
      p95Ms: round(p95, 2),
      missesPerMin: span > 0 ? Math.round((late * 60000) / span) : 0,
      workMs: round(this.work.length ? this.work.reduce((a, b) => a + b, 0) / this.work.length : 0, 2),
      window: iv.length,
      jobs,
    };
  }

  /**
   * Runs the game as is, first with no scheduler (every job every frame) and
   * then scheduled, at each pressure, and returns one row per run. The game
   * must keep calling tick() meanwhile. Settings are put back afterwards.
   */
  async bench(opts: BenchOptions = {}): Promise<BenchRow[]> {
    if (this.benching) throw new Error('A bench is already running');
    this.benching = true;
    const seconds = opts.seconds ?? 4;
    const warmup = opts.warmup ?? 2;
    const pressures = opts.pressures ?? [1, 4, 8];
    const saved = { mode: this.mode, paused: this.paused, heavy: [...this.entries.values()].map(e => e.handle.heavy) };
    const rows: BenchRow[] = [];
    const total = pressures.length * 2;
    try {
      this.paused = false;
      for (const pressure of pressures) {
        for (const mode of ['baseline', 'scheduled'] as Mode[]) {
          opts.onProgress?.(`${mode === 'baseline' ? 'No scheduler' : 'Scheduled'}, pressure x${pressure}`, rows.length, total);
          this.mode = mode;
          for (const e of this.entries.values()) e.handle.heavy = e.job.mandatory ? 1 : pressure;
          const first = mode === 'scheduled' && pressure === pressures[0];
          await sleep((warmup + (first && opts.warmup === undefined ? 1 : 0)) * 1000);
          this.resetStats();
          // The stats window is ~2 s, so collect every frame of the run and
          // compute all numbers over those same frames: fps is 1000 / avgMs.
          const gaps: number[] = [];
          const work: number[] = [];
          const end = this.now() + seconds * 1000;
          while (this.now() < end) {
            await sleep(Math.min(500, end - this.now()));
            gaps.push(...this.intervals);
            work.push(...this.work);
            this.intervals.length = 0;
            this.work.length = 0;
          }
          const span = gaps.reduce((x, g) => x + g, 0);
          const avg = gaps.length ? span / gaps.length : 0;
          const sorted = [...gaps].sort((x, y) => x - y);
          const p95 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]! : 0;
          const late = gaps.filter(g => g > this.displayMs * 1.5).length;
          const w = this.worst;
          rows.push({
            mode,
            pressure,
            fps: avg > 0 ? round(1000 / avg, 2) : 0,
            avgMs: round(avg, 2),
            p95Ms: round(p95, 2),
            missesPerMin: span > 0 ? Math.round((late * 60000) / span) : 0,
            workMs: round(work.length ? work.reduce((x, v) => x + v, 0) / work.length : 0, 2),
            worstMs: w.gapMs, worstWorkMs: w.workMs,
            worstJobs: w.jobs,
          });
        }
      }
    } finally {
      this.mode = saved.mode;
      this.paused = saved.paused;
      [...this.entries.values()].forEach((e, i) => (e.handle.heavy = saved.heavy[i] ?? 1));
      this.resetStats();
      this.benching = false;
      opts.onProgress?.('Done', total, total);
    }
    return rows;
  }
}

export function createScheduler(opts: CreateOptions = {}): Kit {
  return new Kit(opts);
}

function push<T>(arr: T[], v: T, max: number): void {
  arr.push(v);
  if (arr.length > max) arr.splice(0, arr.length - max);
}
function count(arr: string[], c: string): number {
  let n = 0;
  for (const x of arr) if (x === c) n++;
  return n;
}
function round(v: number, d: number): number {
  const m = 10 ** d;
  return Math.round(v * m) / m;
}
function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}
