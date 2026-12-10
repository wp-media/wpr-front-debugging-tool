/**
 * Capture pushes onto the panel's data — pure. Each push names its page
 * capture and carries its channel's full state, which only ever grows for
 * one capture (`allScriptsLoaded` goes `false` → `true`; the word list is
 * append-only, each list extending the previous one). So a push applies by
 * monotonic merge, never by replacement: re-applying one, or applying an
 * older one after a newer answer, can never move the data backwards. That
 * lets a push that lands while a refresh is in flight be applied live and
 * again after the answer, with the newest state kept whatever the order.
 */
import type {
  AllScriptsLoadedPush,
  UndefinedReferencesPush
} from '../../../lib/messaging/capture-pushes';
import type { FdtData } from '../../../lib/wp-rocket/types';

/** One push, tagged with its channel. */
export type CapturePush =
  | ({ readonly channel: 'allScriptsLoaded' } & AllScriptsLoadedPush)
  | ({ readonly channel: 'undefinedReferences' } & UndefinedReferencesPush);

/** The latest push per channel not yet merged onto its capture's data. */
export interface PendingPushes {
  readonly allScriptsLoaded?: CapturePush & { readonly channel: 'allScriptsLoaded' };
  readonly undefinedReferences?: CapturePush & { readonly channel: 'undefinedReferences' };
}

/** Nothing pending. */
export const NO_PENDING_PUSHES: PendingPushes = {};

/**
 * Whether a push belongs to the capture `data` was read from. Data without
 * an identity (none is ever served without one) accepts it, as before
 * pushes carried one.
 *
 * @param data The loaded data.
 * @param snapshotId The push's capture.
 * @returns True when the push may merge onto `data`.
 */
export function belongsTo(data: FdtData, snapshotId: string): boolean {
  return data.scriptSnapshotId === undefined || data.scriptSnapshotId === snapshotId;
}

/**
 * Merge one push onto its capture's data, monotonically.
 *
 * @param data The data (same capture — see {@link belongsTo}).
 * @param push The push.
 * @returns The merged data — `data` itself when nothing changes.
 */
export function mergePush(data: FdtData, push: CapturePush): FdtData {
  if (push.channel === 'allScriptsLoaded') {
    const loaded = data.allScriptsLoaded || push.loaded;
    return loaded === data.allScriptsLoaded ? data : { ...data, allScriptsLoaded: loaded };
  }
  // Append-only lists: the longer one extends the shorter.
  return push.words.length > data.undefinedReferencesOnPage.length
    ? { ...data, undefinedReferencesOnPage: push.words }
    : data;
}

/**
 * Hold a push for a later settle (latest per channel: each carries its
 * channel's full state for its capture).
 *
 * @param pending What is held.
 * @param push The push.
 * @returns What is held now.
 */
export function holdPush(pending: PendingPushes, push: CapturePush): PendingPushes {
  return push.channel === 'allScriptsLoaded'
    ? { ...pending, allScriptsLoaded: push }
    : { ...pending, undefinedReferences: push };
}

/**
 * Merge the held pushes that belong to freshly settled data; the others (a
 * page not loaded yet) stay held.
 *
 * @param pending What is held.
 * @param data The settled data.
 * @returns The merged data (`data` itself when nothing applied) and what stays held.
 */
export function drainPushes(
  pending: PendingPushes,
  data: FdtData
): { readonly data: FdtData; readonly pending: PendingPushes } {
  let merged = data;
  let kept: PendingPushes = NO_PENDING_PUSHES;
  for (const push of [pending.allScriptsLoaded, pending.undefinedReferences]) {
    if (push === undefined) continue;
    if (belongsTo(data, push.snapshotId)) merged = mergePush(merged, push);
    else kept = holdPush(kept, push);
  }
  return { data: merged, pending: kept };
}
