/**
 * The capture-scoped push contracts: every content-script → DevTools push
 * names the page capture it belongs to (`FdtData.scriptSnapshotId`), so the
 * panel applies a push only onto that page's data, never onto the previous
 * or next page it shows while a refresh is in flight, and skips a refresh
 * for a capture it already shows.
 */
import { hasOnlyKeys, isRecord, ownValue } from '../../utils/is-record';
import { isScriptSnapshotId } from './script-source';
import { parseErrorWords } from './validate';

/** `notifyPanelReload`: the page finished its capture. */
export interface PanelReloadNotice {
  readonly snapshotId: string;
}

/** `allScriptsLoaded`: the page's scripts all loaded (only ever `true`). */
export interface AllScriptsLoadedPush {
  readonly snapshotId: string;
  readonly loaded: boolean;
}

/** `undefinedReferencesUpdated`: the page's full, append-only word list so far. */
export interface UndefinedReferencesPush {
  readonly snapshotId: string;
  readonly words: string[];
}

/**
 * The snapshot id of an exact-keyed record, or null.
 *
 * @param input The payload, untrusted.
 * @param keys Its permitted keys (`snapshotId` among them).
 * @returns The record and its id, or null on any violation.
 */
function captureRecord(
  input: unknown,
  keys: readonly string[]
): { readonly record: Record<string, unknown>; readonly snapshotId: string } | null {
  if (!isRecord(input) || !hasOnlyKeys(input, keys)) return null;
  const snapshotId = ownValue(input, 'snapshotId');
  return isScriptSnapshotId(snapshotId) ? { record: input, snapshotId } : null;
}

/**
 * Boundary guard of `notifyPanelReload` (direct receivers and the background relay).
 *
 * @param input The payload, untrusted.
 * @returns The notice, or null for anything but `{ snapshotId }`.
 */
export function parsePanelReloadNotice(input: unknown): PanelReloadNotice | null {
  const parsed = captureRecord(input, ['snapshotId']);
  return parsed === null ? null : { snapshotId: parsed.snapshotId };
}

/**
 * Boundary guard of `allScriptsLoaded`.
 *
 * @param input The payload, untrusted.
 * @returns The push, or null for anything but `{ snapshotId, loaded: boolean }`.
 */
export function parseAllScriptsLoadedPush(input: unknown): AllScriptsLoadedPush | null {
  const parsed = captureRecord(input, ['snapshotId', 'loaded']);
  if (parsed === null) return null;
  const loaded = ownValue(parsed.record, 'loaded');
  return typeof loaded === 'boolean' ? { snapshotId: parsed.snapshotId, loaded } : null;
}

/**
 * Boundary guard of `undefinedReferencesUpdated` (the word list keeps its
 * own limits check).
 *
 * @param input The payload, untrusted.
 * @returns The push, or null for anything but `{ snapshotId, words }` within limits.
 */
export function parseUndefinedReferencesPush(input: unknown): UndefinedReferencesPush | null {
  const parsed = captureRecord(input, ['snapshotId', 'words']);
  if (parsed === null) return null;
  const words = parseErrorWords(ownValue(parsed.record, 'words'));
  return words === null ? null : { snapshotId: parsed.snapshotId, words };
}
