/**
 * The Elements sidebar pane's refresh driver — pure over injected edges.
 * Latest request wins: an answer arriving after a newer evaluation started
 * is dropped, so a slow answer never overwrites a fresher one. A page-state
 * refusal (the page navigating, or not evaluable yet) is retried on a short
 * bounded backoff, so a refusal caught mid-navigation does not leave the pane
 * on it once the new page is ready; any newer evaluation (a selection change)
 * cancels the pending retry.
 */
import type { SidebarEvalOutcome } from './sidebar-eval';

/**
 * The waits before re-evaluating after a page-state refusal, in order (~2 s
 * in all): enough for a navigation's new document to get its context; past
 * them the pane keeps showing the refusal (e.g. a page the browser never
 * lets the extension evaluate) until the next selection change.
 */
export const REFUSAL_RETRY_DELAYS_MS: readonly number[] = [150, 300, 600, 1200];

/** The edges the driver runs against (production: the devtools APIs). */
export interface SidebarRefreshDeps {
  /** Evaluate the selection once; resolves to its outcome (never rejects). */
  evaluate(): Promise<SidebarEvalOutcome>;
  /** Show one outcome in the pane (and log it). */
  show(outcome: SidebarEvalOutcome): void;
  /** Timer seam: run `callback` after `ms`; returns the cancel handle. */
  schedule(callback: () => void, ms: number): () => void;
}

/** The driver: one entry point, called on every selection change. */
export interface SidebarRefresh {
  /** Evaluate the current selection now (cancels a pending retry). */
  readonly refresh: () => void;
}

/**
 * Create the refresh driver.
 *
 * @param deps The edges.
 * @returns The driver.
 */
export function createSidebarRefresh(deps: SidebarRefreshDeps): SidebarRefresh {
  /** The latest evaluation's number: older answers are stale. */
  let latest = 0;
  /** Cancels the pending refusal retry (null: none). */
  let cancelRetry: (() => void) | null = null;

  /**
   * Start one evaluation.
   *
   * @param attempt The refusal retries already spent for this selection.
   */
  const run = (attempt: number): void => {
    cancelRetry?.();
    cancelRetry = null;
    latest += 1;
    const own = latest;
    void deps.evaluate().then((outcome) => {
      if (own !== latest) return;
      deps.show(outcome);
      const delay = outcome.expected === true ? REFUSAL_RETRY_DELAYS_MS[attempt] : undefined;
      if (delay !== undefined) {
        cancelRetry = deps.schedule(() => {
          cancelRetry = null;
          run(attempt + 1);
        }, delay);
      }
    });
  };

  return {
    refresh: () => {
      run(0);
    }
  };
}
