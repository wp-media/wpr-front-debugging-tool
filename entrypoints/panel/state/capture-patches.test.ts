/** Capture pushes onto the panel's data: ownership, monotonic merge, hold and drain. */
import { describe, expect, it } from 'vitest';
import {
  NO_PENDING_PUSHES,
  belongsTo,
  drainPushes,
  holdPush,
  mergePush,
  type CapturePush
} from './capture-patches';
import { makeFdtData } from './fixtures';

const A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const loaded = (snapshotId: string, value: boolean): CapturePush => ({
  channel: 'allScriptsLoaded',
  snapshotId,
  loaded: value
});
const words = (snapshotId: string, list: string[]): CapturePush => ({
  channel: 'undefinedReferences',
  snapshotId,
  words: list
});

describe('belongsTo', () => {
  it('matches the data’s own capture only', () => {
    const data = makeFdtData({ scriptSnapshotId: A });
    expect(belongsTo(data, A)).toBe(true);
    expect(belongsTo(data, B)).toBe(false);
  });

  it('accepts any push onto data without an identity', () => {
    expect(belongsTo(makeFdtData(), A)).toBe(true);
  });
});

describe('mergePush', () => {
  it('turns allScriptsLoaded on, never off', () => {
    const off = makeFdtData({ allScriptsLoaded: false });
    expect(mergePush(off, loaded(A, true)).allScriptsLoaded).toBe(true);
    const on = makeFdtData({ allScriptsLoaded: true });
    expect(mergePush(on, loaded(A, false))).toBe(on);
  });

  it('keeps the longer word list (append-only lists: it extends the shorter)', () => {
    const data = makeFdtData({ undefinedReferencesOnPage: ['a'] });
    expect(mergePush(data, words(A, ['a', 'b'])).undefinedReferencesOnPage).toEqual(['a', 'b']);
    const longer = makeFdtData({ undefinedReferencesOnPage: ['a', 'b'] });
    expect(mergePush(longer, words(A, ['a']))).toBe(longer);
    expect(mergePush(longer, words(A, ['a', 'b']))).toBe(longer);
  });

  it('is idempotent and order-free (re-applying or applying late never moves back)', () => {
    const base = makeFdtData({ allScriptsLoaded: false, undefinedReferencesOnPage: [] });
    const pushes = [words(A, ['a']), loaded(A, true), words(A, ['a', 'b'])];
    const forward = pushes.reduce(mergePush, base);
    const backward = [...pushes].reverse().reduce(mergePush, base);
    const twice = [...pushes, ...pushes].reduce(mergePush, base);
    for (const result of [backward, twice]) {
      expect(result.allScriptsLoaded).toBe(forward.allScriptsLoaded);
      expect(result.undefinedReferencesOnPage).toEqual(forward.undefinedReferencesOnPage);
    }
  });
});

describe('holdPush / drainPushes', () => {
  it('holds the latest push per channel', () => {
    const held = holdPush(
      holdPush(holdPush(NO_PENDING_PUSHES, words(A, ['a'])), loaded(A, true)),
      words(A, ['a', 'b'])
    );
    expect(held).toEqual({
      allScriptsLoaded: loaded(A, true),
      undefinedReferences: words(A, ['a', 'b'])
    });
  });

  it('merges the pushes of the settled capture and keeps the others held', () => {
    const held = holdPush(holdPush(NO_PENDING_PUSHES, loaded(A, true)), words(B, ['x']));
    const data = makeFdtData({ scriptSnapshotId: A, allScriptsLoaded: false });
    const drained = drainPushes(held, data);
    expect(drained.data.allScriptsLoaded).toBe(true);
    expect(drained.data.undefinedReferencesOnPage).toEqual(data.undefinedReferencesOnPage);
    expect(drained.pending).toEqual({ undefinedReferences: words(B, ['x']) });
  });

  it('hands back the data itself when nothing applies', () => {
    const data = makeFdtData({ scriptSnapshotId: A });
    expect(drainPushes(NO_PENDING_PUSHES, data)).toEqual({ data, pending: NO_PENDING_PUSHES });
    expect(drainPushes(holdPush(NO_PENDING_PUSHES, loaded(B, true)), data).data).toBe(data);
  });
});
