import { describe, expect, it } from 'vitest';
import { createScheduler } from '@frameslice/kit';

function clock() {
  let t = 0;
  return { now: () => t, add: (ms: number) => (t += ms) };
}

describe('@frameslice/kit', () => {
  it('runs mandatory jobs every frame and fits optional jobs into the budget', async () => {
    const c = clock();
    const fs = createScheduler({ budgetMs: 5, policy: 'priority-aging', now: c.now });
    const ran: string[] = [];
    fs.submit({ name: 'draw', mandatory: true, run: () => { ran.push('draw'); c.add(1); } });
    fs.submit({ name: 'big', priority: 2, costHintMs: 3, run: () => { ran.push('big'); c.add(3); } });
    fs.submit({ name: 'small', priority: 1, costHintMs: 3, run: () => { ran.push('small'); c.add(3); } });
    for (let i = 0; i < 40; i++) {
      fs.tick();
      await new Promise(r => setTimeout(r, 0));
      c.add(16);
    }
    const s = fs.stats();
    const draw = s.jobs.find(j => j.name === 'draw')!;
    expect(draw.ran).toBe(40);
    // Only one 3 ms job fits next to draw in 5 ms, so they share frames; aging keeps "small" from starving.
    const big = s.jobs.find(j => j.name === 'big')!;
    const small = s.jobs.find(j => j.name === 'small')!;
    expect(big.ran).toBeGreaterThan(5);
    expect(small.ran).toBeGreaterThan(5);
  });

  it('honours every and hasWork', async () => {
    const c = clock();
    const fs = createScheduler({ budgetMs: 50, now: c.now });
    let n = 0;
    let queue = 3;
    fs.submit({ name: 'map', every: 4, run: () => n++ });
    fs.submit({ name: 'load', hasWork: () => queue > 0, run: () => queue-- });
    for (let i = 0; i < 20; i++) {
      fs.tick();
      await new Promise(r => setTimeout(r, 0));
      c.add(16);
    }
    expect(n).toBeGreaterThanOrEqual(4);
    expect(n).toBeLessThanOrEqual(6);
    expect(queue).toBe(0);
  });

  it('baseline mode runs every job with work each frame, heavy repeats the code', () => {
    const c = clock();
    const fs = createScheduler({ budgetMs: 1, now: c.now });
    let a = 0;
    const h = fs.submit({ name: 'a', run: ({ extra }) => { if (!extra) a++; c.add(5); } });
    fs.mode = 'baseline';
    h.heavy = 3;
    for (let i = 0; i < 10; i++) fs.tick();
    expect(a).toBe(10);
    expect(fs.stats().jobs[0]!.ran).toBe(10);
  });

  it('lets a removed job be submitted again under the same name', async () => {
    const c = clock();
    const fs = createScheduler({ budgetMs: 10, now: c.now });
    const ran: string[] = [];
    const frame = async () => {
      fs.tick();
      await new Promise(r => setTimeout(r, 0));
      c.add(16);
    };
    const first = fs.submit({ name: 'boss', run: () => { ran.push('first'); } });
    await frame();
    first.remove();
    await frame();
    fs.submit({ name: 'boss', run: () => { ran.push('second'); } });
    await frame();
    await frame();
    expect(ran).toEqual(['first', 'second', 'second']);
    expect(fs.stats().jobs.map(j => j.name)).toEqual(['boss']);
    first.remove(); // an old handle does not touch the new job
    await frame();
    expect(ran).toEqual(['first', 'second', 'second', 'second']);
  });
});

describe('@frameslice/kit panel verdict', () => {
  const row = (mode: 'baseline' | 'scheduled', pressure: number, avgMs: number, workMs: number) =>
    ({ mode, pressure, fps: 1000 / avgMs, avgMs, p95Ms: avgMs, missesPerMin: 0, workMs });
  it('says GPU-bound when frames are slow but scheduled work is small (Md PC island run)', async () => {
    const { verdict } = await import('../packages/kit/src/panel');
    expect(verdict([row('baseline', 1, 77.9, 8.9)], 10)).toContain('GPU-bound');
  });
  it('stays quiet when the frame fits or the work is the cost', async () => {
    const { verdict } = await import('../packages/kit/src/panel');
    expect(verdict([row('baseline', 1, 16.7, 6)], 10)).toBe('');
    expect(verdict([row('baseline', 1, 60, 40)], 10)).toBe('');
  });
});

describe('@frameslice/kit governor', () => {
  it('keeps the policy while frames are on time', async () => {
    let t = 0;
    const fs = createScheduler({ budgetMs: 4, policy: 'fcfs', now: () => t, governor: true });
    fs.submit({ name: 'draw', mandatory: true, run: () => { t += 1; } });
    for (let i = 0; i < 6; i++) fs.submit({ name: 'j' + i, priority: i, costHintMs: 2, run: () => { t += 2; } });
    for (let i = 0; i < 300; i++) {
      fs.tick();
      await new Promise(r => setTimeout(r, 0));
      t += 13;
    }
    expect(fs.policy).toBe('fcfs');
    expect(fs.governorState.reason).toContain('on time');
  });
  it('holds while frames are on time, switches when they are late, and logs why', async () => {
    let t = 0;
    const fs = createScheduler({ budgetMs: 4, policy: 'fcfs', now: () => t, governor: true });
    expect(fs.governor).toBe(true);
    fs.submit({ name: 'draw', mandatory: true, run: () => { t += 1; } });
    for (let i = 0; i < 6; i++) fs.submit({ name: 'j' + i, priority: i, costHintMs: 2, run: () => { t += 2; } });
    for (let i = 0; i < 400; i++) {
      fs.tick();
      await new Promise(r => setTimeout(r, 0));
      t += 30; // frames come late, so the governor acts
    }
    const g = fs.governorState;
    expect(g.switches.length).toBeGreaterThan(0);
    expect(g.switches[0]!.from).toBe('fcfs');
    expect(fs.policy).not.toBe('fcfs');
    expect(g.reason.length).toBeGreaterThan(0);
    fs.governor = false;
    expect(fs.governorState.on).toBe(false);
  });
});
