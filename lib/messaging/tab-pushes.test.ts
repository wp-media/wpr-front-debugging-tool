import { describe, expect, it } from 'vitest';
import type { ProtocolMap } from './protocol';
import {
  TAB_PUSHES,
  TAB_PUSH_PORT_NAME,
  isTabPush,
  parseTabPushEnvelope,
  parseTabPushSubscription,
  tabPushEnvelope,
  type TabPushPayloads
} from './tab-pushes';

/** The capture push's payload (a generated snapshot id). */
const NOTICE = { snapshotId: '0123456789abcdef0123456789abcdef' };

/** An `allScriptsLoaded` payload for the same capture. */
const loadedPush = (loaded: boolean) => ({ snapshotId: NOTICE.snapshotId, loaded });

/** An `undefinedReferencesUpdated` payload for the same capture. */
const wordsPush = (words: string[]) => ({ snapshotId: NOTICE.snapshotId, words });

/** Compile-time: each relayed push's payload is the protocol row's own payload type. */
type RowPayload<K extends keyof ProtocolMap> = Parameters<ProtocolMap[K]>[0];
const payloadsMatchProtocol: {
  [K in keyof TabPushPayloads]: [TabPushPayloads[K]] extends [RowPayload<K>]
    ? [RowPayload<K>] extends [TabPushPayloads[K]]
      ? true
      : false
    : false;
} = { notifyPanelReload: true, allScriptsLoaded: true, undefinedReferencesUpdated: true };

describe('the closed push list', () => {
  it('relays exactly the three content-script → panel pushes', () => {
    expect(TAB_PUSHES).toEqual([
      'notifyPanelReload',
      'allScriptsLoaded',
      'undefinedReferencesUpdated'
    ]);
    expect(payloadsMatchProtocol).toBeTruthy();
    expect(TAB_PUSH_PORT_NAME).toBe('tab-pushes');
  });

  it('names only its own rows (never another protocol row or a prototype key)', () => {
    for (const push of TAB_PUSHES) expect(isTabPush(push)).toBe(true);
    for (const value of [
      'panelSearch',
      'getFdtData',
      'getPageHeaders',
      'toString',
      'constructor',
      '',
      1,
      null
    ]) {
      expect(isTabPush(value), String(value)).toBe(false);
    }
  });
});

describe('tabPushEnvelope — the background side', () => {
  it('wraps each push with its validated payload', () => {
    expect(tabPushEnvelope('notifyPanelReload', 4, NOTICE)).toEqual({
      tabId: 4,
      push: 'notifyPanelReload',
      data: NOTICE
    });
    expect(tabPushEnvelope('allScriptsLoaded', 4, loadedPush(true))).toEqual({
      tabId: 4,
      push: 'allScriptsLoaded',
      data: loadedPush(true)
    });
    expect(tabPushEnvelope('allScriptsLoaded', 4, loadedPush(false))).toEqual({
      tabId: 4,
      push: 'allScriptsLoaded',
      data: loadedPush(false)
    });
    expect(tabPushEnvelope('undefinedReferencesUpdated', 4, wordsPush(['jQuery', 'wp']))).toEqual({
      tabId: 4,
      push: 'undefinedReferencesUpdated',
      data: wordsPush(['jQuery', 'wp'])
    });
  });

  it('refuses a payload the panel’s own receiver would refuse', () => {
    expect(tabPushEnvelope('notifyPanelReload', 4, true)).toBeNull();
    expect(tabPushEnvelope('notifyPanelReload', 4, undefined)).toBeNull();
    expect(tabPushEnvelope('notifyPanelReload', 4, { snapshotId: 'not-an-id' })).toBeNull();
    for (const data of [
      'true',
      1,
      null,
      undefined,
      true, // the payload-less (pre-capture-id) shape
      { snapshotId: NOTICE.snapshotId, loaded: 'yes' },
      { snapshotId: 'not-an-id', loaded: true },
      { ...loadedPush(true), extra: 1 }
    ]) {
      expect(tabPushEnvelope('allScriptsLoaded', 4, data), JSON.stringify(data)).toBeNull();
    }
    for (const words of [
      null,
      'jQuery',
      [1],
      [''],
      ['x'.repeat(201)],
      Array.from({ length: 51 }, () => 'w')
    ]) {
      expect(
        tabPushEnvelope('undefinedReferencesUpdated', 4, wordsPush(words as string[])),
        JSON.stringify(words)
      ).toBeNull();
    }
    for (const data of [
      ['jQuery'], // the payload-less (pre-capture-id) shape
      { snapshotId: 'not-an-id', words: ['w'] },
      { ...wordsPush(['w']), extra: 1 }
    ]) {
      expect(
        tabPushEnvelope('undefinedReferencesUpdated', 4, data),
        JSON.stringify(data)
      ).toBeNull();
    }
  });

  it('rebuilds the word list (no extra array state rides along)', () => {
    const words = Object.assign(['a'], { extra: 1 });
    const envelope = tabPushEnvelope('undefinedReferencesUpdated', 4, wordsPush(words));
    expect(envelope).toEqual({
      tabId: 4,
      push: 'undefinedReferencesUpdated',
      data: wordsPush(['a'])
    });
    expect(envelope?.push === 'undefinedReferencesUpdated' ? envelope.data.words : null).not.toBe(
      words
    );
  });
});

describe('parseTabPushEnvelope — the panel side', () => {
  it('round-trips every envelope the background builds', () => {
    for (const envelope of [
      tabPushEnvelope('notifyPanelReload', 0, NOTICE),
      tabPushEnvelope('allScriptsLoaded', 7, loadedPush(true)),
      tabPushEnvelope('undefinedReferencesUpdated', 7, wordsPush(['x']))
    ]) {
      expect(parseTabPushEnvelope(structuredClone(envelope))).toEqual(envelope);
    }
  });

  it('refuses every contract break', () => {
    for (const input of [
      null,
      'notifyPanelReload',
      [],
      { push: 'notifyPanelReload' },
      { tabId: -1, push: 'notifyPanelReload' },
      { tabId: 1.5, push: 'notifyPanelReload' },
      { tabId: '1', push: 'notifyPanelReload' },
      { tabId: 1, push: 'panelSearch', data: { action: 'cancelSearch' } },
      { tabId: 1, push: 'toString' },
      { tabId: 1, push: 'notifyPanelReload', data: NOTICE, extra: true },
      { tabId: 1, push: 'notifyPanelReload', data: 1 },
      { tabId: 1, push: 'notifyPanelReload' },
      { tabId: 1, push: 'allScriptsLoaded' },
      { tabId: 1, push: 'allScriptsLoaded', data: 'yes' },
      { tabId: 1, push: 'allScriptsLoaded', data: true },
      { tabId: 1, push: 'undefinedReferencesUpdated', data: [42] }
    ]) {
      expect(parseTabPushEnvelope(input), JSON.stringify(input)).toBeNull();
    }
  });

  it('ignores an inherited field (a polluted prototype supplies nothing)', () => {
    const input = Object.create({ data: true }) as Record<string, unknown>;
    input['tabId'] = 1;
    input['push'] = 'allScriptsLoaded';
    expect(parseTabPushEnvelope(input)).toBeNull();
  });
});

describe('parseTabPushSubscription', () => {
  it('accepts exactly { tabId } with a usable id', () => {
    expect(parseTabPushSubscription({ tabId: 0 })).toBe(0);
    expect(parseTabPushSubscription({ tabId: 12 })).toBe(12);
  });

  it('refuses everything else', () => {
    for (const input of [
      null,
      12,
      {},
      { tabId: -1 },
      { tabId: '12' },
      { tabId: 12, push: 'x' },
      [12]
    ]) {
      expect(parseTabPushSubscription(input), JSON.stringify(input)).toBeNull();
    }
  });
});
