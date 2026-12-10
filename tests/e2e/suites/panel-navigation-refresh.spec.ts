/**
 * The open DevTools panel follows the inspected tab, in a REAL DevTools
 * window (`helpers/real-devtools.ts` — the standalone panel tab has no
 * `devtools.network`, so it cannot show the browser-side signal): every
 * navigation — link (cross-site), address bar, reload, back, forward, a
 * back/forward-cache restore — lands the new page's answers with no manual
 * refresh. A page still parsing when DevTools reports the navigation proves
 * the browser-side signal alone drives the refresh (no capture push can
 * exist yet) and is waited for without an error on the way — also when the
 * body lags the headers (no receiver yet: re-asked); a fragment-only move
 * asks nothing again, a `pushState` does.
 */
import { test, type RealDevtoolsPanel } from '../helpers/real-devtools';
import { expect, ORIGIN_A } from '../helpers/extension';
import { SITE_URL } from '../helpers/site';

/** Poll settings for the panel's asynchronous answers. */
const POLL = { timeout: 15_000, intervals: [50, 100, 250] };

/** The status line's text while a refresh flight is in the air. */
const REFRESHING = 'Refreshing page data';

/**
 * The top bar's text (the page's headline answers).
 *
 * @param devtools The real panel.
 * @returns The bar's text ('' before it renders).
 */
function barText(devtools: RealDevtoolsPanel): Promise<string> {
  return devtools.evaluatePanel<string>(
    `document.querySelector('[data-fdt="panel-top-bar"]')?.textContent ?? ''`
  );
}

/**
 * Start recording the panel's status line: its text at each observer
 * callback (changes within one task coalesce — none of those is ever painted).
 * An error status also records the error view's text, so a failure names its
 * cause. Re-arming replaces the previous recorder (no stacked observers).
 *
 * @param devtools The real panel.
 * @returns Settles once armed.
 */
function recordStatuses(devtools: RealDevtoolsPanel): Promise<undefined> {
  return devtools.evaluatePanel<undefined>(`(() => {
    const line = document.querySelector('[data-fdt="panel-status"]');
    if (line === null) throw new Error('no panel status line');
    window.__statusObserver?.disconnect();
    window.__statuses = [line.textContent];
    window.__statusObserver = new MutationObserver(() => {
      window.__statuses.push(line.textContent);
      if (line.textContent === 'Page data could not load') {
        const card = document.querySelector('[data-fdt="page-state-card"]');
        window.__statuses.push('cause: ' + (card?.textContent ?? 'no error view'));
      }
    });
    window.__statusObserver.observe(line, { childList: true, characterData: true, subtree: true });
  })()`);
}

/**
 * The statuses recorded since {@link recordStatuses}.
 *
 * @param devtools The real panel.
 * @returns The recorded texts, oldest first.
 */
function statuses(devtools: RealDevtoolsPanel): Promise<string[]> {
  return devtools.evaluatePanel<string[]>('window.__statuses');
}

/**
 * Record whether each page show of the inspected tab came from the
 * back/forward cache (read back with {@link lastShowPersisted}).
 *
 * @param devtools The real panel (its inspected tab is armed).
 */
async function armPersistedProbe(devtools: RealDevtoolsPanel): Promise<void> {
  await devtools.page.addInitScript(() => {
    addEventListener('pageshow', (event) => {
      (window as { __persisted?: boolean }).__persisted = event.persisted;
    });
  });
}

/**
 * Whether the inspected tab's latest page show was a cache restore.
 *
 * @param devtools The real panel.
 * @returns The last `pageshow.persisted`.
 */
function lastShowPersisted(devtools: RealDevtoolsPanel): Promise<boolean | undefined> {
  return devtools.page.evaluate(() => (window as { __persisted?: boolean }).__persisted);
}

test.describe('the DevTools panel follows the inspected tab (real DevTools)', () => {
  test('link, back, forward, address bar and reload each land the new page', async ({
    openDevtools
  }) => {
    const devtools = await openDevtools(`${ORIGIN_A}/pipeline/plain.html`);
    const { page } = devtools;
    await expect.poll(() => barText(devtools), POLL).toContain('Not detected');

    // A link click into another site (cross-site: a new renderer process).
    await page.evaluate((href: string) => {
      const link = document.createElement('a');
      link.href = href;
      link.id = 'e2e-next';
      link.textContent = 'next';
      document.body.append(link);
    }, `${SITE_URL}/`);
    await page.click('#e2e-next');
    await expect.poll(() => barText(devtools), POLL).toMatch(/WP Rocket \d/);

    await page.goBack({ waitUntil: 'commit' });
    await expect.poll(() => barText(devtools), POLL).toContain('Not detected');

    await page.goForward({ waitUntil: 'commit' });
    await expect.poll(() => barText(devtools), POLL).toMatch(/WP Rocket \d/);

    await page.goto(`${ORIGIN_A}/pipeline/markers.html`);
    await expect.poll(() => barText(devtools), POLL).toContain('WP Rocket 3.20.1');

    // A reload keeps the same answers: the refresh status is the evidence.
    await recordStatuses(devtools);
    await page.reload();
    await expect.poll(() => statuses(devtools), POLL).toContain(REFRESHING);
    await expect.poll(() => barText(devtools), POLL).toContain('WP Rocket 3.20.1');
  });

  test('a back/forward-cache restore lands the restored page', async ({ openDevtools }) => {
    const devtools = await openDevtools(`${ORIGIN_A}/pipeline/plain.html`);
    const { page } = devtools;
    await armPersistedProbe(devtools);
    await page.goto(`${ORIGIN_A}/__e2e/bfcache-page?id=a`);
    await expect.poll(() => barText(devtools), POLL).toContain('Not detected');
    await page.goto(`${ORIGIN_A}/__e2e/bfcache-page?id=b&wpr=1`);
    await expect.poll(() => barText(devtools), POLL).toContain('WP Rocket 3.20.1');

    // A cache restore fires no `load`: wait for the commit, then the show.
    await page.goBack({ waitUntil: 'commit' });
    await expect
      .poll(() => lastShowPersisted(devtools), {
        ...POLL,
        message: 'the back must restore from the cache'
      })
      .toBe(true);
    await expect.poll(() => barText(devtools), POLL).toContain('Not detected');

    await page.goForward({ waitUntil: 'commit' });
    await expect
      .poll(() => lastShowPersisted(devtools), {
        ...POLL,
        message: 'the forward must restore from the cache'
      })
      .toBe(true);
    await expect.poll(() => barText(devtools), POLL).toContain('WP Rocket 3.20.1');
  });

  test('the navigation signal alone starts the refresh; a page still parsing is waited for', async ({
    openDevtools
  }) => {
    const devtools = await openDevtools(`${ORIGIN_A}/pipeline/plain.html`);
    await expect.poll(() => barText(devtools), POLL).toContain('Not detected');
    await recordStatuses(devtools);
    await devtools.page.goto(`${ORIGIN_A}/__e2e/slow-parse?ms=4000`, { waitUntil: 'commit' });
    // The refresh starts while the page is still parsing: no capture (and
    // so no capture push) exists yet — only DevTools' navigation event.
    await expect.poll(() => statuses(devtools), POLL).toContain(REFRESHING);
    expect(await devtools.page.evaluate(() => document.readyState)).toBe('loading');

    await expect.poll(() => barText(devtools), POLL).toContain('WP Rocket 3.20.1');
    expect(await statuses(devtools)).not.toContain('Page data could not load');
  });

  test('a response whose body lags its headers is waited for — never an error', async ({
    openDevtools
  }) => {
    const devtools = await openDevtools(`${ORIGIN_A}/pipeline/plain.html`);
    await expect.poll(() => barText(devtools), POLL).toContain('Not detected');
    await recordStatuses(devtools);
    // The navigation commits on the headers; no document (so no content
    // script) exists for 2 s: the panel's ask meets no receiver and re-asks.
    await devtools.page.goto(`${ORIGIN_A}/__e2e/slow-parse?ms=2000&body=late`, {
      waitUntil: 'commit'
    });
    await expect.poll(() => barText(devtools), POLL).toContain('WP Rocket 3.20.1');
    const seen = await statuses(devtools);
    expect(seen).toContain(REFRESHING);
    expect(seen).not.toContain('Page data could not load');
  });

  test('a fragment-only move asks nothing again; a pushState does', async ({ openDevtools }) => {
    const devtools = await openDevtools(`${ORIGIN_A}/pipeline/markers.html`);
    const { page } = devtools;
    await expect.poll(() => barText(devtools), POLL).toContain('WP Rocket 3.20.1');
    // The first navigation the signal reports is never skipped (nothing to
    // compare against): it proves the event fires for fragment moves.
    await recordStatuses(devtools);
    await page.evaluate(() => {
      location.hash = 'warm-up';
    });
    await expect.poll(() => statuses(devtools), POLL).toContain(REFRESHING);
    await expect.poll(async () => (await statuses(devtools)).at(-1), POLL).toMatch(/loaded$/);

    await recordStatuses(devtools);
    await page.evaluate(() => {
      location.hash = 'section';
    });
    // Positive control after the negative window: a same-document
    // `pushState` path change is reported and refreshes.
    await page.waitForTimeout(500);
    expect(await statuses(devtools)).toEqual([expect.stringMatching(/loaded$/)]);
    await page.evaluate(() => {
      history.pushState(null, '', '/pipeline/markers-moved');
    });
    await expect.poll(() => statuses(devtools), POLL).toContain(REFRESHING);
  });
});
