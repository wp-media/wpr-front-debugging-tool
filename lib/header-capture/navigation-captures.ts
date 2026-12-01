/**
 * Per-tab main-frame captures keyed by navigation, and the bounded wait an
 * ask makes for its own document's capture.
 *
 * Why: the response event (background) and the document's ask (content
 * script) travel separate channels, so an ask can arrive before its own
 * navigation's capture. Answering from a tab-only cache then serves the
 * previous navigation's capture. Here an ask is answered only by a capture
 * of the same document key; it waits (bounded) only while a request of the
 * tab is in flight — the one case where its capture can still come.
 *
 * Per tab, one state:
 * - `loading` — a main-frame request (named by its request id) started and
 *   neither its response nor its error has arrived: the previous capture is
 *   dropped here, which is what tells a same-URL reload from its predecessor
 *   (URLs alone cannot; request timing is not comparable across processes —
 *   a document's time origin drifts from the wall clock). Only this phase
 *   waits, so every answer relies on the request-start event reaching the
 *   background before the document that request creates can ask — it fires
 *   before the request is even sent.
 * - `captured` — the latest response's key and capture (null = the response
 *   had nothing servable; it still answers its own document at once). An ask
 *   for another key answers null at once: with no request in flight, its
 *   document came without a request event (served by the site's service
 *   worker, or a store emptied by a background restart), so no capture of
 *   it can follow. An unknown tab answers the same way.
 *
 * Waiters settle on: a capture of their key (served), a capture of another
 * key (null — their own response, which precedes any later one, never
 * came), the bound (null), or the tab's removal (null). Pure: the timer is
 * injected and nothing here touches `browser.*`.
 */
import { documentKey } from '../messaging/page-headers';
import { scheduleWithTimeout, type ScheduleTimer } from '../messaging/bounded-ask';

/** One tab's latest main-frame state (see the module doc). */
type TabCapture<T> =
  | { readonly phase: 'loading'; readonly requestId: string }
  | { readonly phase: 'captured'; readonly key: string | null; readonly capture: T | null };

/** A pending ask: its document key and its one-shot settle. */
interface Waiter<T> {
  readonly key: string;
  readonly settle: (capture: T | null) => void;
}

/** Construction options of {@link NavigationCaptures}. */
export interface NavigationCapturesOptions {
  /** Tabs kept (least recently used evicted past it); a positive integer. */
  readonly capacity: number;
  /** How long an ask waits for its document's capture, in ms. */
  readonly waitMs: number;
  /**
   * Pending asks per tab (oldest settled null past it). One document asks
   * once, so more than a few means stale documents; the cap bounds memory.
   */
  readonly waitersPerTab: number;
  /** Timer seam for tests; defaults to `setTimeout`. */
  readonly schedule?: ScheduleTimer;
}

/** The navigation-keyed capture store (see the module doc). */
export class NavigationCaptures<T> {
  readonly #tabs = new Map<number, TabCapture<T>>();
  readonly #waiters = new Map<number, Waiter<T>[]>();
  readonly #options: NavigationCapturesOptions;
  readonly #schedule: ScheduleTimer;

  /**
   * @param options Capacity, wait bound, per-tab waiter cap, timer seam.
   * @throws {@link RangeError} when a bound is not a positive integer.
   */
  constructor(options: NavigationCapturesOptions) {
    for (const [name, value] of Object.entries({
      capacity: options.capacity,
      waitMs: options.waitMs,
      waitersPerTab: options.waitersPerTab
    })) {
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new RangeError(
          `NavigationCaptures: ${name} must be a positive integer, got ${String(value)}`
        );
      }
    }
    this.#options = options;
    this.#schedule = options.schedule ?? scheduleWithTimeout;
  }

  /**
   * A main-frame request started in the tab (each redirect hop included):
   * the tab's previous capture stops answering. Pending asks stay — the
   * request may be their own document's (a redirect hop, a reload).
   *
   * @param tabId The tab.
   * @param requestId The request's id (kept across its redirect hops).
   */
  navigationStarted(tabId: number, requestId: string): void {
    this.#put(tabId, { phase: 'loading', requestId });
  }

  /**
   * A main-frame request ended without a response (aborted, blocked, a
   * network error). Only the tab's latest request counts: a superseded one's
   * error (a double click aborts the first request after the second started)
   * leaves the newer request in flight. The latest one's error ends the
   * wait: no capture follows, so pending asks settle null and later ones
   * answer at once.
   *
   * @param tabId The tab.
   * @param requestId The failed request's id.
   */
  requestFailed(tabId: number, requestId: string): void {
    const state = this.#tabs.get(tabId);
    if (state?.phase !== 'loading' || state.requestId !== requestId) return;
    this.#settleAll(tabId, { phase: 'captured', key: null, capture: null });
  }

  /**
   * A main-frame response arrived: it becomes the tab's capture and settles
   * every pending ask of the tab (served on a key match, null otherwise).
   *
   * @param tabId The tab.
   * @param url The response's URL (the final one, past any redirect).
   * @param capture What to serve for it; null when nothing is servable.
   */
  captured(tabId: number, url: string, capture: T | null): void {
    this.#settleAll(tabId, { phase: 'captured', key: documentKey(url), capture });
  }

  /** Store the tab's answered state and settle its waiters (served on a key match). */
  #settleAll(tabId: number, state: TabCapture<T> & { phase: 'captured' }): void {
    this.#put(tabId, state);
    const waiters = this.#waiters.get(tabId);
    if (waiters === undefined) return;
    this.#waiters.delete(tabId);
    for (const waiter of waiters) {
      waiter.settle(state.key !== null && waiter.key === state.key ? state.capture : null);
    }
  }

  /**
   * The capture of the asking document: at once when the tab's capture is
   * that document's, after a bounded wait while a request of the tab is in
   * flight, else null at once — never another document's capture.
   *
   * @param tabId The asking document's tab.
   * @param url The asking document's URL.
   * @returns The capture, or null (none servable, an unkeyable URL, no
   *   request in flight, another navigation's response arrived instead, the
   *   bound passed, the tab closed).
   */
  ask(tabId: number, url: string): Promise<T | null> {
    const key = documentKey(url);
    if (key === null) return Promise.resolve(null);
    const state = this.#tabs.get(tabId);
    if (state?.phase === 'captured' && state.key === key) {
      // A read counts as use: the tab becomes the last eviction candidate.
      this.#put(tabId, state);
      return Promise.resolve(state.capture);
    }
    return state?.phase === 'loading' ? this.#wait(tabId, key) : Promise.resolve(null);
  }

  /**
   * Drop a tab (closed): its capture goes and its pending asks settle null.
   *
   * @param tabId The tab.
   */
  forget(tabId: number): void {
    this.#tabs.delete(tabId);
    const waiters = this.#waiters.get(tabId);
    this.#waiters.delete(tabId);
    for (const waiter of waiters ?? []) waiter.settle(null);
  }

  /**
   * Store a tab's state as the most recent, evicting the least recently
   * used tab past the capacity (insertion order doubles as recency).
   */
  #put(tabId: number, state: TabCapture<T>): void {
    this.#tabs.delete(tabId);
    this.#tabs.set(tabId, state);
    if (this.#tabs.size <= this.#options.capacity) return;
    // One put crosses the cap by one: drop the single oldest tab.
    const oldest = this.#tabs.keys().next();
    if (oldest.done !== true) this.#tabs.delete(oldest.value);
  }

  /** Queue an ask until its capture, another capture, the bound or the tab's removal. */
  #wait(tabId: number, key: string): Promise<T | null> {
    return new Promise((resolve) => {
      let settled = false;
      let cancel = (): void => undefined;
      const waiter: Waiter<T> = {
        key,
        settle: (capture) => {
          if (settled) return;
          settled = true;
          cancel();
          resolve(capture);
        }
      };
      const waiters = this.#waiters.get(tabId) ?? [];
      waiters.push(waiter);
      this.#waiters.set(tabId, waiters);
      // Past the cap the oldest ask goes first (its document is the stalest).
      if (waiters.length > this.#options.waitersPerTab) waiters.shift()?.settle(null);
      cancel = this.#schedule(() => {
        this.#drop(tabId, waiter);
        waiter.settle(null);
      }, this.#options.waitMs);
    });
  }

  /** Remove one waiter from its tab's queue (its bound passed). */
  #drop(tabId: number, waiter: Waiter<T>): void {
    const waiters = this.#waiters.get(tabId);
    if (waiters === undefined) return;
    const rest = waiters.filter((candidate) => candidate !== waiter);
    if (rest.length === 0) this.#waiters.delete(tabId);
    else this.#waiters.set(tabId, rest);
  }
}
