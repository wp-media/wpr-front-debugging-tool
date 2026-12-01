/**
 * The captured-header cache guarantee: rows enter only through the shared
 * validator, the cap evicts predictably, and a failing capture can never
 * leave the previous page's rows behind under the new page's tab — plus the
 * response listener's full contract (capture stored per tab, stale rows
 * reset, junk references ignored, and the badge half never entangled with
 * the capture half). The fake `browser` cannot fire `webRequest` events, so
 * the listener body is tested directly as the injected-deps unit it is: the
 * production registration passes the real cache and badge runtime to it.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  CachedTabHeaders,
  HEADER_CACHE_CAPACITY,
  answerHeaderAsk,
  handleRequestFailed,
  handleRequestStarted,
  handleResponseStarted,
  type HeaderCaptureDeps,
  type HeaderCaptureStore
} from './headers';
import type { BadgeEffect } from './badge';
import { redactPageHeaders } from '../../lib/redaction/headers';
import { PLANTED, PLANTED_RAW_HEADERS } from '../../lib/redaction/planted-secrets.fixtures';
import type { SimMainFrameHook } from './device-simulation';
import type { ScheduleTimer } from '../../lib/messaging/bounded-ask';
import type { PageHeaders } from '../../lib/wp-rocket/types';

/** The response URL every capture in these suites is stored under. */
const PAGE = 'https://site.test/page';

/** A timer that fires at once: an ask with no capture answers null without waiting. */
const IMMEDIATE: ScheduleTimer = (run) => {
  run();
  return () => undefined;
};

/**
 * The rows served to the document at {@link PAGE} in a tab.
 *
 * @returns The rows, or null when nothing is served.
 */
async function served(cache: CachedTabHeaders, tabId: number): Promise<PageHeaders | null> {
  return (await cache.ask(tabId, PAGE))?.headers ?? null;
}

/** A capture-shaped header list: plain, with missing values, with odd rows. */
const NORMAL_ROWS = [
  { name: 'content-type', value: 'text/html' },
  { name: 'x-cache', value: 'HIT 23' },
  { name: 'age', value: '19' }
];

/** The default tooltip the stubbed navigation clear carries (any text: passed through). */
const DEFAULT_TITLE = 'Extension';

/** Badge half of the deps: records applied effects; overrides inject failures. */
function badgeHalf(
  applied: Array<BadgeEffect | null>,
  overrides: Partial<HeaderCaptureDeps['badge']> = {}
): HeaderCaptureDeps['badge'] {
  const half: HeaderCaptureDeps['badge'] = {
    navigationStarted: (tabId) => ({ kind: 'clear', tabId, title: DEFAULT_TITLE }),
    apply: (effect) => {
      applied.push(effect);
      return Promise.resolve();
    }
  };
  return Object.assign(half, overrides);
}

/** Sim half of the deps: records the tabs whose main-frame response arrived. */
function simHalf(navigated: number[], overrides: Partial<SimMainFrameHook> = {}): SimMainFrameHook {
  const half: SimMainFrameHook = {
    mainFrameNavigation: (tabId) => {
      navigated.push(tabId);
      return Promise.resolve();
    }
  };
  return Object.assign(half, overrides);
}

describe('CachedTabHeaders', () => {
  it('stores and serves validated rows per tab', async () => {
    const cache = new CachedTabHeaders(IMMEDIATE);
    expect(cache.store(11, PAGE, NORMAL_ROWS)).toBe(true);
    expect(await served(cache, 11)).toEqual(NORMAL_ROWS);
  });

  it('serves null for tabs never captured, and for binaries-only captures', async () => {
    const cache = new CachedTabHeaders(IMMEDIATE);
    expect(await served(cache, 42)).toBeNull();
    expect(cache.store(42, PAGE, undefined)).toBe(false);
    // A response without any header is nothing usable to render from.
    expect(cache.store(42, PAGE, [])).toBe(true);
    expect(await served(cache, 42)).toBeNull();
  });

  it('normalizes non-UTF8 rows instead of losing the whole capture', async () => {
    const cache = new CachedTabHeaders(IMMEDIATE);
    const rows = [
      { name: 'x-cache', value: 'HIT' },
      // The runtime hands non-renderable values as binaryValue; the value is
      // dropped (not renderable), but the row survives with its name.
      { name: 'x-odd', value: undefined, binaryValue: new Uint8Array([72, 73]) } as never
    ];
    expect(cache.store(7, PAGE, rows)).toBe(true);
    expect(await served(cache, 7)).toEqual([{ name: 'x-cache', value: 'HIT' }, { name: 'x-odd' }]);
  });

  it('drops a malformed capture, and empties the tab first', async () => {
    const cache = new CachedTabHeaders(IMMEDIATE);
    cache.store(13, PAGE, NORMAL_ROWS);
    expect(await served(cache, 13)).toEqual(NORMAL_ROWS);
    // A row with an empty name is no header at all: a shape fault that
    // bounding never repairs — the whole capture rejects.
    expect(cache.store(13, PAGE, [...NORMAL_ROWS, { name: '', value: 'x' }])).toBe(false);
    // The prior page's rows must not survive for the new capture's tab.
    expect(await served(cache, 13)).toBeNull();
  });

  it('redacts at capture: no planted secret is stored or served', async () => {
    const cache = new CachedTabHeaders(IMMEDIATE);
    expect(cache.store(21, PAGE, PLANTED_RAW_HEADERS)).toBe(true);
    const served = await cache.ask(21, PAGE);
    expect(served).toEqual({ headers: redactPageHeaders(PLANTED_RAW_HEADERS) });
    expect(JSON.stringify(served)).not.toContain(PLANTED);
    expect(served?.headers).toContainEqual({
      name: 'Set-Cookie',
      redacted: true,
      cookieName: 'wordpress_logged_in_ab'
    });
  });

  it('withholds an over-cap secret whole: no clipped raw prefix survives', async () => {
    const cache = new CachedTabHeaders(IMMEDIATE);
    // Longer than the value cap: the rule judges the full value and the
    // row is withheld, so no clipped prefix of the secret is kept either.
    const long = `${'a'.repeat(5_000)}PLANTED_TAIL`;
    cache.store(22, PAGE, [{ name: 'Authorization', value: long }]);
    expect(await cache.ask(22, PAGE)).toEqual({
      headers: [{ name: 'Authorization', redacted: true }]
    });
  });

  it('rejects a capture with a non-string name instead of crashing the rule', async () => {
    const cache = new CachedTabHeaders(IMMEDIATE);
    expect(cache.store(23, PAGE, [{ name: 42, value: 'x' } as never])).toBe(false);
    expect(await served(cache, 23)).toBeNull();
  });

  it('bounds an oversize capture instead of dropping it, and marks it truncated', async () => {
    const cache = new CachedTabHeaders(IMMEDIATE);
    // More rows than the cap: the first 256 survive, in capture order.
    const flood = Array.from({ length: 300 }, (_, index): { name: string; value: string } => ({
      name: `x-h-${String(index)}`,
      value: 'v'
    }));
    expect(cache.store(13, PAGE, flood)).toBe(true);
    const bounded = await cache.ask(13, PAGE);
    expect(bounded?.truncated).toBe(true);
    expect(bounded?.headers).toEqual(flood.slice(0, 256));

    // One over-long value (a large CSP) is clipped; every other row stays.
    const bloated = [...NORMAL_ROWS, { name: 'content-security-policy', value: 'x'.repeat(5_000) }];
    expect(cache.store(14, PAGE, bloated)).toBe(true);
    expect(await cache.ask(14, PAGE)).toEqual({
      headers: [...NORMAL_ROWS, { name: 'content-security-policy', value: 'x'.repeat(4096) }],
      truncated: true
    });

    // Within the caps: no mark at all.
    cache.store(15, PAGE, NORMAL_ROWS);
    expect(await cache.ask(15, PAGE)).toEqual({ headers: NORMAL_ROWS });
  });

  it('evicts the least recently used tab beyond the cap; reads refresh recency', async () => {
    expect(HEADER_CACHE_CAPACITY).toBe(100);
    const cache = new CachedTabHeaders(IMMEDIATE);
    for (let tabId = 1; tabId <= HEADER_CACHE_CAPACITY; tabId += 1) {
      expect(cache.store(tabId, PAGE, NORMAL_ROWS)).toBe(true);
    }
    await served(cache, 1); // read counts as use → tab 1 is the most recent
    cache.store(HEADER_CACHE_CAPACITY + 1, PAGE, NORMAL_ROWS); // 101st tab
    expect(await served(cache, 1)).toEqual(NORMAL_ROWS);
    expect(await served(cache, 2)).toBeNull(); // on the queue longer than any read tab
    expect(await served(cache, HEADER_CACHE_CAPACITY + 1)).toEqual(NORMAL_ROWS);
  });

  it('forgets a tab explicitly (closed tab, or unparsable page)', async () => {
    const cache = new CachedTabHeaders(IMMEDIATE);
    cache.store(5, PAGE, NORMAL_ROWS);
    cache.forget(5);
    expect(await served(cache, 5)).toBeNull();
    // Forgetting an absent tab is a no-op, not a crash.
    expect(() => {
      cache.forget(5);
    }).not.toThrow();
  });
});

describe('handleResponseStarted (the webRequest listener body)', () => {
  /** A capture that fails itself, to prove the guard boundaries sit per effect. */
  function brokenCapture(): HeaderCaptureStore {
    return {
      store(): boolean {
        throw new TypeError('cache storage broke');
      }
    };
  }

  it('stores a main-frame capture per tab so it comes back retrievable via the cache', async () => {
    const cache = new CachedTabHeaders(IMMEDIATE);
    const applied: Array<BadgeEffect | null> = [];
    handleResponseStarted(
      { tabId: 21, url: PAGE, responseHeaders: NORMAL_ROWS },
      { capture: cache, badge: badgeHalf(applied), sim: simHalf([]) }
    );
    // The regression pin for the disconnected-capture bug: a served capture
    // must land in the cache, or the panel's header cards stay dead.
    expect(await served(cache, 21)).toEqual(NORMAL_ROWS);
  });

  it('a response with no delivered headers resets the tab (previous page loses its rows)', async () => {
    const cache = new CachedTabHeaders(IMMEDIATE);
    cache.store(3, PAGE, NORMAL_ROWS);
    handleResponseStarted(
      { tabId: 3, url: PAGE },
      { capture: cache, badge: badgeHalf([]), sim: simHalf([]) }
    );
    expect(await served(cache, 3)).toBeNull();
  });

  it('ignores tabless and junk tab references: no capture, no badge, no session removal', () => {
    const cache = new CachedTabHeaders(IMMEDIATE);
    const applied: Array<BadgeEffect | null> = [];
    const navigated: number[] = [];
    for (const tabId of [-1, 1.5, Number.NaN]) {
      handleResponseStarted(
        { tabId, url: PAGE, responseHeaders: NORMAL_ROWS },
        { capture: cache, badge: badgeHalf(applied), sim: simHalf(navigated) }
      );
    }
    expect(applied).toHaveLength(0);
    expect(navigated).toHaveLength(0);
  });

  it('a main-frame response signals the end of the simulated session', async () => {
    const cache = new CachedTabHeaders(IMMEDIATE);
    const navigated: number[] = [];
    handleResponseStarted(
      { tabId: 55, url: PAGE, responseHeaders: NORMAL_ROWS },
      { capture: cache, badge: badgeHalf([]), sim: simHalf(navigated) }
    );
    // Every main-frame response runs the hook — removal decides inside the
    // sessions (a tab without a session removes an id that is simply absent).
    await vi.waitFor(() => {
      expect(navigated).toEqual([55]);
    });
    expect(await served(cache, 55)).toEqual(NORMAL_ROWS);
  });

  it('a broken sim hook never costs the capture or the badge', async () => {
    const cache = new CachedTabHeaders(IMMEDIATE);
    const applied: Array<BadgeEffect | null> = [];
    const broken = simHalf([], {
      mainFrameNavigation: () => {
        throw new RangeError('sim hook broke');
      }
    });
    handleResponseStarted(
      { tabId: 87, url: PAGE, responseHeaders: NORMAL_ROWS },
      { capture: cache, badge: badgeHalf(applied), sim: broken }
    );
    expect(await served(cache, 87)).toEqual(NORMAL_ROWS);
    expect(applied).toEqual([{ kind: 'clear', tabId: 87, title: DEFAULT_TITLE }]);
  });

  it('a wholesale-rejected capture still clears the stale badge (one half never blocks the other)', async () => {
    const cache = new CachedTabHeaders(IMMEDIATE);
    cache.store(9, PAGE, NORMAL_ROWS);
    const applied: Array<BadgeEffect | null> = [];
    // A malformed row (empty name): the capture is rejected as a whole.
    const malformed = [...NORMAL_ROWS, { name: '', value: 'x' }];
    handleResponseStarted(
      { tabId: 9, url: PAGE, responseHeaders: malformed },
      { capture: cache, badge: badgeHalf(applied), sim: simHalf([]) }
    );
    expect(await served(cache, 9)).toBeNull();
    await vi.waitFor(() => {
      expect(applied).toEqual([{ kind: 'clear', tabId: 9, title: DEFAULT_TITLE }]);
    });
  });

  it('a broken capture store keeps the badge clear and the sim hook running', async () => {
    const applied: Array<BadgeEffect | null> = [];
    const navigated: number[] = [];
    handleResponseStarted(
      { tabId: 4, url: PAGE, responseHeaders: NORMAL_ROWS },
      { capture: brokenCapture(), badge: badgeHalf(applied), sim: simHalf(navigated) }
    );
    await vi.waitFor(() => {
      expect(applied).toEqual([{ kind: 'clear', tabId: 4, title: DEFAULT_TITLE }]);
    });
    await vi.waitFor(() => {
      expect(navigated).toEqual([4]);
    });
  });

  it('a broken badge runtime never costs the capture', async () => {
    const cache = new CachedTabHeaders(IMMEDIATE);
    const breaking = badgeHalf([], {
      navigationStarted: () => {
        throw new RangeError('badge broke');
      }
    });
    handleResponseStarted(
      { tabId: 74, url: PAGE, responseHeaders: NORMAL_ROWS },
      { capture: cache, badge: breaking, sim: simHalf([]) }
    );
    expect(await served(cache, 74)).toEqual(NORMAL_ROWS);
  });
});

describe('handleRequestStarted (the request-start listener body)', () => {
  it('retires the tab capture: a same-URL reload never reads the previous load', async () => {
    const cache = new CachedTabHeaders(IMMEDIATE);
    cache.store(6, PAGE, NORMAL_ROWS);
    handleRequestStarted({ tabId: 6, requestId: 'r' }, cache);
    expect(await served(cache, 6)).toBeNull();
  });

  it('ignores junk tab references, and a broken cache never throws out', () => {
    const calls: number[] = [];
    for (const tabId of [-1, 1.5, Number.NaN]) {
      handleRequestStarted(
        { tabId, requestId: 'r' },
        { navigationStarted: (id) => calls.push(id) }
      );
      handleRequestFailed({ tabId, requestId: 'r' }, { requestFailed: (id) => calls.push(id) });
    }
    expect(calls).toEqual([]);
    expect(() => {
      handleRequestStarted(
        { tabId: 2, requestId: 'r' },
        {
          navigationStarted: () => {
            throw new TypeError('cache broke');
          }
        }
      );
    }).not.toThrow();
  });
});

describe('handleRequestFailed (the request-error listener body)', () => {
  it("the latest request's error ends the wait; a superseded one's is ignored", async () => {
    const cache = new CachedTabHeaders();
    handleRequestStarted({ tabId: 3, requestId: 'first' }, cache);
    handleRequestStarted({ tabId: 3, requestId: 'second' }, cache);
    const asked = cache.ask(3, PAGE);
    handleRequestFailed({ tabId: 3, requestId: 'first' }, cache);
    handleRequestFailed({ tabId: 3, requestId: 'second' }, cache);
    // Settled by the latest error, not by the (1 s) bound.
    await expect(asked).resolves.toBeNull();
  });

  it('ignores a junk request id, and a broken cache never throws out', () => {
    const calls: number[] = [];
    handleRequestFailed(
      { tabId: 3, requestId: 7 as never },
      { requestFailed: (id) => calls.push(id) }
    );
    expect(calls).toEqual([]);
    expect(() => {
      handleRequestFailed(
        { tabId: 3, requestId: 'r' },
        {
          requestFailed: () => {
            throw new TypeError('cache broke');
          }
        }
      );
    }).not.toThrow();
  });
});

describe('answerHeaderAsk (the getPageHeaders handler)', () => {
  const TOP = { tab: { id: 8 }, frameId: 0, url: `${PAGE}#later` };

  it("serves the top frame's own document capture", async () => {
    const cache = new CachedTabHeaders(IMMEDIATE);
    cache.store(8, PAGE, NORMAL_ROWS);
    await expect(answerHeaderAsk(TOP, { url: PAGE }, cache)).resolves.toEqual({
      headers: NORMAL_ROWS
    });
  });

  it('refuses tabless senders, subframes and non-http(s) frames', async () => {
    const asked: number[] = [];
    const cache = {
      ask: (tabId: number) => {
        asked.push(tabId);
        return Promise.resolve({ headers: NORMAL_ROWS });
      }
    };
    for (const sender of [
      undefined,
      { url: PAGE },
      { ...TOP, frameId: 3 },
      { ...TOP, url: 'about:blank' },
      { ...TOP, tab: { id: -1 } }
    ]) {
      await expect(answerHeaderAsk(sender, { url: PAGE }, cache)).resolves.toBeNull();
    }
    expect(asked).toEqual([]);
  });

  it('refuses a malformed payload (absent included) without a lookup', async () => {
    const asked: number[] = [];
    const cache = {
      ask: (tabId: number) => {
        asked.push(tabId);
        return Promise.resolve(null);
      }
    };
    for (const data of [undefined, null, {}, { url: 'nope' }, { url: PAGE, tabId: 1 }]) {
      await expect(answerHeaderAsk(TOP, data, cache)).resolves.toBeNull();
    }
    expect(asked).toEqual([]);
  });

  it("never serves another document's capture of the same tab", async () => {
    const cache = new CachedTabHeaders(IMMEDIATE);
    cache.store(8, 'https://site.test/previous', NORMAL_ROWS);
    await expect(answerHeaderAsk(TOP, { url: PAGE }, cache)).resolves.toBeNull();
  });
});
