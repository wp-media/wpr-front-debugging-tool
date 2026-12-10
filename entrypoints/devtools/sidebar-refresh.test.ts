/** The sidebar refresh driver: latest request wins, bounded retry after page-state refusals. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SidebarEvalOutcome } from './sidebar-eval';
import { REFUSAL_RETRY_DELAYS_MS, createSidebarRefresh } from './sidebar-refresh';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const OK: SidebarEvalOutcome = { object: { please: 'Select an img element' } };
const REFUSED: SidebarEvalOutcome = {
  object: { evalError: 'E_PROTOCOLERROR: Inspector protocol error: uniqueContextId not found' },
  failure: 'E_PROTOCOLERROR: Inspector protocol error: uniqueContextId not found',
  expected: true
};
const FAILED: SidebarEvalOutcome = {
  object: { evalError: 'TypeError: boom' },
  failure: 'TypeError: boom'
};

/** A driver over scripted answers; each `evaluate()` takes the next one. */
function world(answers: SidebarEvalOutcome[]) {
  const shown: SidebarEvalOutcome[] = [];
  const evaluate = vi.fn(() => Promise.resolve(answers.shift() ?? OK));
  const driver = createSidebarRefresh({
    evaluate,
    show: (outcome) => shown.push(outcome),
    schedule: (callback, ms) => {
      const timer = setTimeout(callback, ms);
      return () => {
        clearTimeout(timer);
      };
    }
  });
  return { driver, evaluate, shown };
}

describe('createSidebarRefresh', () => {
  it('shows each outcome', async () => {
    const { driver, shown } = world([OK]);
    driver.refresh();
    await vi.runAllTimersAsync();
    expect(shown).toEqual([OK]);
  });

  it('retries a page-state refusal until the page answers (the mid-navigation case)', async () => {
    const { driver, evaluate, shown } = world([REFUSED, REFUSED, OK]);
    driver.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(shown).toEqual([REFUSED]);
    await vi.advanceTimersByTimeAsync(REFUSAL_RETRY_DELAYS_MS[0] ?? 0);
    await vi.advanceTimersByTimeAsync(REFUSAL_RETRY_DELAYS_MS[1] ?? 0);
    expect(shown).toEqual([REFUSED, REFUSED, OK]);
    expect(evaluate).toHaveBeenCalledTimes(3);
  });

  it('stops retrying after the bounded backoff (a page never evaluable)', async () => {
    const { driver, evaluate, shown } = world(Array.from({ length: 20 }, () => REFUSED));
    driver.refresh();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(evaluate).toHaveBeenCalledTimes(1 + REFUSAL_RETRY_DELAYS_MS.length);
    expect(shown.at(-1)).toBe(REFUSED);
  });

  it('never retries a real failure or a success', async () => {
    const { driver, evaluate } = world([FAILED, OK]);
    driver.refresh();
    await vi.advanceTimersByTimeAsync(60_000);
    driver.refresh();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(evaluate).toHaveBeenCalledTimes(2);
  });

  it('a newer refresh cancels a pending retry', async () => {
    const { driver, evaluate } = world([REFUSED, OK]);
    driver.refresh();
    await vi.advanceTimersByTimeAsync(0);
    driver.refresh(); // the user selects something else before the retry
    await vi.advanceTimersByTimeAsync(60_000);
    expect(evaluate).toHaveBeenCalledTimes(2);
  });

  it('a newer refresh restarts the backoff (each selection gets its full retries)', async () => {
    const { driver, evaluate } = world(Array.from({ length: 20 }, () => REFUSED));
    driver.refresh();
    await vi.advanceTimersByTimeAsync(0);
    driver.refresh();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(evaluate).toHaveBeenCalledTimes(1 + 1 + REFUSAL_RETRY_DELAYS_MS.length);
  });

  it('drops an answer that arrives after a newer request started', async () => {
    let releaseSlow!: (outcome: SidebarEvalOutcome) => void;
    const slow = new Promise<SidebarEvalOutcome>((resolve) => {
      releaseSlow = resolve;
    });
    const shown: SidebarEvalOutcome[] = [];
    const answers: Promise<SidebarEvalOutcome>[] = [slow, Promise.resolve(OK)];
    const driver = createSidebarRefresh({
      evaluate: () => answers.shift() ?? Promise.resolve(OK),
      show: (outcome) => shown.push(outcome),
      schedule: () => () => undefined
    });
    driver.refresh();
    driver.refresh();
    await vi.advanceTimersByTimeAsync(0);
    releaseSlow(FAILED);
    await vi.advanceTimersByTimeAsync(0);
    expect(shown).toEqual([OK]);
  });
});
