/**
 * The `notifyPanelReload` push contract: a content script that just captured
 * its page tells DevTools which capture it is, so a panel already showing
 * that capture (it asked the new page first) can skip a redundant request.
 */
import { hasOnlyKeys, isRecord, ownValue } from '../../utils/is-record';
import { isScriptSnapshotId } from './script-source';

/** The push's payload: the captured page's identity (`FdtData.scriptSnapshotId`). */
export interface PanelReloadNotice {
  readonly snapshotId: string;
}

/**
 * Boundary guard of the push (direct receivers and the background relay).
 *
 * @param input The payload, untrusted.
 * @returns The notice, or null for anything but `{ snapshotId }` with a
 *   generated snapshot id.
 */
export function parsePanelReloadNotice(input: unknown): PanelReloadNotice | null {
  if (!isRecord(input) || !hasOnlyKeys(input, ['snapshotId'])) return null;
  const snapshotId = ownValue(input, 'snapshotId');
  return isScriptSnapshotId(snapshotId) ? { snapshotId } : null;
}
