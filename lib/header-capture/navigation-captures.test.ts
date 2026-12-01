/**
 * The navigation-keyed capture store: an ask is answered only by its own
 * document's capture — at once, or after a bounded wait when the ask
 * outruns the response event — and never by another navigation's capture
 * (stale URL, same-URL reload, redirect hop), with every waiter settled.
 */
import { describe, expect, it } from 'vitest';
import { NavigationCaptures, type NavigationCapturesOptions } from './navigation-captures';
import type { ScheduleTimer } from '../messaging/bounded-ask';

const PAGE = 'https://site.test/page';
const OTHER = 'https://site.test/other';
const WAIT_MS = 1_000;

/** A manual clock: timers fire only when the test advances it. */
function manualClock(): {
  schedule: ScheduleTimer;
  advance: (ms: number) => void;
  armed: () => number;
} {
  let now = 0;
  const timers = new Set<{ at: number; run: () => void }>();
  return {
    schedule: (run, ms) => {
      const timer = { at: now + ms, run };
      timers.add(timer);
      return () => {
        timers.delete(timer);
      };
    },
    advance: (ms) => {
      now += ms;
      for (const timer of [...timers]) {
        if (timer.at <= now) {
          timers.delete(timer);
          timer.run();
        }
      }
    },
    armed: () => timers.size
  };
}

/** A store over a manual clock, with small caps the tests can cross. */
function setup(overrides: Partial<NavigationCapturesOptions> = {}) {
  const clock = manualClock();
  const store = new NavigationCaptures<string>({
    capacity: 3,
    waitMs: WAIT_MS,
    waitersPerTab: 2,
    schedule: clock.schedule,
    ...overrides
  });
  return { store, clock };
}

/** Tracks a promise's settlement so a test can assert "still pending". */
function track<T>(promise: Promise<T>): { readonly done: boolean; readonly value: T | undefined } {
  const state: { done: boolean; value: T | undefined } = { done: false, value: undefined };
  void promise.then((value) => {
    state.done = true;
    state.value = value;
  });
  return state;
}

/** Let resolved promise callbacks run. */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('NavigationCaptures', () => {
  it('serves a matching capture at once, without arming a timer', async () => {
    const { store, clock } = setup();
    store.navigationStarted(1, 'req');
    store.captured(1, PAGE, 'rows');
    await expect(store.ask(1, PAGE)).resolves.toBe('rows');
    expect(clock.armed()).toBe(0);
  });

  it('matches across a fragment and credentials, never across a query', async () => {
    const { store, clock } = setup();
    store.captured(1, 'https://site.test/page?a=1', 'rows');
    await expect(store.ask(1, 'https://site.test/page?a=1#section')).resolves.toBe('rows');
    store.captured(2, 'https://u:p@site.test/page', 'creds');
    await expect(store.ask(2, PAGE)).resolves.toBe('creds');
    await expect(store.ask(1, 'https://site.test/page?a=2')).resolves.toBeNull();
    expect(clock.armed()).toBe(0);
  });

  it('rejects a stale URL at once when no request is in flight (a service-worker-served page)', async () => {
    const { store, clock } = setup();
    store.captured(1, OTHER, 'previous page');
    await expect(store.ask(1, PAGE)).resolves.toBeNull();
    expect(clock.armed()).toBe(0);
  });

  it('answers an unknown tab null at once (no request seen: restart, eviction)', async () => {
    const { store, clock } = setup();
    await expect(store.ask(7, PAGE)).resolves.toBeNull();
    expect(clock.armed()).toBe(0);
  });

  it('serves a capture arriving within the bound to the waiting ask', async () => {
    const { store, clock } = setup();
    store.captured(1, OTHER, 'previous page');
    store.navigationStarted(1, 'req');
    const ask = track(store.ask(1, PAGE));
    clock.advance(WAIT_MS - 1);
    store.captured(1, PAGE, 'own rows');
    await flush();
    expect(ask).toEqual({ done: true, value: 'own rows' });
    expect(clock.armed()).toBe(0);
  });

  it('answers null at the bound; a later capture serves only later asks', async () => {
    const { store, clock } = setup();
    store.navigationStarted(1, 'req');
    const ask = track(store.ask(1, PAGE));
    clock.advance(WAIT_MS);
    await flush();
    expect(ask).toEqual({ done: true, value: null });
    store.captured(1, PAGE, 'late rows');
    await flush();
    expect(ask.value).toBeNull();
    await expect(store.ask(1, PAGE)).resolves.toBe('late rows');
  });

  it('a same-URL reload never serves the previous load: the request start retires it', async () => {
    const { store, clock } = setup();
    store.captured(1, PAGE, 'first load');
    store.navigationStarted(1, 'req');
    const early = track(store.ask(1, PAGE));
    await flush();
    expect(early.done).toBe(false);
    store.captured(1, PAGE, 'second load');
    await flush();
    expect(early).toEqual({ done: true, value: 'second load' });

    // A reload whose response never arrives: null at the bound, never the old load.
    store.navigationStarted(1, 'req');
    const orphan = track(store.ask(1, PAGE));
    clock.advance(WAIT_MS);
    await flush();
    expect(orphan).toEqual({ done: true, value: null });
  });

  it('a redirect answers the final URL: hops keep the ask waiting', async () => {
    const { store } = setup();
    store.captured(1, OTHER, 'previous page');
    store.navigationStarted(1, 'req'); // requested URL
    store.navigationStarted(1, 'req'); // redirect hop to the final URL (same request id)
    const ask = track(store.ask(1, PAGE));
    await flush();
    expect(ask.done).toBe(false);
    store.captured(1, PAGE, 'final rows');
    await flush();
    expect(ask).toEqual({ done: true, value: 'final rows' });
  });

  it("another document's capture settles a waiter null at once (its own never comes)", async () => {
    const { store, clock } = setup();
    store.navigationStarted(1, 'req');
    const ask = track(store.ask(1, PAGE));
    store.captured(1, OTHER, 'next page');
    await flush();
    expect(ask).toEqual({ done: true, value: null });
    expect(clock.armed()).toBe(0);
  });

  it('a capture with nothing servable answers its document null without waiting', async () => {
    const { store, clock } = setup();
    store.captured(1, PAGE, null);
    await expect(store.ask(1, PAGE)).resolves.toBeNull();
    expect(clock.armed()).toBe(0);
  });

  it('an unkeyable ask URL answers null at once', async () => {
    const { store, clock } = setup();
    store.captured(1, PAGE, 'rows');
    for (const url of ['not a url', 'ftp://site.test/page', 'about:blank']) {
      await expect(store.ask(1, url)).resolves.toBeNull();
    }
    expect(clock.armed()).toBe(0);
  });

  it('an unkeyable response URL is a capture that answers nothing', async () => {
    const { store } = setup();
    store.navigationStarted(1, 'req');
    const ask = track(store.ask(1, PAGE));
    store.captured(1, 'data:text/html,x', 'rows');
    await flush();
    expect(ask).toEqual({ done: true, value: null });
  });

  it('keeps tabs apart: a capture settles only its own tab’s waiters', async () => {
    const { store } = setup();
    store.navigationStarted(2, 'req');
    const ask = track(store.ask(2, PAGE));
    store.captured(1, PAGE, 'tab 1');
    await flush();
    expect(ask.done).toBe(false);
    store.captured(2, PAGE, 'tab 2');
    await flush();
    expect(ask).toEqual({ done: true, value: 'tab 2' });
  });

  it('forget drops the capture and settles pending asks null, timers cleared', async () => {
    const { store, clock } = setup();
    store.captured(1, PAGE, 'rows');
    store.navigationStarted(1, 'req');
    const pending = track(store.ask(1, OTHER));
    store.forget(1);
    await flush();
    expect(pending).toEqual({ done: true, value: null });
    expect(clock.armed()).toBe(0);
    await expect(store.ask(1, PAGE)).resolves.toBeNull();
    expect(() => {
      store.forget(99);
    }).not.toThrow();
  });

  it('caps pending asks per tab: the oldest settles null first', async () => {
    const { store, clock } = setup();
    store.navigationStarted(1, 'req');
    const first = track(store.ask(1, PAGE));
    const second = track(store.ask(1, PAGE));
    const third = track(store.ask(1, PAGE));
    await flush();
    expect(first).toEqual({ done: true, value: null });
    expect([second.done, third.done]).toEqual([false, false]);
    expect(clock.armed()).toBe(2);
    store.captured(1, PAGE, 'rows');
    await flush();
    expect([second.value, third.value]).toEqual(['rows', 'rows']);
  });

  it('a timed-out waiter leaves the queue; its siblings still settle on the capture', async () => {
    const { store, clock } = setup();
    store.navigationStarted(1, 'req');
    const early = track(store.ask(1, PAGE));
    clock.advance(WAIT_MS / 2);
    const late = track(store.ask(1, PAGE));
    clock.advance(WAIT_MS / 2);
    await flush();
    expect(early).toEqual({ done: true, value: null });
    store.captured(1, PAGE, 'rows');
    await flush();
    expect(late).toEqual({ done: true, value: 'rows' });
  });

  it('evicts the least recently used tab past the capacity; a served read refreshes it', async () => {
    const { store, clock } = setup();
    for (const tab of [1, 2, 3]) store.captured(tab, PAGE, `tab ${String(tab)}`);
    await store.ask(1, PAGE);
    store.captured(4, PAGE, 'tab 4');
    await expect(store.ask(1, PAGE)).resolves.toBe('tab 1');
    await expect(store.ask(4, PAGE)).resolves.toBe('tab 4');
    await expect(store.ask(2, PAGE)).resolves.toBeNull();
    expect(clock.armed()).toBe(0);
  });

  it('rejects bounds that are not positive integers', () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => setup({ capacity: bad })).toThrow(/capacity/);
      expect(() => setup({ waitMs: bad })).toThrow(/waitMs/);
      expect(() => setup({ waitersPerTab: bad })).toThrow(/waitersPerTab/);
    }
  });

  it('defaults to the platform timer', async () => {
    const store = new NavigationCaptures<string>({ capacity: 1, waitMs: 1, waitersPerTab: 1 });
    store.navigationStarted(1, 'req');
    await expect(store.ask(1, PAGE)).resolves.toBeNull();
  });

  it("ignores a superseded request's error: the latest request stays in flight", async () => {
    const { store } = setup();
    store.navigationStarted(1, 'first');
    store.navigationStarted(1, 'second'); // a double click aborts the first request
    const ask = track(store.ask(1, PAGE));
    store.requestFailed(1, 'first');
    await flush();
    expect(ask.done).toBe(false);
    store.captured(1, PAGE, 'second rows');
    await flush();
    expect(ask).toEqual({ done: true, value: 'second rows' });
  });

  it("the latest request's error ends the wait: pending asks null, later asks at once", async () => {
    const { store, clock } = setup();
    store.captured(1, OTHER, 'previous page');
    store.navigationStarted(1, 'only');
    const pending = track(store.ask(1, PAGE));
    store.requestFailed(1, 'only');
    await flush();
    expect(pending).toEqual({ done: true, value: null });
    expect(clock.armed()).toBe(0);
    // A later no-event navigation (a service-worker page) does not wait…
    await expect(store.ask(1, PAGE)).resolves.toBeNull();
    // …and the previous page's capture stays retired.
    await expect(store.ask(1, OTHER)).resolves.toBeNull();
    expect(clock.armed()).toBe(0);
  });

  it('an error after the response, or for an unknown tab, changes nothing', async () => {
    const { store } = setup();
    store.navigationStarted(1, 'r');
    store.captured(1, PAGE, 'rows');
    store.requestFailed(1, 'r');
    await expect(store.ask(1, PAGE)).resolves.toBe('rows');
    expect(() => {
      store.requestFailed(9, 'r');
    }).not.toThrow();
  });
});
