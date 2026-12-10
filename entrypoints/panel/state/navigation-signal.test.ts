/**
 * The DevTools navigation signal: feature detection, the fragment-only filter,
 * forwarding into the store's receivers, listener isolation and teardown.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Logger } from '../../../lib/logger';
import type { MessagingEdges, PanelReceivers } from './edges';
import {
  inspectedNavigatedEvent,
  isFragmentOnlyMove,
  withNavigationSignal,
  type NavigatedEvent
} from './navigation-signal';

/** A logger recording every call. */
function logDouble() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } satisfies Logger;
}

/** Receivers recording every call. */
function receiversDouble() {
  return {
    onPanelSearch: vi.fn(),
    onAllScriptsLoaded: vi.fn(),
    onUndefinedReferences: vi.fn(),
    onPanelReload: vi.fn(),
    onInspectedNavigated: vi.fn()
  } satisfies PanelReceivers;
}

/** An event double: one listener set, `fire` delivers to each. */
function eventDouble() {
  const listeners = new Set<(url: string) => void>();
  return {
    addListener: vi.fn((listener: (url: string) => void) => listeners.add(listener)),
    removeListener: vi.fn((listener: (url: string) => void) => listeners.delete(listener)),
    fire(url: unknown): void {
      for (const listener of [...listeners]) listener(url as string);
    },
    get count(): number {
      return listeners.size;
    }
  } satisfies NavigatedEvent & Record<string, unknown>;
}

/** Inner edges recording registration and stop. */
function innerEdges() {
  const stop = vi.fn();
  const edges = {
    receive: vi.fn<(receivers: PanelReceivers) => () => void>(() => stop)
  } satisfies MessagingEdges;
  return { edges, stop };
}

describe('inspectedNavigatedEvent', () => {
  it('finds devtools.network.onNavigated', () => {
    const event = eventDouble();
    expect(inspectedNavigatedEvent({ devtools: { network: { onNavigated: event } } })).toBe(event);
  });

  it('is null outside DevTools or for a malformed event', () => {
    for (const api of [
      null,
      undefined,
      {},
      { devtools: {} },
      { devtools: { network: {} } },
      { devtools: { network: { onNavigated: null } } },
      { devtools: { network: { onNavigated: { addListener: () => undefined } } } },
      { devtools: { network: { onNavigated: () => undefined } } }
    ]) {
      expect(inspectedNavigatedEvent(api), JSON.stringify(api)).toBeNull();
    }
  });
});

describe('isFragmentOnlyMove', () => {
  it('is true when only the fragment differs and the target has one', () => {
    expect(isFragmentOnlyMove('https://a.test/p', 'https://a.test/p#x')).toBe(true);
    expect(isFragmentOnlyMove('https://a.test/p#x', 'https://a.test/p#y')).toBe(true);
    expect(isFragmentOnlyMove('https://a.test/p#x', 'https://a.test/p#')).toBe(true);
  });

  it('is false when the target drops the fragment (HTML loads a new document)', () => {
    expect(isFragmentOnlyMove('https://a.test/p#x', 'https://a.test/p')).toBe(false);
  });

  it('is false for a reload (identical URLs), another path or query, or no previous URL', () => {
    expect(isFragmentOnlyMove('https://a.test/p', 'https://a.test/p')).toBe(false);
    expect(isFragmentOnlyMove('https://a.test/p#x', 'https://a.test/p#x')).toBe(false);
    expect(isFragmentOnlyMove('https://a.test/p', 'https://a.test/q')).toBe(false);
    expect(isFragmentOnlyMove('https://a.test/p?a=1#x', 'https://a.test/p?a=2#x')).toBe(false);
    expect(isFragmentOnlyMove(null, 'https://a.test/p#x')).toBe(false);
  });
});

describe('withNavigationSignal', () => {
  it('returns the edges themselves without an event', () => {
    const { edges } = innerEdges();
    expect(withNavigationSignal(edges, null, logDouble())).toBe(edges);
  });

  it('registers the inner receivers and forwards document-changing navigations', () => {
    const { edges } = innerEdges();
    const event = eventDouble();
    const receivers = receiversDouble();
    withNavigationSignal(edges, event, logDouble()).receive(receivers);
    expect(edges.receive).toHaveBeenCalledWith(receivers);

    event.fire('https://a.test/p');
    event.fire('https://a.test/p'); // reload
    event.fire('https://a.test/q'); // another document
    expect(receivers.onInspectedNavigated).toHaveBeenCalledTimes(3);
    expect(receivers.onInspectedNavigated).toHaveBeenLastCalledWith('https://a.test/q');
  });

  it('skips fragment-only moves (same document), tracking the latest URL', () => {
    const { edges } = innerEdges();
    const event = eventDouble();
    const receivers = receiversDouble();
    withNavigationSignal(edges, event, logDouble()).receive(receivers);
    event.fire('https://a.test/p');
    event.fire('https://a.test/p#one');
    event.fire('https://a.test/p#two');
    expect(receivers.onInspectedNavigated).toHaveBeenCalledTimes(1);
    // A reload of the fragment URL is a new document.
    event.fire('https://a.test/p#two');
    expect(receivers.onInspectedNavigated).toHaveBeenCalledTimes(2);
  });

  it('still forwards a navigation whose URL is not a string (never drops a signal)', () => {
    const { edges } = innerEdges();
    const event = eventDouble();
    const receivers = receiversDouble();
    withNavigationSignal(edges, event, logDouble()).receive(receivers);
    event.fire(undefined);
    expect(receivers.onInspectedNavigated).toHaveBeenCalledExactlyOnceWith(null);
  });

  it('contains a throwing receiver (logged, the event keeps working)', () => {
    const { edges } = innerEdges();
    const event = eventDouble();
    const receivers = receiversDouble();
    const log = logDouble();
    receivers.onInspectedNavigated.mockImplementationOnce(() => {
      throw new Error('boom');
    });
    withNavigationSignal(edges, event, log).receive(receivers);
    expect(() => {
      event.fire('https://a.test/p');
    }).not.toThrow();
    expect(log.error).toHaveBeenCalledOnce();
    event.fire('https://a.test/q');
    expect(receivers.onInspectedNavigated).toHaveBeenCalledTimes(2);
  });

  it('stops the inner receivers when the listener cannot register', () => {
    const { edges, stop } = innerEdges();
    const event = eventDouble();
    event.addListener.mockImplementationOnce(() => {
      throw new Error('event gone');
    });
    expect(() =>
      withNavigationSignal(edges, event, logDouble()).receive(receiversDouble())
    ).toThrow('event gone');
    expect(stop).toHaveBeenCalledOnce();
  });

  it('stops both the listener and the inner receivers', () => {
    const { edges, stop } = innerEdges();
    const event = eventDouble();
    const receivers = receiversDouble();
    const off = withNavigationSignal(edges, event, logDouble()).receive(receivers);
    expect(event.count).toBe(1);
    off();
    expect(event.count).toBe(0);
    expect(stop).toHaveBeenCalledOnce();
    event.fire('https://a.test/p');
    expect(receivers.onInspectedNavigated).not.toHaveBeenCalled();
  });
});
