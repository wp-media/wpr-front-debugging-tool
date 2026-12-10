/**
 * Page-change bookkeeping for the data store: what a "the inspected page
 * changed" signal still owes the panel when it lands while a request is
 * already in the air. That request may be answered by the document the
 * signal replaced (or fail as it unloads), so dropping the signal would leave
 * the panel on the old page with nothing left to refresh it.
 *
 * Pure: the store holds the value, these functions decide.
 */

/** A signal that the inspected tab may now show another document. */
export type PageChange =
  /**
   * The browser committed a navigation (no capture identity yet).
   * `servedPage`: the content script serves the new URL, so a request that
   * meets no receiver is early (the document is not parsed yet), not final.
   */
  | { readonly kind: 'navigated'; readonly servedPage: boolean }
  /** A document finished its capture; its identity is known. */
  | { readonly kind: 'captured'; readonly snapshotId: string };

/** What the in-flight request's settle still owes (at most one follow-up). */
export type FollowUp =
  /** Nothing: the in-flight request already started after every signal. */
  | { readonly kind: 'none' }
  /** Ask again whatever the settle shows (a navigation came after the ask). */
  | { readonly kind: 'always'; readonly servedPage: boolean }
  /** Ask again unless the settle shows this capture. */
  | { readonly kind: 'unless-showing'; readonly snapshotId: string };

/** The settled-nothing-owed value (a request starting now reads the current page). */
export const NO_FOLLOW_UP: FollowUp = { kind: 'none' };

/**
 * Fold one mid-flight signal into what is owed. A navigation dominates (its
 * document's identity is unknown until asked); among captures the newest wins,
 * since it is the document the tab shows now.
 *
 * @param owed What was owed before the signal.
 * @param change The signal.
 * @returns What is owed now.
 */
export function owedAfter(owed: FollowUp, change: PageChange): FollowUp {
  if (change.kind === 'navigated') return { kind: 'always', servedPage: change.servedPage };
  if (owed.kind === 'always') return owed;
  return { kind: 'unless-showing', snapshotId: change.snapshotId };
}

/**
 * Whether the content script serves a URL (its match patterns: http and
 * https pages only). An http(s) page it still cannot reach (site access
 * restricted by the user or a policy) shows its error only after the
 * re-ask backoff ({@link RECEIVER_WAIT_DELAYS_MS}): a bounded delay, accepted
 * over flashing an error on every slow page.
 *
 * @param url The navigated URL (null: unknown).
 * @returns True for an http(s) URL.
 */
export function isServedUrl(url: string | null): boolean {
  return url !== null && /^https?:\/\//i.test(url);
}

/**
 * The waits between a navigation's re-asks while the new page has no
 * receiver yet (its content script starts once the first body bytes parse;
 * a slow server can commit long before that). ~6 s in all: past that the
 * no-receiver error shows, and the page's capture push still recovers it.
 */
export const RECEIVER_WAIT_DELAYS_MS: readonly number[] = [100, 200, 400, 800, 1600, 3200];

/**
 * The wait before re-ask number `attempt` after a no-receiver answer.
 *
 * @param attempt 0 for the first re-ask.
 * @returns The delay, or null once the waits are spent.
 */
export function receiverWaitDelay(attempt: number): number | null {
  return RECEIVER_WAIT_DELAYS_MS[attempt] ?? null;
}

/**
 * Whether a settle must be followed by one more request.
 *
 * @param owed What the mid-flight signals left owed.
 * @param shownSnapshotId The capture the settle shows (null: none — an
 *   error, or a payload without an identity).
 * @returns True when the panel may still show a page the tab left.
 */
export function needsFollowUp(owed: FollowUp, shownSnapshotId: string | null): boolean {
  switch (owed.kind) {
    case 'none':
      return false;
    case 'always':
      return true;
    case 'unless-showing':
      return shownSnapshotId !== owed.snapshotId;
  }
}
