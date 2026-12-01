/**
 * Header capture over real main-frame responses (the
 * permanent pin).
 *
 * An audit caught the capture glue dead ONCE (a built worker that never
 * called the capture store — invisible to every unit gate). This suite is
 * the deliberate re-run of that BLOCKER check against real site navigations:
 * if the glue ever unwires again, the content script's served `pageHeaders`
 * turns null here and the suite fails.
 *
 * Assert surfaces (named per assert): the content script's served payload
 * (the `getFdtData` pull, whose `pageHeaders` is the same rows the panel
 * would render) and the background handler's answer to a tabless sender.
 *
 * Real-URL facts (verified against the live stack, recorded here so the
 * asserts are readable):
 * - cache-served pages (`/fdt/`) replay NO `Link` header; WordPress-served
 *   pages (every URL with an uncached query, incl. `?nowprocket=1` and
 *   first-hit flagged URLs) carry three `Link` rows.
 * - the fixture server answers `cache-control: no-store` on everything.
 * - right after a purge (the site's `up.sh`) the first `/fdt/` hit is the
 *   WordPress render (three `Link` rows) and the browser keeps that response
 *   in its HTTP cache: a later visit revalidates it (`304`) and renders it
 *   with its stored `Link` rows. So the suite stores WP Rocket's copy before
 *   any browser visit, and the no-`Link` assert first proves its page is
 *   that copy (the `cached@` footer stamp).
 */

import type { Page } from '@playwright/test';

import { PAGE_HEADERS_WAIT_MS } from '../../../lib/messaging/page-headers';
import { expect, openFixturePage, test, type ExtensionDriver } from '../helpers/extension';
import { openSitePage, SITE_URL } from '../helpers/site';
import {
  applyButton,
  DELAY,
  openBuilder,
  reloadThroughSession,
  typeRow
} from '../helpers/exclusion-overlay';

/**
 * An answer this soon after DOMContentLoaded skipped the in-flight wait: the
 * content script asks at DOMContentLoaded and a held ask answers no earlier
 * than the wait later, so the old path can never measure under it, whatever
 * the machine's load (measured 11–17 ms on these pages when idle).
 */
const PROMPT_ANSWER_MS = PAGE_HEADERS_WAIT_MS;

/** A tab's served rows and how long after its DOMContentLoaded they were answered. */
interface TimedRows {
  rows: { name: string; value?: string }[] | null;
  afterDclMs: number;
}

/**
 * Pull the tab's served rows as soon as the page reaches DOMContentLoaded
 * (when the content script asks for them; the pull joins that same ask),
 * timed on the page's own clock from DOMContentLoaded to after the reply —
 * the round trips only lengthen it, so a short span is proof.
 *
 * @param extension The driver.
 * @param page The tab's page.
 * @param tabId The tab.
 */
async function timedRows(
  extension: ExtensionDriver,
  page: Page,
  tabId: number
): Promise<TimedRows> {
  await page.waitForLoadState('domcontentloaded');
  const fdt = await extension.sendToTab<{
    pageHeaders: { name: string; value?: string }[] | null;
  } | null>(tabId, 'getFdtData');
  const afterDclMs = await page.evaluate(() => {
    const [entry] = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
    return performance.now() - (entry?.domContentLoadedEventStart ?? 0);
  });
  return { rows: fdt?.pageHeaders ?? null, afterDclMs };
}

/** A row's value by (case-insensitive) name. */
const rowValue = (rows: TimedRows['rows'], name: string): string | undefined =>
  rows?.find((row) => row.name.toLowerCase() === name)?.value;

/** The headers whose presence/absence distinguishes the two serve paths. */
const SITE_URL_NO_LINK = `${SITE_URL}/fdt/`;

/** WP Rocket's footer stamp on a page served from its stored copy. */
const STORED_COPY_STAMP = /Debug: cached@\d+/;

/**
 * Make WP Rocket store its copy of a page before any browser visit: request
 * it (outside the browser, so no HTTP-cache entry) until it answers the
 * stored copy — the first request after a purge renders and stores it.
 *
 * @param url The site URL.
 * @throws {Error} When three requests never answer the stored copy.
 */
async function storeCachedCopy(url: string): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const response = await fetch(url, { headers: { 'User-Agent': 'fdt-header-capture-warmup' } });
    const body = await response.text();
    if (response.status === 200 && STORED_COPY_STAMP.test(body)) return;
  }
  throw new Error(`${url} never answered WP Rocket's stored copy (no cached@ stamp) in 3 requests`);
}

test.describe('site header capture', () => {
  test.beforeAll(async () => {
    await storeCachedCopy(SITE_URL_NO_LINK);
  });

  test('real main-frame responses are captured and served as validated row pairs', async ({
    extension
  }) => {
    // The permanent pin: a real navigation → real captured rows → served.
    const sitePage = await openSitePage(extension, SITE_URL_NO_LINK);
    const siteFdt = await extension.sendToTab<{
      pageHeaders: { name: string; value?: string; redacted?: true; cookieName?: string }[] | null;
    } | null>(sitePage.tabId, 'getFdtData');
    const siteRows = siteFdt?.pageHeaders;
    expect(siteRows, 'the site page served captured header rows (the dead-glue pin)').toBeTruthy();
    expect(Array.isArray(siteRows), 'the served shape is the row-pair array').toBe(true);
    expect(siteRows?.length ?? 0).toBeGreaterThan(0);
    for (const row of siteRows ?? []) {
      // A withheld row (capture-time redaction) carries `redacted` and,
      // for a Set-Cookie, `cookieName` — never a value beside the flag.
      expect(
        Object.keys(row).every((key) => ['name', 'value', 'redacted', 'cookieName'].includes(key)),
        `row keys stay within the contract: ${JSON.stringify(row)}`
      ).toBe(true);
      expect(
        row.redacted === undefined || row.value === undefined,
        'no value beside the flag'
      ).toBe(true);
      expect(typeof row.name, 'row name is a string').toBe('string');
      expect(row.value === undefined || typeof row.value === 'string').toBe(true);
    }
    expect(
      siteRows?.find((row) => row.name.toLowerCase() === 'server')?.value?.startsWith('Apache'),
      'a real Apache response row is served'
    ).toBe(true);

    // The same capture over the fixture server's plain origin.
    const fixturePage = await openFixturePage(extension, '/pipeline/plain.html');
    const fixtureFdt = await extension.sendToTab<{
      pageHeaders: { name: string; value?: string }[] | null;
    } | null>(fixturePage.tabId, 'getFdtData');
    expect(
      fixtureFdt?.pageHeaders?.some(
        (row) => row.name.toLowerCase() === 'cache-control' && row.value === 'no-store'
      ),
      'the fixture server no-store row is served'
    ).toBe(true);
    await sitePage.page.close();
    await fixturePage.page.close();
  });

  test('rows are tab-scoped and a navigation supersedes the tab set', async ({ extension }) => {
    const sitePage = await openSitePage(extension, SITE_URL_NO_LINK);
    const fixturePage = await openFixturePage(extension, '/pipeline/plain.html');

    const hasLinkRow = (rows: { name: string }[] | null): boolean =>
      rows?.some((row) => row.name.toLowerCase() === 'link') === true;
    const pullSiteRows = async (): Promise<{ name: string }[] | null> =>
      await extension
        .sendToTab<{ pageHeaders: { name: string }[] | null } | null>(sitePage.tabId, 'getFdtData')
        .then((fdt) => fdt?.pageHeaders ?? null);

    expect(
      STORED_COPY_STAMP.test(
        // The stamp is a comment after `</html>`: a document child, not in `content()`.
        await sitePage.page.evaluate(() => new XMLSerializer().serializeToString(document))
      ),
      'the page under test is WP Rocket’s stored copy'
    ).toBe(true);
    expect(hasLinkRow(await pullSiteRows()), 'the cache-served page carries no Link rows').toBe(
      false
    );

    // The other tab keeps its OWN rows while this tab navigates (tab-scoped);
    // its no-Link fact is re-read after the navigation below.

    // Supersede: a WordPress-served (uncached) navigation brings Link rows.
    const flaggedUrl = `${SITE_URL}/?fdt-error=reference&fdt-delay=${String(Date.now())}`;
    await sitePage.page.goto(flaggedUrl, { waitUntil: 'load' });
    await expect
      .poll(async () => hasLinkRow(await pullSiteRows()), {
        timeout: 8_000,
        intervals: [100, 250, 500]
      })
      .toBe(true);
    expect(
      hasLinkRow(
        await extension
          .sendToTab<{ pageHeaders: { name: string }[] | null } | null>(
            fixturePage.tabId,
            'getFdtData'
          )
          .then((fdt) => fdt?.pageHeaders ?? null)
      ),
      'the untouched tab still carries its own set (no Link rows)'
    ).toBe(false);

    // Back to the cached page: the flagged set must not survive the return.
    await sitePage.page.goto(SITE_URL_NO_LINK, { waitUntil: 'load' });
    await expect.poll(async () => hasLinkRow(await pullSiteRows()), { timeout: 8_000 }).toBe(false);
    await sitePage.page.close();
    await fixturePage.page.close();
  });

  test('a tabless sender is ignored: null served, no tab targeted', async ({ extension }) => {
    // The options page opened as a tab is a real extension context WITHOUT a
    // page tab: its runtime send reaches the background with no
    // `sender.tab`, so the handler must answer null (the SW side never
    // serves another tab's rows to it).
    const worker = await extension.serviceWorker();
    const extensionPage = await extension.browserContext.newPage();
    await extensionPage.goto(`chrome-extension://${new URL(worker.url()).host}/options.html`);
    const reply = await extensionPage.evaluate(
      async () =>
        await new Promise<unknown>((resolve) => {
          chrome.runtime.sendMessage(
            { id: 1, type: 'getPageHeaders', data: undefined, timestamp: Date.now() },
            (answer) => {
              resolve(answer);
            }
          );
        })
    );
    expect(reply, 'the tabless sender got the handler null answer').toEqual({ res: null });
    await extensionPage.close();
  });

  test('secret-bearing headers are redacted at capture, before anything is served', async ({
    extension
  }) => {
    const page = await openFixturePage(extension, '/__e2e/secret-headers');
    const fdt = await extension.sendToTab<{
      pageHeaders: { name: string; value?: string; redacted?: true; cookieName?: string }[] | null;
    } | null>(page.tabId, 'getFdtData');
    const rows = fdt?.pageHeaders ?? [];
    expect(rows.length, 'the secret page served captured rows').toBeGreaterThan(0);
    // Not one planted secret reaches the content script's payload.
    expect(JSON.stringify(fdt), 'no secret in the served payload').not.toContain('E2E_SECRET');
    const row = (name: string): (typeof rows)[number] | undefined =>
      rows.find((candidate) => candidate.name.toLowerCase() === name);
    expect(row('location')?.value, 'the Location token is reduced').toBe(
      '/next?token=[redacted]&ok=1'
    );
    expect(row('x-wp-nonce'), 'the nonce header is withheld whole').toEqual({
      name: row('x-wp-nonce')?.name,
      redacted: true
    });
    expect(row('surrogate-key')?.value, 'caching evidence stays intact').toBe('post-1 term-2');
    // Chromium hides Set-Cookie from webRequest by design unless a listener
    // asks for `extraHeaders`, and the capture asks only `responseHeaders`:
    // no row may arrive. A tripwire — if one ever does (the listener grew
    // `extraHeaders`, or Chromium changed), the capture-time withholding
    // pinned by the unit suites must be re-verified here.
    expect(
      rows.filter((candidate) => candidate.name.toLowerCase() === 'set-cookie'),
      'Chromium delivers no Set-Cookie row without extraHeaders'
    ).toEqual([]);
    await page.page.close();
  });

  test('a main frame over the row cap serves its first rows, marked truncated', async ({
    extension
  }) => {
    // 300 filler rows exceed the 256-row capture cap: the capture is bounded
    // at the producer (first 256 rows kept) and labeled, never dropped whole.
    const floodPage = await openFixturePage(extension, '/__e2e/header-flood');
    const floodFdt = await extension.sendToTab<{
      pageHeaders: { name: string }[] | null;
      pageHeadersTruncated?: true;
    } | null>(floodPage.tabId, 'getFdtData');
    expect(floodFdt, 'the flood page processed normally').toBeTruthy();
    expect(floodFdt?.pageHeaders, 'the capture kept exactly the row cap').toHaveLength(256);
    expect(floodFdt?.pageHeadersTruncated, 'the bounded capture is labeled').toBe(true);
    await floodPage.page.close();
  });

  test('a link served from the speculation-rules prefetch answers its own rows at once', async ({
    extension
  }) => {
    // WordPress core's conservative prefetch fires on pointerdown: holding the
    // press lets the prefetch finish, so the release navigates from it.
    // Chromium reports both the prefetch and the prefetch-served navigation
    // as the tab's main-frame request + response, so the capture lands.
    const site = await openSitePage(extension, `${SITE_URL}/`);
    const link = site.page.locator(`a[href="${SITE_URL}/sample-page/"]`).first();
    await link.hover();
    await site.page.mouse.down();
    await site.page.waitForTimeout(1_500);
    await site.page.mouse.up();
    await site.page.waitForURL(`${SITE_URL}/sample-page/`, { waitUntil: 'domcontentloaded' });
    expect(
      await site.page.evaluate(
        () =>
          // Newer than the DOM typings in use.
          (performance.getEntriesByType('navigation')[0] as unknown as { deliveryType?: string })
            .deliveryType
      ),
      'the navigation was served from the prefetch'
    ).toBe('navigational-prefetch');
    const served = await timedRows(extension, site.page, site.tabId);
    expect(rowValue(served.rows, 'server')?.startsWith('Apache'), 'its own rows').toBe(true);
    expect(served.afterDclMs, 'answered without the in-flight wait').toBeLessThan(PROMPT_ANSWER_MS);
    await site.page.close();
  });

  test("a navigation the site's service worker answers gets no rows at once, never the previous page's", async ({
    extension
  }) => {
    // Neither navigation gives the tab a main-frame response event: one is
    // built by the worker, the other fetched by it (a worker request).
    const host = await openFixturePage(extension, '/header-capture-sw/index.html');
    await host.page.evaluate(async () => {
      await navigator.serviceWorker.ready;
      if (navigator.serviceWorker.controller === null) {
        await new Promise((resolve) => {
          navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
        });
      }
    });
    const hostRows = await timedRows(extension, host.page, host.tabId);
    expect(rowValue(hostRows.rows, 'cache-control'), 'the host page has its own rows').toBe(
      'no-store'
    );
    for (const leaf of ['synthetic.html', 'passthrough.html']) {
      await host.page.goto(new URL(leaf, host.page.url()).href, { waitUntil: 'domcontentloaded' });
      const served = await timedRows(extension, host.page, host.tabId);
      expect(served.rows, `${leaf}: no rows (none were captured for it)`).toBeNull();
      expect(served.afterDclMs, `${leaf}: answered at once`).toBeLessThan(PROMPT_ANSWER_MS);
    }
    await host.page.close();
  });

  test('a page Apply reloads through an Exclusion Builder session keeps its own rows', async ({
    extension
  }) => {
    // Chromium's session fulfils the rewritten document over CDP `Fetch`:
    // the tab still gets that response's request + response events.
    const { page, tabId } = await openBuilder(extension, '/exclusion/delayed.html');
    await typeRow(page, DELAY, 'jquery-ui');
    await page.keyboard.press('Tab');
    expect(await reloadThroughSession(page, () => applyButton(page).click())).toBe('Applied');
    const served = await timedRows(extension, page, tabId);
    expect(rowValue(served.rows, 'cache-control'), 'the rewritten page has its rows').toBe(
      'no-store'
    );
    expect(served.afterDclMs, 'answered without the in-flight wait').toBeLessThan(PROMPT_ANSWER_MS);
    await page.getByRole('button', { name: 'Stop' }).click();
    await page.close();
  });
});
