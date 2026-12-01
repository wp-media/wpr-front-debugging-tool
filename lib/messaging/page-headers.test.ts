/**
 * The header ask's contract: the document key both sides meet on, the
 * ask/answer boundary guards, and the bounded sender.
 */
import { describe, expect, it } from 'vitest';
import {
  PAGE_HEADERS_ASK_TIMEOUT_MS,
  PAGE_HEADERS_WAIT_MS,
  askPageHeaders,
  documentKey,
  parsePageHeadersAsk,
  parsePageHeadersReply
} from './page-headers';
import type { ScheduleTimer } from './bounded-ask';

describe('documentKey', () => {
  it('drops the fragment and credentials, keeps path and query', () => {
    expect(documentKey('https://u:p@site.test/a/b?x=1&y=2#frag')).toBe(
      'https://site.test/a/b?x=1&y=2'
    );
    expect(documentKey('http://site.test')).toBe('http://site.test/');
  });

  it('converges engine spellings of one URL (case, default port, IDN)', () => {
    expect(documentKey('HTTPS://Site.TEST:443/p')).toBe(documentKey('https://site.test/p'));
    expect(documentKey('https://bücher.test/')).toBe('https://xn--bcher-kva.test/');
  });

  it('rejects unparsable, non-http(s) and over-long URLs', () => {
    for (const url of ['', 'nope', 'about:blank', 'data:text/html,x', 'file:///x', 'ftp://x/']) {
      expect(documentKey(url)).toBeNull();
    }
    const long = `https://site.test/?q=${'a'.repeat(2 * 1024 * 1024)}`;
    expect(documentKey(long)).toBeNull();
  });
});

describe('parsePageHeadersAsk', () => {
  it('accepts exactly { url } with a keyable URL', () => {
    expect(parsePageHeadersAsk({ url: 'https://site.test/' })).toEqual({
      url: 'https://site.test/'
    });
  });

  it('rejects every other shape', () => {
    for (const input of [
      undefined,
      null,
      'https://site.test/',
      [],
      {},
      { url: 1 },
      { url: 'about:blank' },
      { url: 'https://site.test/', tabId: 3 }
    ]) {
      expect(parsePageHeadersAsk(input)).toBeNull();
    }
    // An inherited field is no field.
    expect(parsePageHeadersAsk(Object.create({ url: 'https://site.test/' }))).toBeNull();
  });
});

describe('parsePageHeadersReply', () => {
  it('wraps null (no capture) as a valid reply', () => {
    expect(parsePageHeadersReply(null)).toEqual({ capture: null });
  });

  it('rebuilds a capture, keeping the truncation mark only as true', () => {
    const headers = [{ name: 'server', value: 'Apache' }];
    expect(parsePageHeadersReply({ headers })).toEqual({ capture: { headers } });
    expect(parsePageHeadersReply({ headers, truncated: true })).toEqual({
      capture: { headers, truncated: true }
    });
  });

  it('rejects malformed answers', () => {
    for (const input of [
      undefined,
      'x',
      [],
      { headers: 'x' },
      { headers: [{ name: '' }] },
      { headers: [], truncated: false },
      { headers: [], extra: 1 }
    ]) {
      expect(parsePageHeadersReply(input)).toBeNull();
    }
  });
});

describe('askPageHeaders', () => {
  it('waits longer than the background holds an ask', () => {
    expect(PAGE_HEADERS_ASK_TIMEOUT_MS).toBeGreaterThan(PAGE_HEADERS_WAIT_MS);
  });

  it('sends the document URL and returns the parsed reply', async () => {
    const sent: unknown[] = [];
    const outcome = await askPageHeaders((ask) => {
      sent.push(ask);
      return Promise.resolve({ headers: [{ name: 'server', value: 'x' }] });
    }, 'https://site.test/p');
    expect(sent).toEqual([{ url: 'https://site.test/p' }]);
    expect(outcome).toEqual({
      kind: 'reply',
      reply: { capture: { headers: [{ name: 'server', value: 'x' }] } }
    });
  });

  it('a null answer is a reply, a malformed one is not', async () => {
    await expect(askPageHeaders(() => Promise.resolve(null), 'https://s.test/')).resolves.toEqual({
      kind: 'reply',
      reply: { capture: null }
    });
    await expect(askPageHeaders(() => Promise.resolve(7), 'https://s.test/')).resolves.toEqual({
      kind: 'invalid-reply'
    });
  });

  it('classifies a missing background and a silent one', async () => {
    const noReceiver = await askPageHeaders(
      () =>
        Promise.reject(new Error('Could not establish connection. Receiving end does not exist.')),
      'https://s.test/'
    );
    expect(noReceiver).toEqual({ kind: 'no-receiver' });
    let fire = (): void => undefined;
    const deadlines: number[] = [];
    const schedule: ScheduleTimer = (run, ms) => {
      deadlines.push(ms);
      fire = run;
      return () => undefined;
    };
    const silent = askPageHeaders(() => new Promise(() => undefined), 'https://s.test/', schedule);
    fire();
    await expect(silent).resolves.toEqual({ kind: 'timeout' });
    expect(deadlines).toEqual([PAGE_HEADERS_ASK_TIMEOUT_MS]);
  });
});
