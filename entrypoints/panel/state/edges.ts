/**
 * The panel's real messaging edges — the transport boundary between the data
 * layer's logic and `@webext-core/messaging`.
 *
 * Every received payload is untrusted here (any context can send into the
 * runtime): search actions and push batches are narrowed with the boundary
 * validators before any handler runs, senders are resolved to tab ids for
 * the push channels (the data layer leans on the ids for its tab-scoping),
 * and the request edge targets exactly one tab — the devtools-inspected one —
 * over the tab transport `selectTabAsks` picked (direct, or the background
 * relay where this context has no `tabs` API).
 *
 * The devtools context: extension pages loaded inside a DevTools window (the
 * `devtools_page` and every panel/sidebar page it created) run with the
 * DevTools extension APIs available — `devtools.inspectedWindow.tabId`
 * included, per the API's own documentation. The accessor stays
 * feature-detected so a non-DevTools context degrades to "no inspected tab"
 * (the request then fails as the expected no-receiver case and the panel
 * reports its error state) instead of throwing on a missing namespace.
 */
import { onMessage } from '../../../lib/messaging/index';
import { resolveSenderTabId } from '../../../lib/messaging/sender';
import type { TabAsks } from '../../../lib/messaging/tab-asks';
import {
  parseAllScriptsLoadedPush,
  parsePanelReloadNotice,
  parseUndefinedReferencesPush,
  type AllScriptsLoadedPush,
  type UndefinedReferencesPush
} from '../../../lib/messaging/capture-pushes';
import { parsePanelSearchAction } from '../../../lib/messaging/validate';
import { createLogger } from '../../../lib/logger';
import type { PanelSearchAction } from '../../../lib/wp-rocket/types';
import type { FdtDataDeps } from './use-fdt-data';

const log = createLogger('panel');

/**
 * The handlers the data layer reaches through `MessagingEdges.receive` —
 * already narrowed at the boundary, with sender tab ids resolved for the
 * push channels the tab-scoping checks.
 */
export interface PanelReceivers {
  /** A validated devtools search action (the find stream into the store). */
  onPanelSearch(payload: PanelSearchAction): void;
  /** A capture's scripts are all loaded now. */
  onAllScriptsLoaded(push: AllScriptsLoadedPush, senderTabId: number | null): void;
  /** A capture's fresh undefined-references word list (already limit-checked). */
  onUndefinedReferences(push: UndefinedReferencesPush, senderTabId: number | null): void;
  /** The content script just captured a page, identified by its snapshot id. */
  onPanelReload(snapshotId: string, senderTabId: number | null): void;
  /**
   * The inspected window navigated (fragment-only moves filtered out). The
   * browser's own signal: it needs no page cooperation, so it also covers a
   * page whose capture push never reaches this panel.
   *
   * @param url The navigated URL (null when the event handed none).
   */
  onInspectedNavigated(url: string | null): void;
}

/** The receive seam the data layer runs against (tests inject doubles). */
export interface MessagingEdges {
  /** Register every receiver exactly once at mount; returns the stop handle. */
  receive(receivers: PanelReceivers): () => void;
}

/** The store's request seams, as {@link fdtRequestEdges} derives them. */
export type FdtRequestEdges = Pick<FdtDataDeps, 'canRequest' | 'request'>;

/**
 * The data store's request seams over the chosen tab transport.
 *
 * @param asks The panel's tab asks (`selectTabAsks`), or null when this
 *   context can reach no tab — the store then enters its unavailable state
 *   and never requests.
 * @returns `canRequest` + `request`. A `request` with no transport rejects
 *   (unreachable: the store checks `canRequest` first).
 */
export function fdtRequestEdges(asks: TabAsks | null): FdtRequestEdges {
  return {
    canRequest: () => asks !== null,
    request: (tabId) =>
      asks === null
        ? Promise.reject(new Error('This panel has no transport to ask the page for its data.'))
        : asks.getFdtData(tabId)
  };
}

/**
 * The `browser.devtools` namespace as this context may or may not have it —
 * typed structurally so the probe never assumes the namespace exists just
 * because the types say so (the panel runs only in DevTools windows, but the
 * access is feature-detected, never trusted).
 */
interface DevtoolsExtensions {
  readonly devtools?: { readonly inspectedWindow?: { readonly tabId?: unknown } };
}

/**
 * The inspected tab id behind the data layer's injectable accessor seam.
 *
 * @returns The id, or null when this context is not a DevTools window (or
 *   the current tab id is junk) — callers treat null as "nothing to ask".
 */
export function devtoolsInspectedTabId(): number | null {
  const api = browser as unknown as DevtoolsExtensions;
  const tabId = api.devtools?.inspectedWindow?.tabId;
  return typeof tabId === 'number' && tabId >= 0 ? tabId : null;
}

/** One warn line naming the invalid delivery (shared prefix, actionable). */
function warnInvalid(action: string, reason: string): void {
  log.warn(`Dropped an invalid ${action} message`, { reason });
}

/**
 * The runtime's real edges: typed messaging over the shared messenger, one
 * listener per protocol channel, payload validation at the receive boundary.
 */
export function realMessagingEdges(): MessagingEdges {
  return {
    receive: (receivers) => {
      const removers: Array<() => void> = [
        onMessage('panelSearch', ({ data }) => {
          // The runtime sender is untrusted: the payload is narrowed (or
          // dropped with a name) before it reaches the shell state.
          const payload = parsePanelSearchAction(data);
          if (payload === null) {
            warnInvalid('panelSearch', 'unknown action, malformed relay tab id, or extra keys');
          } else {
            receivers.onPanelSearch(payload);
          }
          return true;
        }),
        onMessage('allScriptsLoaded', ({ data, sender }) => {
          const push = parseAllScriptsLoadedPush(data);
          if (push === null) {
            warnInvalid('allScriptsLoaded', 'payload is not { snapshotId, loaded }');
          } else {
            receivers.onAllScriptsLoaded(push, resolveSenderTabId(sender));
          }
          return true;
        }),
        onMessage('undefinedReferencesUpdated', ({ data, sender }) => {
          const push = parseUndefinedReferencesPush(data);
          if (push === null) {
            warnInvalid(
              'undefinedReferencesUpdated',
              'payload is not { snapshotId, words } or the list broke its limits'
            );
          } else {
            receivers.onUndefinedReferences(push, resolveSenderTabId(sender));
          }
          return true;
        }),
        onMessage('notifyPanelReload', ({ data, sender }) => {
          const notice = parsePanelReloadNotice(data);
          if (notice === null) {
            warnInvalid('notifyPanelReload', 'payload is not { snapshotId }');
          } else {
            receivers.onPanelReload(notice.snapshotId, resolveSenderTabId(sender));
          }
          return true;
        })
      ];
      return () => {
        for (const remove of removers) remove();
      };
    }
  };
}
