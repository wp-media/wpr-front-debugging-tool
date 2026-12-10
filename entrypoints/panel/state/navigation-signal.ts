/**
 * The panel's browser-side page-change signal: DevTools' own
 * `devtools.network.onNavigated` for the inspected window. It fires on every
 * committed navigation — links, address bar, reload, back/forward — with no
 * page cooperation, so the panel refreshes even when the content script's
 * capture push never reaches it. It also fires on same-document URL changes
 * (`history.pushState`, fragment moves); a fragment-only move is filtered
 * here (the document, and so the panel's data, is unchanged), while a
 * `pushState` costs one cheap re-ask of the cached capture.
 */
import { createLogger, type Logger } from '../../../lib/logger';
import type { MessagingEdges } from './edges';

const log = createLogger('panel');

/** The listener slice of the event this module uses (structural, test-injectable). */
export interface NavigatedEvent {
  addListener(listener: (url: string) => void): void;
  removeListener(listener: (url: string) => void): void;
}

/** `browser` as this context may or may not have it (feature-detected, never trusted). */
interface DevtoolsNetworkApi {
  readonly devtools?: { readonly network?: { readonly onNavigated?: unknown } };
}

/**
 * Feature-detect the inspected window's navigation event.
 *
 * @param api The extension namespace (`browser`).
 * @returns The event, or null outside a DevTools context (or a browser
 *   without it) — the panel then relies on the capture push alone.
 */
export function inspectedNavigatedEvent(api: unknown): NavigatedEvent | null {
  const event = (api as DevtoolsNetworkApi | null)?.devtools?.network?.onNavigated;
  if (typeof event !== 'object' || event === null) return null;
  const { addListener, removeListener } = event as Partial<NavigatedEvent>;
  return typeof addListener === 'function' && typeof removeListener === 'function'
    ? (event as NavigatedEvent)
    : null;
}

/**
 * Whether `next` only moved the fragment of `previous` (same document). Per
 * HTML's navigation rules a fragment navigation needs a target URL WITH a
 * fragment: `/p#x` → `/p` loads a new document, as does a reload (identical
 * URLs). A history traversal back to a fragment-less entry of the same
 * document is not told apart by URL; it re-asks (cheap, never stale).
 *
 * @param previous The last navigated URL (null: none seen yet).
 * @param next The URL just navigated to.
 * @returns True when `next` has a fragment and differs from `previous` only there.
 */
export function isFragmentOnlyMove(previous: string | null, next: string): boolean {
  if (previous === null || previous === next || !next.includes('#')) return false;
  return withoutFragment(previous) === withoutFragment(next);
}

/**
 * A URL without its fragment (plain string cut: the event hands serialized
 * URLs, where the first `#` starts the fragment).
 *
 * @param url A serialized URL.
 * @returns The URL up to its first `#`.
 */
function withoutFragment(url: string): string {
  const hash = url.indexOf('#');
  return hash === -1 ? url : url.slice(0, hash);
}

/**
 * Add the navigation signal to the panel's edges.
 *
 * @param edges The messaging edges (always registered).
 * @param event The inspected window's navigation event, or null.
 * @param logger Logger seam for tests.
 * @returns `edges` itself without an event; otherwise edges whose `receive`
 *   also forwards each document-changing navigation to
 *   `onInspectedNavigated`, and whose stop handle releases both.
 */
export function withNavigationSignal(
  edges: MessagingEdges,
  event: NavigatedEvent | null,
  logger: Logger = log
): MessagingEdges {
  if (event === null) {
    logger.debug('No inspected-window navigation event — the capture push alone drives refreshes');
    return edges;
  }
  return {
    receive: (receivers) => {
      const stopInner = edges.receive(receivers);
      let lastUrl: string | null = null;
      /**
       * Forward one reported navigation unless it only moved the fragment.
       *
       * @param url The navigated URL, as the event hands it (untrusted shape).
       */
      const onNavigated = (url: unknown): void => {
        // A listener must never throw into the event's other listeners.
        try {
          const next = typeof url === 'string' ? url : null;
          if (next !== null && isFragmentOnlyMove(lastUrl, next)) {
            lastUrl = next;
            return;
          }
          lastUrl = next;
          receivers.onInspectedNavigated(next);
        } catch (cause) {
          logger.error('Handling an inspected-window navigation failed', cause);
        }
      };
      try {
        event.addListener(onNavigated);
      } catch (cause) {
        // Never leave the inner receivers registered behind a failed start.
        stopInner();
        throw cause;
      }
      return () => {
        event.removeListener(onNavigated);
        stopInner();
      };
    }
  };
}
