/** The capture-scoped push guards: exact keys, a generated snapshot id, a valid value. */
import { describe, expect, it } from 'vitest';
import {
  parseAllScriptsLoadedPush,
  parsePanelReloadNotice,
  parseUndefinedReferencesPush
} from './capture-pushes';

const ID = '0123456789abcdef0123456789abcdef';

describe('parsePanelReloadNotice', () => {
  it('accepts exactly { snapshotId } with a generated id, rebuilt', () => {
    const input = { snapshotId: ID };
    const notice = parsePanelReloadNotice(input);
    expect(notice).toEqual({ snapshotId: ID });
    expect(notice).not.toBe(input);
  });

  it('refuses everything else', () => {
    for (const input of [
      undefined,
      null,
      ID,
      [],
      {},
      { snapshotId: 'not-an-id' },
      { snapshotId: ID.slice(1) },
      { snapshotId: 42 },
      { snapshotId: ID, extra: true },
      Object.create({ snapshotId: ID }) as unknown
    ]) {
      expect(parsePanelReloadNotice(input), JSON.stringify(input)).toBeNull();
    }
  });
});

describe('parseAllScriptsLoadedPush', () => {
  it('accepts exactly { snapshotId, loaded: boolean }', () => {
    expect(parseAllScriptsLoadedPush({ snapshotId: ID, loaded: true })).toEqual({
      snapshotId: ID,
      loaded: true
    });
  });

  it('refuses everything else', () => {
    for (const input of [
      true,
      { snapshotId: ID },
      { snapshotId: ID, loaded: 'yes' },
      { snapshotId: 'x', loaded: true },
      { snapshotId: ID, loaded: true, extra: 1 },
      Object.assign(Object.create({ loaded: true }) as object, { snapshotId: ID })
    ]) {
      expect(parseAllScriptsLoadedPush(input), JSON.stringify(input)).toBeNull();
    }
  });
});

describe('parseUndefinedReferencesPush', () => {
  it('accepts exactly { snapshotId, words } within the word limits, rebuilt', () => {
    const input = { snapshotId: ID, words: ['jQuery'] };
    const push = parseUndefinedReferencesPush(input);
    expect(push).toEqual(input);
    expect(push?.words).not.toBe(input.words);
  });

  it('refuses everything else', () => {
    for (const input of [
      ['jQuery'],
      { snapshotId: ID },
      { snapshotId: ID, words: [1] },
      { snapshotId: ID, words: Array.from({ length: 51 }, () => 'w') },
      { snapshotId: 'x', words: ['w'] },
      { snapshotId: ID, words: ['w'], extra: 1 }
    ]) {
      expect(parseUndefinedReferencesPush(input), JSON.stringify(input)).toBeNull();
    }
  });
});
