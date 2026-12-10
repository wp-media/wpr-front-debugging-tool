/**
 * The data hub's logic half: the processing pass runs the real detection
 * engine over a committed corpus fixture (pinned shapes, presence propagation
 * included, one parse per pass) and the word-merge keeps first-occurrence
 * order under the protocol cap. The messaging/listener wiring is entrypoint
 * glue and stays out of scope here.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { type FIXTURES, FIXTURE_DIR } from '../../lib/detection/fixtures/corpus';
import { boundPageHeaders, PAYLOAD_LIMITS } from '../../lib/messaging/payload-bounds';
import { redactPageHeaders } from '../../lib/redaction/headers';
import { redactPageDataForExport } from '../../lib/redaction/page-data';
import { PLANTED, PLANTED_RAW_HEADERS } from '../../lib/redaction/planted-secrets.fixtures';
import { parseFdtData } from '../../lib/messaging/validate';
import {
  composeFdtData,
  createCaptureWaitPoint,
  mergeErrorWords,
  onBackForwardRestore,
  onParserDone,
  settlesWithin,
  processSerializedPage,
  servedDetections,
  type CaptureWaitPointDeps,
  type LivePageFacts
} from './data-hub';

const fixture = (name: (typeof FIXTURES)[number]): string =>
  readFileSync(join(FIXTURE_DIR, name), 'utf8');

describe('processSerializedPage', () => {
  it('classifies a WP Rocket page end to end and applies presence propagation', async () => {
    const result = await processSerializedPage(fixture('me-home-cached.html'));
    expect(result.detections.wpr).toMatchObject({
      present: true,
      cacheMarkerFound: true,
      cached: true
    });
    expect(result.detections.wpr.version).toMatch(/^\d+\.\d+/);
    // Rows are in the published record shape.
    expect(result.detections.delay_js.scripts.length).toBeGreaterThan(0);
    expect(result.detections.rocket_cdn).toEqual({ present: false, source: 'meta' });
    expect(result.preloadedResources).toMatchObject({
      present: true,
      resources: [
        { href: 'https://wp-rocket.me/wp-content/uploads/2022/02/Img.svg', type: 'image' }
      ]
    });
    // The whole report — its hint inventory included — is the reviewed snapshot's.
    expect(result.preloadedResources).toEqual(
      (
        JSON.parse(
          readFileSync(join(FIXTURE_DIR, 'me-home-cached.html.expected.json'), 'utf8')
        ) as { preloadedResources: unknown }
      ).preloadedResources
    );
  });

  it('reads inline script text as the page wrote it from the hub’s XML snapshot', async () => {
    // The XML snapshot escapes raw-text element text; served markup is read as is.
    const html =
      '<!doctype html><html><head><script>if (a &gt; b &amp;&amp; c &lt; d) go("&amp;lt;");</script></head><body></body></html>';
    const snapshot = await processSerializedPage(html, undefined, 'xml-snapshot');
    expect(snapshot.detections.delay_js.scripts[0]?.content).toBe(
      'if (a > b && c < d) go("&lt;");'
    );
    const markup = await processSerializedPage(html);
    expect(markup.detections.delay_js.scripts[0]?.content).toBe(
      'if (a &gt; b &amp;&amp; c &lt; d) go("&amp;lt;");'
    );
  });

  it("keeps each script's served tag at the record's document position", async () => {
    const html =
      '<!doctype html><html><head><script type="rocketlazyloadscript" data-rocket-src="/a.js" defer></script>' +
      '<script type="application/ld+json">{"a":1}</script></head><body><script src="/b.js" data-minify="1"></script></body></html>';
    const result = await processSerializedPage(html);
    const scripts = result.detections.delay_js.scripts;
    expect(result.servedScriptTags).toHaveLength(scripts.length);
    expect(scripts.map((script) => script.src ?? null)).toEqual(['/a.js', null, '/b.js']);
    expect(result.servedScriptTags).toEqual([
      {
        tag: '<script type="rocketlazyloadscript" data-rocket-src="/a.js" defer>',
        type: 'rocketlazyloadscript'
      },
      { tag: '<script type="application/ld+json">', type: 'application/ld+json' },
      { tag: '<script src="/b.js" data-minify="1">', type: null }
    ]);
  });

  it('keeps one bounded served tag per script of a real corpus page', async () => {
    const result = await processSerializedPage(fixture('me-home-cached.html'));
    const scripts = result.detections.delay_js.scripts;
    expect(result.servedScriptTags).toHaveLength(scripts.length);
    for (const [index, kept] of result.servedScriptTags.entries()) {
      expect(kept?.tag.startsWith('<script')).toBe(true);
      // A delayed record's tag carries its Delay JS type; a src record names its URL.
      const record = scripts[index];
      if (record?.delayed === true) expect(kept?.type).toMatch(/lazyloadscript/u);
      if (record?.src !== undefined && record.src.length < 200 && !record.delayed)
        expect(kept?.tag).toContain(`src="${record.src.replaceAll('&', '&amp;')}"`);
    }
  });

  it('shares one parsed tree across every consumer (no re-parse per pass)', async () => {
    // The timing budget rides on this: parsePage runs once, and the engine,
    // the preloaded-resources check and the version read all read the same
    // tree.
    const html = fixture('me-support-cdn.html');
    const original = globalThis.DOMParser;
    let parsedCount = 0;
    class CountingParser extends original {
      constructor(...args: ConstructorParameters<typeof DOMParser>) {
        super(...args);
        parsedCount += 1;
      }
    }
    globalThis.DOMParser = CountingParser;
    try {
      await processSerializedPage(html);
    } finally {
      globalThis.DOMParser = original;
    }
    expect(parsedCount).toBe(1);
  });
});

describe('mergeErrorWords', () => {
  it('appends unseen words in first-occurrence order', () => {
    expect(mergeErrorWords(['a', 'b'], ['c', 'b', 'd'])).toEqual(['a', 'b', 'c', 'd']);
  });

  it('never grows past the protocol cap (50 words total)', () => {
    const first = Array.from({ length: 40 }, (_, i) => `w${String(i)}`);
    const second = Array.from({ length: 40 }, (_, i) => `n${String(i)}`);
    const merged = mergeErrorWords(first, second);
    expect(merged).toHaveLength(50);
    expect(merged.at(-1)).toBe('n9');
  });

  it('does not mutate the caller\u2019s list', () => {
    const existing = ['a'];
    mergeErrorWords(existing, ['b']);
    expect(existing).toEqual(['a']);
  });
});

describe('createCaptureWaitPoint', () => {
  /** Recording seams: the teardown trigger fires on demand. */
  function recordingDeps(options: { past: boolean }): {
    deps: Pick<CaptureWaitPointDeps, 'pastParserReady' | 'registerInvalidated'>;
    fireInvalidated(): void;
  } {
    const invalidated: Array<() => void> = [];
    return {
      deps: {
        pastParserReady: () => options.past,
        registerInvalidated: (callback) => {
          invalidated.push(callback);
        }
      },
      fireInvalidated: () => {
        for (const callback of invalidated.splice(0, invalidated.length)) callback();
      }
    };
  }

  it('a past parser-ready moment settles the waiter immediately', async () => {
    const point = createCaptureWaitPoint(recordingDeps({ past: true }).deps);
    await expect(point.settled).resolves.toBeUndefined();
  });

  it('a pending wait releases on the caller’s resolve() call, idempotently', async () => {
    const seams = recordingDeps({ past: false });
    const point = createCaptureWaitPoint(seams.deps);
    const settled = point.settled;
    expect(await Promise.race([settled.then(() => 'released'), Promise.resolve('pending')])).toBe(
      'pending'
    );
    point.resolve();
    point.resolve();
    await expect(settled).resolves.toBeUndefined();
  });

  it('the no-hang pin: invalidation before the caller’s capture releases the waiter', async () => {
    const seams = recordingDeps({ past: false });
    const point = createCaptureWaitPoint(seams.deps);
    seams.fireInvalidated();
    await expect(point.settled).resolves.toBeUndefined();
  });

  it('the wait stays pending while neither the caller’s resolve nor invalidation ran', async () => {
    const seams = recordingDeps({ past: false });
    const point = createCaptureWaitPoint(seams.deps);
    expect(
      await Promise.race([point.settled.then(() => 'released'), Promise.resolve('pending')])
    ).toBe('pending');
    point.resolve();
    await expect(point.settled).resolves.toBeUndefined();
  });
});

/** A page carrying `count` attributed LCP-image preloads (the critical-images list). */
function pageWithPreloadedImages(count: number, cacheStamp = '1727000000'): string {
  const links = Array.from(
    { length: count },
    (_, i) =>
      `<link rel="preload" as="image" data-rocket-preload href="https://example.test/lcp-${String(i)}.jpg">`
  ).join('');
  return `<!doctype html><html><head>${links}</head><body></body></html><!-- This website is like a Rocket, isn't it? Debug: cached@${cacheStamp} -->`;
}

const LIVE: LivePageFacts = {
  allScriptsLoaded: false,
  headerCapture: null,
  undefinedReferences: [],
  cookies: null,
  bypassAttested: false,
  rucssTestRuns: 0
};

describe('composeFdtData — oversize pages still yield a payload the panel accepts', () => {
  const cap = PAYLOAD_LIMITS.preloadedImages.count;

  for (const count of [cap - 1, cap, cap + 1, 1226]) {
    it(`${String(count)} preloaded images`, async () => {
      const data = await processSerializedPage(pageWithPreloadedImages(count));
      // The pass result stays whole for same-context readers.
      expect(data.detections.rocket_above_the_fold_optimization.preloadedImages).toHaveLength(
        count
      );
      const parsed = parseFdtData(composeFdtData(data, LIVE));
      expect(parsed).not.toBeNull();
      const row = parsed?.wprDetections.rocket_above_the_fold_optimization;
      expect(row?.preloadedImages).toHaveLength(Math.min(count, cap));
      expect(row?.truncated === true).toBe(count > cap);
      // The resources report carries the same links, under its own (higher) cap.
      expect(parsed?.preloadedResources.resources).toHaveLength(count);
    });
  }

  it('normalizes a cache stamp too long for a number to null (finite-only contract)', async () => {
    const data = await processSerializedPage(pageWithPreloadedImages(1, '9'.repeat(400)));
    expect(data.detections.wpr).toMatchObject({
      present: true,
      cacheMarkerFound: true,
      cached: true,
      timeStamp: null
    });
    expect(parseFdtData(composeFdtData(data, LIVE))).not.toBeNull();
  });

  it('carries the bypass attestation only when the capture saw it', async () => {
    const data = await processSerializedPage(pageWithPreloadedImages(1));
    expect(composeFdtData(data, { ...LIVE, bypassAttested: true })).toMatchObject({
      bypassAttested: true
    });
    expect('bypassAttested' in composeFdtData(data, LIVE)).toBe(false);
  });

  it('carries the WP Rocket generator meta mark, degraded meta included', async () => {
    const withMeta = (content: string): string =>
      pageWithPreloadedImages(1).replace(
        '<head>',
        `<head><meta name="generator" content="WP Rocket 3.24" data-wpr-features="${content}">`
      );
    const readable = await processSerializedPage(withMeta('wpr_defer_js'));
    expect(readable.wprGeneratorMeta).toBe(true);
    expect(parseFdtData(composeFdtData(readable, LIVE))?.wprGeneratorMeta).toBe(true);
    // Over the token cap: the meta decides nothing, yet it is still there.
    const degraded = await processSerializedPage(withMeta('x'.repeat(5000)));
    expect(degraded.wprGeneratorMeta).toBe(true);
    const bare = await processSerializedPage(pageWithPreloadedImages(1));
    expect(bare.wprGeneratorMeta).toBe(false);
    expect('wprGeneratorMeta' in composeFdtData(bare, LIVE)).toBe(false);
  });

  it('carries a declared WordPress version only when it fits the version cap', async () => {
    const page = (version: string): string =>
      pageWithPreloadedImages(1).replace(
        '<head>',
        `<head><meta name="generator" content="WordPress ${version}">`
      );
    const declared = await processSerializedPage(page('6.8.1'));
    expect(parseFdtData(composeFdtData(declared, LIVE))?.wordpressVersion).toBe('6.8.1');
    // 65+ characters: dropped at collection, so the strip's same-context
    // read and the panel payload agree (both have no version).
    const oversized = await processSerializedPage(page('6'.repeat(65)));
    expect(oversized.wordpressVersion).toBeNull();
    const atCap = await processSerializedPage(page('6'.repeat(64)));
    expect(atCap.wordpressVersion).toHaveLength(64);
    const payload = composeFdtData(oversized, LIVE);
    expect('wordpressVersion' in payload).toBe(false);
    expect(parseFdtData(payload)).not.toBeNull();
    const undeclared = await processSerializedPage(pageWithPreloadedImages(1));
    expect('wordpressVersion' in composeFdtData(undeclared, LIVE)).toBe(false);
  });

  it('carries the live facts and omits cookies only when none were captured', async () => {
    const data = await processSerializedPage(pageWithPreloadedImages(1));
    const cookies = { names: ['wprocket'], capturedAt: 1 };
    const payload = composeFdtData(data, {
      allScriptsLoaded: true,
      headerCapture: { headers: [{ name: 'x-cache', value: 'HIT' }] },
      undefinedReferences: ['jQuery'],
      cookies,
      bypassAttested: false,
      rucssTestRuns: 0
    });
    expect(payload).toMatchObject({
      allScriptsLoaded: true,
      pageHeaders: [{ name: 'x-cache', value: 'HIT' }],
      undefinedReferencesOnPage: ['jQuery'],
      cookies
    });
    expect('cookies' in composeFdtData(data, LIVE)).toBe(false);
    expect('pageHeadersTruncated' in payload).toBe(false);
  });

  it('serves no planted secret: the capture arrives redacted and stays so through the panel and the export', async () => {
    const data = await processSerializedPage(pageWithPreloadedImages(1));
    // The capture exactly as the background serves it: redacted, then bounded.
    const served = boundPageHeaders(redactPageHeaders(PLANTED_RAW_HEADERS));
    const payload = composeFdtData(data, { ...LIVE, headerCapture: served });
    expect(JSON.stringify(payload)).not.toContain(PLANTED);
    const parsed = parseFdtData(payload);
    expect(parsed?.pageHeaders).toEqual(served.headers);
    expect(JSON.stringify(redactPageDataForExport(payload))).not.toContain(PLANTED);
  });

  it('carries the RUCSS test fact only once a test applied, and the panel guard accepts it', async () => {
    const data = await processSerializedPage(pageWithPreloadedImages(1));
    expect('rucssTestMode' in composeFdtData(data, LIVE)).toBe(false);
    const payload = composeFdtData(data, { ...LIVE, rucssTestRuns: 2 });
    expect(payload.rucssTestMode).toEqual({ runs: 2 });
    expect(parseFdtData(payload)?.rucssTestMode).toEqual({ runs: 2 });
  });

  it('carries the header capture list-level mark to the payload', async () => {
    const data = await processSerializedPage(pageWithPreloadedImages(1));
    const payload = composeFdtData(data, {
      ...LIVE,
      headerCapture: { headers: [{ name: 'csp', value: 'x' }], truncated: true }
    });
    expect(payload.pageHeadersTruncated).toBe(true);
    expect(parseFdtData(payload)).toMatchObject({ pageHeadersTruncated: true });
  });

  it('bounds the preloaded-resources report (5,001 links → 5,000, marked)', async () => {
    // Attributed non-image preloads: they feed the resources report only,
    // so this leg isolates its own bound from the critical-images list.
    const cap = PAYLOAD_LIMITS.preloaded.count;
    const links = Array.from(
      { length: cap + 1 },
      (_, i) => `<link rel="preload" as="script" data-rocket-preload href="/s-${String(i)}.js">`
    ).join('');
    const data = await processSerializedPage(`<!doctype html><html><head>${links}</head></html>`);
    expect(data.preloadedResources.resources).toHaveLength(cap + 1);
    const parsed = parseFdtData(composeFdtData(data, LIVE));
    expect(parsed?.preloadedResources.resources).toHaveLength(cap);
    expect(parsed?.preloadedResources.truncated).toBe(true);
  });
});

describe('servedDetections — the getWprDetections reply', () => {
  it('bounds the detections exactly like the panel payload', async () => {
    const cap = PAYLOAD_LIMITS.preloadedImages.count;
    const data = await processSerializedPage(pageWithPreloadedImages(cap + 1));
    const served = servedDetections(data);
    expect(served.rocket_above_the_fold_optimization.preloadedImages).toHaveLength(cap);
    expect(served.rocket_above_the_fold_optimization.truncated).toBe(true);
    expect(served).toEqual(composeFdtData(data, LIVE).wprDetections);
  });
});

describe('onBackForwardRestore', () => {
  it('calls back on a restore from the back/forward cache only, until its signal aborts', () => {
    const onRestore = vi.fn();
    const controller = new AbortController();
    const target = new EventTarget() as unknown as Window;
    onBackForwardRestore(target, controller.signal, onRestore);
    const show = (persisted: boolean): void => {
      // The engine's event shape: a `pageshow` carrying `persisted`.
      target.dispatchEvent(Object.assign(new Event('pageshow'), { persisted }));
    };
    show(false);
    expect(onRestore).not.toHaveBeenCalled();
    show(true);
    expect(onRestore).toHaveBeenCalledTimes(1);
    controller.abort();
    show(true);
    expect(onRestore).toHaveBeenCalledTimes(1);
  });
});

describe('onParserDone', () => {
  /** A document double whose `readyState` the test moves, firing the engine's events. */
  function documentDouble(initial: DocumentReadyState) {
    const target = new EventTarget();
    const doc = Object.assign(target, { readyState: initial });
    return {
      doc: doc as unknown as Document,
      move: (state: DocumentReadyState, event: 'readystatechange' | 'DOMContentLoaded'): void => {
        doc.readyState = state;
        target.dispatchEvent(new Event(event));
      }
    };
  }

  /** Both outcome spies. */
  function endDouble() {
    return { parsed: vi.fn(), aborted: vi.fn() };
  }

  it('reports parsed at DOMContentLoaded — not at interactive (deferred scripts run between)', () => {
    const end = endDouble();
    const { doc, move } = documentDouble('loading');
    onParserDone(doc, new AbortController().signal, end);
    // The engine's order: interactive → deferred scripts → DOMContentLoaded → complete.
    move('interactive', 'readystatechange');
    expect(end.parsed).not.toHaveBeenCalled();
    move('interactive', 'DOMContentLoaded');
    expect(end.parsed).toHaveBeenCalledOnce();
    move('complete', 'readystatechange');
    expect(end.parsed).toHaveBeenCalledOnce();
    expect(end.aborted).not.toHaveBeenCalled();
  });

  it('reports aborted for a load stopped mid-parse (straight to complete, no DOMContentLoaded)', () => {
    const end = endDouble();
    const { doc, move } = documentDouble('loading');
    onParserDone(doc, new AbortController().signal, end);
    move('complete', 'readystatechange');
    expect(end.aborted).toHaveBeenCalledOnce();
    expect(end.parsed).not.toHaveBeenCalled();
    // Nothing after the outcome counts (a forged or late event).
    move('complete', 'DOMContentLoaded');
    expect(end.parsed).not.toHaveBeenCalled();
  });

  it('reports parsed at once when the parser is already done (late injection)', () => {
    for (const state of ['interactive', 'complete'] as const) {
      const end = endDouble();
      onParserDone(documentDouble(state).doc, new AbortController().signal, end);
      expect(end.parsed, state).toHaveBeenCalledOnce();
      expect(end.aborted, state).not.toHaveBeenCalled();
    }
  });

  it('reports nothing once its signal aborted (context torn down)', () => {
    const end = endDouble();
    const controller = new AbortController();
    const { doc, move } = documentDouble('loading');
    onParserDone(doc, controller.signal, end);
    controller.abort();
    move('interactive', 'DOMContentLoaded');
    move('complete', 'readystatechange');
    expect(end.parsed).not.toHaveBeenCalled();
    expect(end.aborted).not.toHaveBeenCalled();
  });
});

describe('settlesWithin', () => {
  it('is true when the moment settles in time, clearing its timer', async () => {
    vi.useFakeTimers();
    try {
      let release!: () => void;
      const settled = new Promise<void>((resolve) => {
        release = resolve;
      });
      const answer = settlesWithin(settled, 1_000);
      await vi.advanceTimersByTimeAsync(999);
      release();
      await expect(answer).resolves.toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is false when the limit passes first (a stalled parse)', async () => {
    vi.useFakeTimers();
    try {
      const answer = settlesWithin(new Promise<void>(() => undefined), 1_000);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(answer).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
