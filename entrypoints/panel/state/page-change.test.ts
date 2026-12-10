/** What a mid-flight page change owes the settle, and when that means one more request. */
import { describe, expect, it } from 'vitest';
import {
  NO_FOLLOW_UP,
  RECEIVER_WAIT_DELAYS_MS,
  isServedUrl,
  needsFollowUp,
  owedAfter,
  receiverWaitDelay,
  type FollowUp
} from './page-change';

const navigated = (servedPage: boolean) => ({ kind: 'navigated', servedPage }) as const;
const captured = (snapshotId: string) => ({ kind: 'captured', snapshotId }) as const;
const ALWAYS: FollowUp = { kind: 'always', servedPage: true };

describe('owedAfter', () => {
  it('owes an unconditional follow-up after a navigation, whatever was owed', () => {
    for (const owed of [
      NO_FOLLOW_UP,
      { kind: 'always', servedPage: false },
      { kind: 'unless-showing', snapshotId: 'a' }
    ] satisfies FollowUp[]) {
      expect(owedAfter(owed, navigated(true))).toEqual({ kind: 'always', servedPage: true });
    }
  });

  it('carries the latest navigation’s served-page fact', () => {
    expect(owedAfter(ALWAYS, navigated(false))).toEqual({ kind: 'always', servedPage: false });
  });

  it('owes a capture-conditional follow-up after a capture push', () => {
    expect(owedAfter(NO_FOLLOW_UP, captured('a'))).toEqual({
      kind: 'unless-showing',
      snapshotId: 'a'
    });
  });

  it('keeps the newest capture among pushes (the document the tab shows now)', () => {
    const owed = owedAfter(owedAfter(NO_FOLLOW_UP, captured('a')), captured('b'));
    expect(owed).toEqual({ kind: 'unless-showing', snapshotId: 'b' });
  });

  it('never weakens an owed navigation into a capture condition', () => {
    expect(owedAfter(ALWAYS, captured('a'))).toBe(ALWAYS);
  });
});

describe('needsFollowUp', () => {
  it('needs none when nothing is owed', () => {
    expect(needsFollowUp(NO_FOLLOW_UP, null)).toBe(false);
    expect(needsFollowUp(NO_FOLLOW_UP, 'a')).toBe(false);
  });

  it('always needs one after a mid-flight navigation', () => {
    expect(needsFollowUp(ALWAYS, 'a')).toBe(true);
    expect(needsFollowUp(ALWAYS, null)).toBe(true);
  });

  it('needs one unless the settle shows the pushed capture', () => {
    const owed: FollowUp = { kind: 'unless-showing', snapshotId: 'b' };
    expect(needsFollowUp(owed, 'b')).toBe(false);
    expect(needsFollowUp(owed, 'a')).toBe(true);
    expect(needsFollowUp(owed, null)).toBe(true);
  });
});

describe('isServedUrl', () => {
  it('is true for http(s) pages only (the content script’s match patterns)', () => {
    expect(isServedUrl('https://a.test/p')).toBe(true);
    expect(isServedUrl('HTTP://a.test/')).toBe(true);
    for (const url of [null, '', 'chrome://newtab/', 'about:blank', 'file:///x', 'data:,x']) {
      expect(isServedUrl(url), String(url)).toBe(false);
    }
  });
});

describe('receiverWaitDelay', () => {
  it('walks the bounded backoff, then stops', () => {
    RECEIVER_WAIT_DELAYS_MS.forEach((delay, attempt) => {
      expect(receiverWaitDelay(attempt)).toBe(delay);
    });
    expect(receiverWaitDelay(RECEIVER_WAIT_DELAYS_MS.length)).toBeNull();
  });

  it('grows and stays bounded (under 10 s in all)', () => {
    const total = RECEIVER_WAIT_DELAYS_MS.reduce((sum, delay) => sum + delay, 0);
    expect(total).toBeLessThan(10_000);
    for (let i = 1; i < RECEIVER_WAIT_DELAYS_MS.length; i += 1) {
      expect(RECEIVER_WAIT_DELAYS_MS[i]).toBeGreaterThan(RECEIVER_WAIT_DELAYS_MS[i - 1] ?? 0);
    }
  });
});
