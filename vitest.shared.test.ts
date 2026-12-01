/**
 * The shared timing helpers, on a scripted clock: each timed call advances it
 * by the duration its script names, so every comparison is deterministic.
 */
import { describe, expect, it } from 'vitest';
import {
  LINEAR_SCALING,
  LINEAR_SCALING_TIMEOUT_MS,
  RELATIVE_COST,
  RELATIVE_COST_TIMEOUT_MS,
  comparisonTimeoutMs,
  interleavedBest,
  linearScaling,
  plainRead,
  relativeCost,
  timeRun,
  type Clock
} from './vitest.shared';

/** A fake clock that work advances explicitly. */
interface FakeClock {
  readonly now: Clock;
  /** Advance the clock (ms). */
  advance(ms: number): void;
}

/**
 * A fake clock starting at 0.
 *
 * @returns The clock and its advance.
 */
function fakeClock(): FakeClock {
  let time = 0;
  return {
    now: () => time,
    advance: (ms) => {
      time += ms;
    }
  };
}

/**
 * A call that takes the next scripted duration each time it runs and records
 * its name, so tests can read the run order.
 *
 * @param clock The fake clock it advances.
 * @param name Its name in `log`.
 * @param durations Its durations, in call order (the last repeats).
 * @param log The shared call log.
 * @returns The call; it returns its 1-based run count.
 */
function scripted(
  clock: FakeClock,
  name: string,
  durations: readonly number[],
  log: string[]
): () => number {
  let runs = 0;
  return () => {
    clock.advance(durations[Math.min(runs, durations.length - 1)] ?? 0);
    runs++;
    log.push(name);
    return runs;
  };
}

describe('timeRun', () => {
  it('returns the duration and the output', () => {
    const clock = fakeClock();
    const run = (): string => {
      clock.advance(7);
      return 'out';
    };
    expect(timeRun(run, clock.now)).toEqual({ ms: 7, output: 'out' });
  });

  it('uses the real clock by default', () => {
    const { ms, output } = timeRun(() => 1);
    expect(output).toBe(1);
    expect(ms).toBeGreaterThanOrEqual(0);
  });
});

describe('interleavedBest', () => {
  it('keeps each call’s best and last output, alternating the order (ABBA)', () => {
    const clock = fakeClock();
    const log: string[] = [];
    const measured = interleavedBest(
      [scripted(clock, 'a', [5, 2, 9], log), scripted(clock, 'b', [8, 8, 3], log)],
      3,
      1_000,
      clock.now
    );
    expect(log).toEqual(['a', 'b', 'b', 'a', 'a', 'b']);
    expect(measured).toEqual({ bestMs: [2, 3], last: [3, 3], overrun: undefined });
  });

  it('stops at a first-call overrun without running the second', () => {
    const clock = fakeClock();
    const log: string[] = [];
    const measured = interleavedBest(
      [scripted(clock, 'a', [50], log), scripted(clock, 'b', [1], log)],
      3,
      40,
      clock.now
    );
    expect(log).toEqual(['a']);
    expect(measured).toEqual({
      bestMs: [50, Number.POSITIVE_INFINITY],
      last: [1, undefined],
      overrun: { ms: 50 }
    });
  });

  it('stops at a later overrun of either call', () => {
    const clock = fakeClock();
    const log: string[] = [];
    const measured = interleavedBest(
      [scripted(clock, 'a', [1], log), scripted(clock, 'b', [1, 41], log)],
      3,
      40,
      clock.now
    );
    // Round 2 runs `b` first: its overrun ends the measurement there.
    expect(log).toEqual(['a', 'b', 'b']);
    expect(measured.overrun).toEqual({ ms: 41 });
    expect(measured.bestMs).toEqual([1, 1]);
  });

  it('accepts a run exactly at the backstop', () => {
    const clock = fakeClock();
    const log: string[] = [];
    const measured = interleavedBest(
      [scripted(clock, 'a', [40], log), scripted(clock, 'b', [40], log)],
      1,
      40,
      clock.now
    );
    expect(measured.overrun).toBeUndefined();
  });

  it.each([0, -1, 1.5, Number.NaN])('refuses %s rounds', (runs) => {
    expect(() => interleavedBest([() => 0, () => 0], runs, 1)).toThrow(RangeError);
  });
});

describe('linearScaling', () => {
  /**
   * Scale a fake workload: `msPerUnit × cost(size)` per run.
   *
   * @param cost The workload's cost per size.
   * @param policy The policy.
   * @returns The measurement and the sizes built.
   */
  function measure(
    cost: (size: number) => number,
    policy = { ...LINEAR_SCALING, size: 100 }
  ): { scaling: ReturnType<typeof linearScaling<number, number>>; built: number[] } {
    const clock = fakeClock();
    const built: number[] = [];
    const scaling = linearScaling(
      (size) => {
        built.push(size);
        return size;
      },
      (size) => {
        clock.advance(cost(size));
        return size;
      },
      policy,
      clock.now
    );
    return { scaling, built };
  }

  it('builds the two sizes once each and passes a linear workload', () => {
    const { scaling, built } = measure((size) => size / 10);
    expect(built).toEqual([100, 400]);
    expect(scaling).toEqual({ violation: undefined, smallMs: 10, largeMs: 40, output: 400 });
  });

  it('names a quadratic workload', () => {
    const { scaling } = measure((size) => (size * size) / 1_000);
    expect(scaling.violation).toBe('4× the input took 16.0× the time (10.0 → 160.0 ms; limit 10×)');
  });

  it('accepts a ratio exactly at the limit', () => {
    expect(measure((size) => (size === 100 ? 2 : 20)).scaling.violation).toBeUndefined();
  });

  it('divides by the floor when the small run is faster than it', () => {
    // 0.1 → 5 ms reads 5× over a 1 ms floor, not 50×.
    expect(measure((size) => (size === 100 ? 0.1 : 5)).scaling.violation).toBeUndefined();
    expect(measure((size) => (size === 100 ? 0.1 : 11)).scaling.violation).toContain('11.0×');
  });

  it('reports an overrun instead of a ratio', () => {
    const { scaling } = measure((size) => (size === 100 ? 1 : 20_000));
    expect(scaling.violation).toBe('one run took 20000 ms (backstop 15000 ms)');
    expect(scaling.output).toBe(400);
  });
});

describe('relativeCost', () => {
  /**
   * Compare fake workloads of fixed durations.
   *
   * @param runMs The work's durations.
   * @param baselineMs The baseline's durations.
   * @param maxRatio The limit.
   * @returns The measurement and the call log.
   */
  function compare(
    runMs: readonly number[],
    baselineMs: readonly number[],
    maxRatio: number
  ): { cost: ReturnType<typeof relativeCost<number>>; log: string[] } {
    const clock = fakeClock();
    const log: string[] = [];
    const cost = relativeCost(
      scripted(clock, 'run', runMs, log),
      scripted(clock, 'baseline', baselineMs, log),
      maxRatio,
      { ...RELATIVE_COST, runs: 2 },
      clock.now
    );
    return { cost, log };
  }

  it('runs the baseline first, then alternates, and keeps each best', () => {
    const { cost, log } = compare([30, 20], [10, 12], 3);
    expect(log).toEqual(['baseline', 'run', 'run', 'baseline']);
    expect(cost).toEqual({ violation: undefined, ms: 20, baselineMs: 10, output: 2 });
  });

  it('names a work costlier than the limit', () => {
    expect(compare([31], [10], 3).cost.violation).toBe(
      'took 3.1× its baseline (10.0 → 31.0 ms; limit 3×)'
    );
  });

  it('divides by the floor when the baseline is faster than it', () => {
    expect(compare([2.5], [0.1], 3).cost.violation).toBeUndefined();
    expect(compare([3.5], [0.1], 3).cost.violation).toContain('3.5×');
  });

  it('reports an overrun instead of a ratio', () => {
    expect(compare([20_000], [1], 3).cost.violation).toBe(
      'one run took 20000 ms (backstop 15000 ms)'
    );
  });
});

describe('plainRead', () => {
  it('sums the char codes of every pass (32-bit)', () => {
    expect(plainRead('ab')).toBe(195);
    expect(plainRead('ab', 3)).toBe(585);
    expect(plainRead('ab', 0)).toBe(0);
    expect(plainRead('')).toBe(0);
    expect(plainRead('\uffff'.repeat(40_000), 1_000)).toBe((65_535 * 40_000 * 1_000) | 0);
  });
});

describe('comparison timeouts', () => {
  it('cover every round of two calls at the backstop, plus a margin', () => {
    expect(comparisonTimeoutMs({ runs: 2, backstopMs: 1_000 })).toBe(9_000);
    expect(LINEAR_SCALING_TIMEOUT_MS).toBe(comparisonTimeoutMs(LINEAR_SCALING));
    expect(RELATIVE_COST_TIMEOUT_MS).toBe(comparisonTimeoutMs(RELATIVE_COST));
  });
});
