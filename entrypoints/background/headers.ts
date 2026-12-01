/**
 * Main-frame response header capture.
 *
 * A `webRequest.onResponseStarted` listener records each top-level frame's
 * response headers per tab and response URL, and the `getPageHeaders`
 * protocol request serves the asking document's capture from the sender's
 * OWN tab (the id travels on the runtime sender — a payload-borne id could
 * be spoofed by any page-attached sender; the payload only names the
 * document, waited for when its response event trails the ask). This is
 * the data source for the panel's Server / Known Platform cards and header
 * pages. Values are redacted at capture: a credential, cookie or token in a
 * response header never reaches the cache, the content script or the panel.
 *
 * Manifest note: `webRequest` listeners only see URLs the manifest grants
 * `host_permissions` for. The manifest single-sources the exact same
 * `http`/`https` all-URL list this listener registers, so capture works on
 * every real navigation — a runtime guarantee the build verifies by sharing
 * one pattern constant between the manifest and this listener.
 *
 * The listener itself is two lines of glue: its body lives in
 * `handleResponseStarted` with the effects injected, so the capture→cache
 * and response→badge steps are directly testable and can never silently
 * disconnect from each other.
 */

import { parsePageHeaders } from '../../lib/messaging/validate';
import { redactPageHeader } from '../../lib/redaction/headers';
import { boundPageHeaders } from '../../lib/messaging/payload-bounds';
import {
  numericTabId,
  resolveTopFrameSender,
  type LooseMessageSender
} from '../../lib/messaging/sender';
import { PAGE_HEADERS_WAIT_MS, parsePageHeadersAsk } from '../../lib/messaging/page-headers';
import { NavigationCaptures } from '../../lib/header-capture/navigation-captures';
import type { ScheduleTimer } from '../../lib/messaging/bounded-ask';
import { createLogger } from '../../lib/logger';
import { URL_PATTERNS } from '../../lib/wp-rocket/constants';
import { onMessage } from '../../lib/messaging';
import type { PageHeaderCapture } from '../../lib/wp-rocket/types';
import type { BadgeRuntime } from './badge';
import type { SimMainFrameHook } from './device-simulation';

const log = createLogger('headers');

/**
 * Cached tabs cap: browsers comfortably exceed hundreds of open tabs and an
 * unbounded per-tab map would grow for the background's whole life. 100
 * recent tabs keep the hot set (active work + multi-window debugging) while
 * idle tabs age out exactly like the pages they carried.
 */
export const HEADER_CACHE_CAPACITY = 100;

/** Pending header asks per tab (one per document; a few cover stale ones). */
const HEADER_WAITERS_PER_TAB = 4;

/** A captured header row before validation, as the webRequest event hands it. */
export interface RawResponseHeader {
  name: string;
  value?: string | undefined;
  /** Non-UTF8 responses carry bytes instead of a value; not renderable text. */
  binaryValue?: unknown;
}

/** The capture's storage seam — [`CachedTabHeaders`] is the implementation. */
export interface HeaderCaptureStore {
  /** See `CachedTabHeaders.store` for the contract (reset-on-absent, validated entries). */
  store(tabId: number, url: string, headers: readonly RawResponseHeader[] | undefined): boolean;
}

/**
 * Turn raw response rows into the servable capture, in order:
 * 1. **redact** — every row through the rule on its full value
 *    (secret-bearing values withheld, URL values reduced), so the cache
 *    and every surface it serves only ever hold the redacted form;
 * 2. **bound** — rows beyond the cap dropped, long names/values clipped,
 *    the capture marked `truncated` (one large CSP or `Link` header is
 *    page reality and must not erase every other row);
 * 3. **validate** — only malformed shapes reject.
 *
 * @param headers Raw rows as delivered by the event.
 * @returns The capture, or null when a row is malformed.
 */
function sanitizeCapture(headers: readonly RawResponseHeader[]): PageHeaderCapture | null {
  const redacted = headers.map((row) => {
    const normalized =
      typeof row.value === 'string' ? { name: row.name, value: row.value } : { name: row.name };
    // A malformed name is left for the validator to reject (the rule reads
    // names as strings); every well-formed row is redacted HERE, before it
    // is stored, served or even bounded — the full value is what the rule
    // judges, and no raw secret outlives this call.
    return typeof normalized.name === 'string' ? redactPageHeader(normalized) : normalized;
  });
  const bounded = boundPageHeaders(redacted);
  const validated = parsePageHeaders(bounded.headers);
  if (validated === null) return null;
  return bounded.truncated === true
    ? { headers: validated, truncated: true }
    : { headers: validated };
}

/**
 * The header cache: sanitized captures in the navigation-keyed store, which
 * answers an ask only with its own document's capture (waiting, bounded,
 * when the ask outruns the response event) and evicts the least recently
 * used tab past {@link HEADER_CACHE_CAPACITY}.
 */
export class CachedTabHeaders implements HeaderCaptureStore {
  readonly #captures: NavigationCaptures<PageHeaderCapture>;

  /** @param schedule Timer seam for tests; defaults to `setTimeout`. */
  constructor(schedule?: ScheduleTimer) {
    this.#captures = new NavigationCaptures({
      capacity: HEADER_CACHE_CAPACITY,
      waitMs: PAGE_HEADERS_WAIT_MS,
      waitersPerTab: HEADER_WAITERS_PER_TAB,
      ...(schedule === undefined ? {} : { schedule })
    });
  }

  /**
   * A main-frame request started in the tab: the previous page's capture
   * stops answering (see `NavigationCaptures.navigationStarted`).
   */
  navigationStarted(tabId: number, requestId: string): void {
    this.#captures.navigationStarted(tabId, requestId);
  }

  /** A main-frame request failed (see `NavigationCaptures.requestFailed`). */
  requestFailed(tabId: number, requestId: string): void {
    this.#captures.requestFailed(tabId, requestId);
  }

  /**
   * Store one main-frame response's capture, replacing the tab's previous
   * one in every case: rows that are absent or fail validation become a
   * "nothing servable" capture, so the previous page's rows never survive
   * under the new page. An empty row list is stored but served as null (the
   * consumer omits its header-derived cards on null, not on an empty list).
   *
   * @param url The response's (final) URL: the document key it answers.
   * @param headers Raw rows as delivered by the event (possibly absent).
   * @returns True when rows passed validation (empty included), else false.
   */
  store(tabId: number, url: string, headers: readonly RawResponseHeader[] | undefined): boolean {
    const capture = headers === undefined ? null : sanitizeCapture(headers);
    if (headers !== undefined && capture === null) {
      log.warn('Captured headers rejected (malformed rows)', { tabId });
    }
    this.#captures.captured(
      tabId,
      url,
      capture === null || capture.headers.length === 0 ? null : capture
    );
    return capture !== null;
  }

  /**
   * The asking document's capture (see `NavigationCaptures.ask`).
   *
   * @returns The validated capture (rows + truncation mark), or null.
   */
  ask(tabId: number, url: string): Promise<PageHeaderCapture | null> {
    return this.#captures.ask(tabId, url);
  }

  /** Drop a closed tab: its capture goes, its pending asks answer null. */
  forget(tabId: number): void {
    this.#captures.forget(tabId);
  }
}

/**
 * The response-started event, narrowed to the two facts a capture reads:
 * which tab the main frame belongs to and its (possibly absent) header list.
 */
export interface ResponseStartedEvent {
  /** The tab whose top-level document is loading; -1 and junk ids mean none. */
  tabId: number;
  /** The response's URL (the final one, past any redirect): the capture's document key. */
  url: string;
  /**
   * Raw rows as delivered. `undefined` is not an empty capture — it resets
   * the tab, so headers that never arrived can never leave the previous
   * page's rows readable under the new page.
   */
  responseHeaders?: readonly RawResponseHeader[] | undefined;
}

/** The response event's two effects, injectable for the listener-body tests. */
export interface HeaderCaptureDeps {
  /** The per-tab header cache (validation + the LRU cap live inside it). */
  capture: HeaderCaptureStore;
  /** Badge runtime; a main-frame response starts that tab's page lifecycle. */
  badge: Pick<BadgeRuntime, 'navigationStarted' | 'apply'>;
  /**
   * Simulated-device sessions; a main-frame response ends the tab's sim-on
   * session (its rule dies with the page it was scoped to).
   */
  sim: SimMainFrameHook;
}

/**
 * One main-frame response, end to end — the unit the `onResponseStarted`
 * listener runs. Two independent effects, each in its own guard, because
 * they fail differently: a capture that yields nothing (browser-internal
 * headers, a rejected oversize page) must still clear the stale badge, and
 * a broken badge runtime must never cost the page's captured headers.
 * A reference that is not a tab (prerenders, background navigations) is no
 * capture at all — never stored under a junk key, never a badge target.
 *
 * @param event The response-started details, narrowed to what is consumed.
 * @param deps The capture's cache and the badge runtime to notify.
 */
export function handleResponseStarted(event: ResponseStartedEvent, deps: HeaderCaptureDeps): void {
  const tabId = numericTabId(event.tabId);
  if (tabId === null) {
    log.debug('Main-frame response without a usable tab ignored', { tabId: event.tabId });
    return;
  }
  try {
    deps.capture.store(tabId, event.url, event.responseHeaders);
  } catch (cause) {
    log.error('Header capture failed', { cause, tabId });
  }
  try {
    // A fresh page load, even before the page answers: the old badge leaves
    // before anything of the new page is rendered.
    void deps.badge.apply(deps.badge.navigationStarted(tabId));
  } catch (cause) {
    log.error('Navigation badge clear failed', { cause, tabId });
  }
  try {
    // The simulated session belongs to the page that is ending: its rule
    // removal rides this response signal (the request itself was already
    // written before the rule could be lifted — recorded in the phase doc).
    void deps.sim.mainFrameNavigation(tabId);
  } catch (cause) {
    log.error('Sim session removal failed', { cause, tabId });
  }
}

/** A main-frame request event, narrowed to the two facts the capture reads. */
export interface MainFrameRequestEvent {
  /** The tab the request loads into; -1 and junk ids mean none. */
  readonly tabId: number;
  /** The request's id (kept across its redirect hops). */
  readonly requestId: string;
}

/**
 * Run one request event's capture effect for a real tab, guarded: a junk
 * tab or id is no event, and a failing effect is logged, never thrown into
 * the listener.
 *
 * @param event The request details.
 * @param what The effect's name, for the log.
 * @param effect The capture call.
 */
function onTabRequest(
  event: MainFrameRequestEvent,
  what: string,
  effect: (tabId: number, requestId: string) => void
): void {
  const tabId = numericTabId(event.tabId);
  if (tabId === null || typeof event.requestId !== 'string') return;
  try {
    effect(tabId, event.requestId);
  } catch (cause) {
    log.error(`Header ${what} failed`, { cause, tabId });
  }
}

/**
 * One main-frame request start (each redirect hop included) — the unit the
 * `onBeforeRequest` listener runs: the tab's previous capture stops
 * answering, so a same-URL reload's early ask waits for its own response.
 *
 * @param event The request details.
 * @param capture The header cache.
 */
export function handleRequestStarted(
  event: MainFrameRequestEvent,
  capture: Pick<CachedTabHeaders, 'navigationStarted'>
): void {
  onTabRequest(event, 'navigation start', (tabId, requestId) => {
    capture.navigationStarted(tabId, requestId);
  });
}

/**
 * One main-frame request error (aborted, blocked, network failure) — the
 * unit the `onErrorOccurred` listener runs: the tab's latest request ending
 * without a response ends the wait for its capture.
 *
 * @param event The request details.
 * @param capture The header cache.
 */
export function handleRequestFailed(
  event: MainFrameRequestEvent,
  capture: Pick<CachedTabHeaders, 'requestFailed'>
): void {
  onTabRequest(event, 'request failure', (tabId, requestId) => {
    capture.requestFailed(tabId, requestId);
  });
}

/**
 * Answer one `getPageHeaders` ask: only a tab's top-frame content script
 * asks (the tab from the runtime sender, never the payload), for its own
 * document's capture.
 *
 * @param sender The runtime sender, unvalidated.
 * @param data The ask payload, unvalidated.
 * @param capture The header cache.
 * @returns The document's capture, or null (refused sender or payload,
 *   nothing captured for that document within the wait).
 */
export async function answerHeaderAsk(
  sender: LooseMessageSender | undefined,
  data: unknown,
  capture: Pick<CachedTabHeaders, 'ask'>
): Promise<PageHeaderCapture | null> {
  const tabId = resolveTopFrameSender(sender)?.tabId;
  if (tabId === undefined) {
    // No top frame of a tab behind the ask: nothing to look up, nothing to serve.
    log.warn('Header ask from a sender without a top-frame tab ignored');
    return null;
  }
  const ask = parsePageHeadersAsk(data);
  if (ask === null) {
    log.warn('Header ask with a malformed payload ignored', { tabId });
    return null;
  }
  const served = await capture.ask(tabId, ask.url);
  log.debug(served === null ? 'No headers for the document' : 'Headers served for tab', { tabId });
  return served;
}

/**
 * Register the header-capture runtime. Runs once per service worker start:
 * the response listener delegates to `handleResponseStarted` (its effects
 * are guarded there), the badge runtime is notified on every main-frame
 * response so navigation can clear a stale badge before the page even finishes
 * loading, the simulated-device session drops its tab rule on the same
 * signal, a request start retires the tab's capture and its error ends the
 * wait for it (see `handleRequestStarted`/`handleRequestFailed`), and closed tabs drop both their rows (pending
 * asks answer null) and badge state.
 *
 * @param badge Badge runtime whose per-tab badge a main-frame response clears.
 * @param sim Simulated-device sessions whose tab rule a main-frame response ends.
 */
export function initHeaderCapture(badge: BadgeRuntime, sim: SimMainFrameHook): void {
  const capture = new CachedTabHeaders();

  browser.webRequest.onBeforeRequest.addListener(
    (details) => {
      handleRequestStarted(details, capture);
      // Observe only: the request proceeds untouched.
      return undefined;
    },
    { urls: [...URL_PATTERNS], types: ['main_frame'] }
  );

  browser.webRequest.onErrorOccurred.addListener(
    (details) => {
      handleRequestFailed(details, capture);
    },
    { urls: [...URL_PATTERNS], types: ['main_frame'] }
  );

  browser.webRequest.onResponseStarted.addListener(
    (details) => {
      handleResponseStarted(details, { capture, badge, sim });
    },
    { urls: [...URL_PATTERNS], types: ['main_frame'] },
    ['responseHeaders']
  );

  browser.tabs.onRemoved.addListener((tabId) => {
    try {
      capture.forget(tabId);
      badge.tabRemoved(tabId);
    } catch (cause) {
      log.error('Tab cleanup listener failed', { cause, tabId });
    }
  });

  onMessage('getPageHeaders', ({ sender, data }) => answerHeaderAsk(sender, data, capture));
}
