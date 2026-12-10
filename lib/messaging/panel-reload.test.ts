/** The capture push's boundary guard: exactly `{ snapshotId }` with a generated id. */
import { describe, expect, it } from 'vitest';
import { parsePanelReloadNotice } from './panel-reload';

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
