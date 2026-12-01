/**
 * The main-frame header read's message contract (`getPageHeaders`, top-frame
 * content script → background) and its boundary guards.
 *
 * The ask names the asking document's URL: the background keys captures by
 * tab + document, so a document asking before its own response reached the
 * background waits for that capture instead of reading the tab's previous
 * one. The tab itself always comes from the runtime sender, never the payload.
 */
import { hasOnlyKeys, isRecord, ownValue } from '../../utils/is-record';
import { parseHttpUrl } from '../../utils/urls';
import type { PageHeaderCapture } from '../wp-rocket/types';
import { parsePageHeaders } from './validate';
import { boundedAsk, type AskOutcome, type ScheduleTimer } from './bounded-ask';

/** The ask: the asking document's URL as the document read it at its start. */
export interface PageHeadersAsk {
  readonly url: string;
}

/**
 * How long the background holds an ask whose document's capture has not
 * arrived. The race it absorbs is event-dispatch lag (the response event and
 * the ask travel separate channels; milliseconds), so a second is far above
 * it while capping what a page that never gets a capture (no response event
 * at all) adds to the panel's first answer.
 */
export const PAGE_HEADERS_WAIT_MS = 1_000;

/**
 * The asking side's deadline: the background's wait plus room for a cold
 * service-worker start, so only a background that never answers times out.
 */
export const PAGE_HEADERS_ASK_TIMEOUT_MS = PAGE_HEADERS_WAIT_MS + 4_000;

/** Chromium's URL length ceiling (`url::kMaxURLChars`): no real document URL is longer. */
const MAX_DOCUMENT_URL_CHARS = 2 * 1024 * 1024;

/**
 * The key a capture and an ask meet on: the http(s) URL without its fragment
 * (never sent with a request, so absent from the response's URL) and without
 * credentials (one engine may hide them from request events), as the WHATWG
 * parser serializes it — both sides go through the same parser, so
 * engine-specific spellings of one URL converge.
 *
 * @param url A document or response URL.
 * @returns The key, or null for an unparsable, non-http(s) or over-long URL.
 */
export function documentKey(url: string): string | null {
  if (url.length > MAX_DOCUMENT_URL_CHARS) return null;
  const parsed = parseHttpUrl(url);
  if (parsed === null) return null;
  parsed.hash = '';
  parsed.username = '';
  parsed.password = '';
  return parsed.href;
}

/**
 * Boundary guard of the ask (background side).
 *
 * @param input The message payload, untrusted.
 * @returns The ask, or null for anything but `{ url }` with a keyable URL.
 */
export function parsePageHeadersAsk(input: unknown): PageHeadersAsk | null {
  if (!isRecord(input) || !hasOnlyKeys(input, ['url'])) return null;
  const url = ownValue(input, 'url');
  return typeof url === 'string' && documentKey(url) !== null ? { url } : null;
}

/**
 * Boundary guard of the answer (content side), shaped for `boundedAsk`'s
 * parse seam: a null answer (no capture) is a valid reply, so it is wrapped.
 *
 * @param input The background's answer, untrusted.
 * @returns `{ capture }` (rows rebuilt by the shared row guard, the truncation
 *   mark kept only as `true`), or null for a malformed answer.
 */
export function parsePageHeadersReply(
  input: unknown
): { readonly capture: PageHeaderCapture | null } | null {
  if (input === null) return { capture: null };
  if (!isRecord(input) || !hasOnlyKeys(input, ['headers', 'truncated'])) return null;
  const truncated = ownValue(input, 'truncated');
  if (truncated !== undefined && truncated !== true) return null;
  const headers = parsePageHeaders(ownValue(input, 'headers'));
  if (headers === null) return null;
  return { capture: truncated === true ? { headers, truncated } : { headers } };
}

/**
 * Ask the background for the asking document's capture, bounded by
 * {@link PAGE_HEADERS_ASK_TIMEOUT_MS} (a background that dies mid-wait or
 * never answers is a typed miss, not a hang).
 *
 * @param send Sends the ask (e.g. `(ask) => sendMessage('getPageHeaders', ask)`).
 * @param url The asking document's URL, read at the document's start (before
 *   page scripts can rewrite it through the History API).
 * @param schedule Timer seam for tests.
 * @returns The typed outcome; a `reply` carries `{ capture }` (null = none).
 */
export function askPageHeaders(
  send: (ask: PageHeadersAsk) => Promise<unknown>,
  url: string,
  schedule?: ScheduleTimer
): Promise<AskOutcome<{ readonly capture: PageHeaderCapture | null }>> {
  return boundedAsk({
    send: () => send({ url }),
    parse: parsePageHeadersReply,
    timeoutMs: PAGE_HEADERS_ASK_TIMEOUT_MS,
    ...(schedule === undefined ? {} : { schedule })
  });
}
