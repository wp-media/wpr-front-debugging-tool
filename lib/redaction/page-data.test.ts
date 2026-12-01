/**
 * The export redaction: the notice comes first, header rows go through the
 * header rule (capture-withheld rows final), and every other page-derived
 * value is walked — sensitive-named fields replaced, URLs and keyed string
 * literals scrubbed — with the contract's own structure left intact.
 */
import { describe, expect, it, vi } from 'vitest';
import { makeReportData } from '../panel/support-report.fixtures';
import type { DelayedScriptRecord, FdtData } from '../wp-rocket/types';
import { redactPageHeaders } from './headers';
import { EXPORT_REDACTION_NOTICE, redactPageDataForExport, scrubText } from './page-data';
import {
  PLANTED,
  PLANTED_INLINE_BODIES,
  PLANTED_OPTIONS,
  PLANTED_RAW_HEADERS
} from './planted-secrets.fixtures';
import { isSensitiveName } from './rule';
import {
  LINEAR_SCALING,
  LINEAR_SCALING_TIMEOUT_MS,
  RELATIVE_COST_TIMEOUT_MS,
  linearScaling,
  relativeCost
} from '../../vitest.shared';

/**
 * Page data plus one free-form page-derived tree under a key the typed
 * contract does not declare: the walker redacts every field, so an additive
 * field carrying arbitrary page JSON is covered before it exists.
 *
 * @param data The typed page data.
 * @param tree The free-form tree.
 * @returns The data with the tree under `pageTree`.
 */
function withPageTree(data: FdtData, tree: Record<string, unknown>): FdtData {
  const extra = { pageTree: tree };
  return { ...data, ...extra };
}

/** A page whose every free-text corner carries a planted secret. */
function plantedPage(pageHeaders: FdtData['pageHeaders']): FdtData {
  const base = makeReportData({ pageHeaders });
  const page: FdtData = {
    ...base,
    wprDetections: {
      ...base.wprDetections,
      delay_js: {
        present: true,
        version: null,
        delayedScripts: PLANTED_INLINE_BODIES.length + 1,
        scripts: [
          ...PLANTED_INLINE_BODIES.map((content) => ({
            inline: true,
            content,
            delayed: true,
            deferred: false,
            deferredByWPR: false,
            fdtExcluded: null,
            minifyAttribute: false
          })),
          {
            inline: false,
            src: 'https://a.example/s.js?ver=2&amp;nonce=PLANTED_SRC_NONCE',
            delayed: true,
            deferred: false,
            deferredByWPR: true,
            fdtExcluded: null,
            minifyAttribute: false
          }
        ]
      },
      defer_all_js: {
        present: true,
        scripts: ['https://a.example/s.js?ver=1&token=PLANTED_SRC#PLANTED_HASH'],
        deferredScripts: 1
      }
    },
    preloadedResources: {
      present: true,
      resources: [
        { href: 'https://u:PLANTED_CRED@a.example/f.woff2?sig=PLANTED_SIG', type: 'font' }
      ]
    }
  };
  return withPageTree(page, {
    constants: { WP_ROCKET_KEY: 'PLANTED_LICENSE', WP_ROCKET_EMAIL: 'PLANTED@a.example' },
    server_info: { web_server: 'nginx' },
    imagify: PLANTED_OPTIONS,
    options: {
      consumer_key: { option_name: 'consumer_key', get_rocket_option: { value: 'PLANTED_CK' } },
      secret_key: { option_name: 'secret_key', get_rocket_option: { value: 'PLANTED_SK' } },
      cdn: { option_name: 'cdn', get_rocket_option: { value: 1 }, filters: {} }
    }
  });
}

describe('redactPageDataForExport', () => {
  it('withholds every inline script body, keeping its length, src and flags', () => {
    const exported = redactPageDataForExport(plantedPage(null));
    const scripts = (exported['wprDetections'] as FdtData['wprDetections']).delay_js
      .scripts as unknown[];
    expect(scripts.slice(0, PLANTED_INLINE_BODIES.length)).toEqual(
      PLANTED_INLINE_BODIES.map((body) => ({
        inline: true,
        content: { withheld: true, length: body.length },
        delayed: true,
        deferred: false,
        deferredByWPR: false,
        fdtExcluded: null,
        minifyAttribute: false
      }))
    );
    // An external script keeps its src (reduced) and every flag, no content key.
    expect(scripts.at(-1)).toEqual({
      inline: false,
      src: 'https://a.example/s.js?ver=2&amp;nonce=[redacted]',
      delayed: true,
      deferred: false,
      deferredByWPR: true,
      fdtExcluded: null,
      minifyAttribute: false
    });
    expect(EXPORT_REDACTION_NOTICE.note).toContain('inline script bodies are withheld');
  });

  it('withholds camelCase and salt/PKCE-named options, keeping the evidence ones', () => {
    const json = JSON.stringify(redactPageDataForExport(plantedPage(null)));
    expect(json).not.toContain(PLANTED);
    expect(json).toContain('"minify_css_key":"5f1a2b3c4d5e6"');
    expect(json).toContain('"cdn_state":"enabled"');
    expect(json).toContain('"licenseKey":"[redacted]"');
  });

  it('redacts every occurrence of a repeated sensitive key (the memoised rule)', () => {
    const exported = redactPageDataForExport(
      withPageTree(makeReportData(), {
        a: { apiKey: 'PLANTED_FIRST' },
        b: { apiKey: 'PLANTED_SECOND' }
      })
    );
    expect(JSON.stringify(exported)).not.toContain(PLANTED);
  });

  it('never reads a key of the contract itself as sensitive', () => {
    const contractKeys = [
      ...'allScriptsLoaded as async_css atf auto_preload_fonts automatic_lazy_rendering bypassAttested cacheMarkerFound cached capturedAt content cookieName criticalStyle cookies defer_all_js deferred deferredByWPR deferredScripts delay_js delayed delayedScripts dns_prefetch domains elements excludedReasonsFound external_font_exclusions fdtExcluded filters fonts headers hints hintsTruncated href image_dimensions images inline inlineCssPresent isMobile lazyload lazyload_css_bg_img lazyload_iframes lazyloadDetected lazyRenderElements lcpComment locationHashes lrc mark minifyAttribute minify_concatenate_js minify_css minify_js mobile_cache name names options originalType pageHeaders pageHeadersTruncated preconnect_external_domain preconnect_external_domain_elements preconnect_external_domain_exclusions preconnect_external_domains preconnectCount preload_fonts preload_fonts_exclusions preload_links preloadedImages preloadedResources present priority_elements_beacon processed_extensions redacted rel remove_unused_css replaceImage resources rocket_above_the_fold_optimization rocket_cdn scripts self_hosted_fonts source src status targets timeStamp truncated type undefinedReferencesOnPage value variant version wpr wprDetections withheld length redaction applied note'.split(
        ' '
      )
    ];
    expect(contractKeys.filter((key) => isSensitiveName(key))).toEqual([]);
  });

  it('heads the document with the redaction notice', () => {
    const exported = redactPageDataForExport(makeReportData());
    expect(Object.keys(exported)[0]).toBe('redaction');
    expect(exported.redaction).toBe(EXPORT_REDACTION_NOTICE);
    expect(EXPORT_REDACTION_NOTICE.note).toMatch(/withheld/);
  });

  it.each([
    ['capture-redacted', redactPageHeaders(PLANTED_RAW_HEADERS)],
    ['raw (an old payload)', PLANTED_RAW_HEADERS]
  ])('carries no planted secret with %s headers', (_label, headers) => {
    const json = JSON.stringify(redactPageDataForExport(plantedPage(headers)));
    expect(json).not.toContain(PLANTED);
  });

  it('keeps the evidence: header names, cookie name, ordinary values and options', () => {
    const exported = redactPageDataForExport(plantedPage(redactPageHeaders(PLANTED_RAW_HEADERS)));
    expect(exported['pageHeaders']).toEqual(redactPageHeaders(PLANTED_RAW_HEADERS));
    const json = JSON.stringify(exported);
    expect(json).toContain('"web_server":"nginx"');
    expect(json).toContain('"consumer_key":"[redacted]"');
    expect(json).toContain('"cdn":{"option_name":"cdn"');
    expect(json).toContain('https://a.example/s.js?ver=1&token=[redacted]');
  });

  it('leaves a secret-free page structurally identical (bar the notice)', () => {
    const data = makeReportData();
    const { redaction, ...rest } = redactPageDataForExport(data);
    expect(redaction).toBe(EXPORT_REDACTION_NOTICE);
    expect(rest).toEqual(data);
  });

  it('keeps a page-provided __proto__ key as data, never as the prototype', () => {
    const hostile = JSON.parse('{"__proto__":{"polluted":"PLANTED_PROTO"}}') as Record<
      string,
      unknown
    >;
    const exported = redactPageDataForExport(withPageTree(makeReportData(), { hostile }));
    const slot = (exported['pageTree'] as { hostile: object }).hostile;
    expect(Object.getPrototypeOf(slot)).toBe(Object.prototype);
    expect(Object.hasOwn(slot, '__proto__')).toBe(true);
  });

  it('leaves the input untouched', () => {
    const data = plantedPage(PLANTED_RAW_HEADERS);
    const before = JSON.stringify(data);
    redactPageDataForExport(data);
    expect(JSON.stringify(data)).toBe(before);
  });
});

describe('scrubText', () => {
  it.each([
    // An `&`-led pair in a relative URL, a long sensitive name, an encoded name.
    ['/rel?a=1&token=t', '/rel?a=1&token=[redacted]'],
    ['/rel?a=1&access_token=t', '/rel?a=1&access_token=[redacted]'],
    ['/rel?%74oken=t', '/rel?%74oken=[redacted]'],
    // HTML-escaped `&` stays part of the URL: no fake fragment, escape kept.
    [
      'https://a.example/p?a=1&#038;nonce=n&#038;b=2',
      'https://a.example/p?a=1&#038;nonce=[redacted]&#038;b=2'
    ],
    ['https://a.example/p?a=1&amp;b=2', 'https://a.example/p?a=1&amp;b=2'],
    ['https://a.example/p?a=1&#38;b=2#frag', 'https://a.example/p?a=1&#38;b=2'],
    ['https://a.example/p?a=1&#x26;sig=s#f', 'https://a.example/p?a=1&#x26;sig=[redacted]'],
    ['https://a.example/p?a=1&#X0026;b=2', 'https://a.example/p?a=1&#X0026;b=2'],
    // `key`/`code`/`state` values are withheld whatever they look like
    // (a lowercase-only token reads exactly like an identifier).
    ['{key:"methodName"}', '{key:"[redacted]"}'],
    ['{"state":"abcdefghijklmnop","code":"value"}', '{"state":"[redacted]","code":"[redacted]"}'],
    ['{"state":"af0ifjsldkj9","code":"4/0AX4XfWh"}', '{"state":"[redacted]","code":"[redacted]"}'],
    ['{"nonce":"methodName"}', '{"nonce":"[redacted]"}'],
    [
      '{"userEmail":"a@b.c","accessKey":"k"}',
      '{"userEmail":"[redacted]","accessKey":"[redacted]"}'
    ],
    ['plain text', 'plain text'],
    ['img, .hero > picture', 'img, .hero > picture'],
    ['https://a.example/p?x=1', 'https://a.example/p?x=1'],
    ['https://a.example/p?nonce=n&x=1', 'https://a.example/p?nonce=[redacted]&x=1'],
    ['/rel?token=t', '/rel?token=[redacted]'],
    ['https:\\/\\/a.example\\/?key=k', 'https:\\/\\/a.example\\/?key=[redacted]'],
    ['{"nonce":"n1","ok":"v"}', '{"nonce":"[redacted]","ok":"v"}'],
    ["x = { 'api-key' : 'k' }", "x = { 'api-key' : '[redacted]' }"],
    ['auth_token="a\\"b"; next="c"', 'auth_token="[redacted]"; next="c"'],
    ['a == "nonce"', 'a == "nonce"'],
    ['monkey = "banana"', 'monkey = "banana"']
  ])('scrubs %j', (text, scrubbed) => {
    expect(scrubText(text)).toBe(scrubbed);
  });

  it('is idempotent', () => {
    const once = scrubText('{"nonce":"n"} https://a.example/?token=t /x?sig=s');
    expect(scrubText(once)).toBe(once);
  });

  it(
    'stays linear over a long unterminated literal run',
    () => {
      // 3 parts of closed pairs to 5 of an unterminated literal (`size` chars).
      const text = (size: number): string =>
        `${'k="v" '.repeat(Math.floor((size * 3) / 48))}nonce="${'x'.repeat(Math.floor((size * 5) / 8))}`;
      const scaling = linearScaling(text, scrubText, { ...LINEAR_SCALING, size: 320_000 });
      expect(scaling.violation).toBeUndefined();
    },
    LINEAR_SCALING_TIMEOUT_MS
  );
});

describe('export cost', () => {
  /**
   * A plain deep copy: the walk any redaction makes, without its rules — the
   * machine's own yardstick (JavaScript like the redaction, so coverage and a
   * slow runner weigh on both alike; a native `JSON.stringify` would not).
   *
   * @param value A JSON-shaped value.
   * @returns Its copy.
   */
  function copyTree(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(copyTree);
    if (typeof value === 'object' && value !== null) {
      return Object.fromEntries(
        Object.entries(value).map(([key, child]) => [key, copyTree(child)])
      );
    }
    return value;
  }

  /**
   * How many web-URL strings (`http(s)://…`) a JSON-shaped value holds.
   *
   * @param value The value.
   * @returns The count.
   */
  function webUrlCount(value: unknown): number {
    if (typeof value === 'string') return /^https?:\/\//i.test(value) ? 1 : 0;
    if (typeof value !== 'object' || value === null) return 0;
    return Object.values(value).reduce<number>((total, child) => total + webUrlCount(child), 0);
  }

  /**
   * How many times `run` constructs a `URL` (the parser throws on non-URLs,
   * so each needless construction is the costly path).
   *
   * @param run The work.
   * @returns The construction count.
   */
  function urlParses(run: () => unknown): number {
    let parses = 0;
    const Parser = URL;
    vi.stubGlobal(
      'URL',
      class extends Parser {
        /** Counts, then parses as the real constructor. */
        constructor(url: string | URL, base?: string | URL) {
          parses++;
          super(url, base);
        }
      }
    );
    try {
      run();
    } finally {
      vi.unstubAllGlobals();
    }
    return parses;
  }

  /** Deep copies in the baseline: enough work that allocation and GC noise average out. */
  const EXPORT_BASELINE_COPIES = 4;

  /**
   * The redaction's ceiling, as a multiple of {@link EXPORT_BASELINE_COPIES}
   * copies of the page: gross-only (32 single copies). Measured 1.3–2.3× with
   * or without coverage, throttled cores included; the exact URL count above
   * is what pins the per-value parse.
   */
  const MAX_EXPORT_COST_RATIO = 8;

  it(
    'redacts a 5,000-script page parsing only its URLs, at a small multiple of a copy (bodies withheld)',
    () => {
      const base = plantedPage(null);
      const scripts = Array.from({ length: 5_000 }, (_, i): DelayedScriptRecord => ({
        inline: i % 2 === 0,
        ...(i % 2 === 0
          ? { content: `var c${String(i)} = {"nonce":"n"}; ${'f(a,b); '.repeat(200)}` }
          : { src: `https://s.example/p/s${String(i)}.js?ver=1.${String(i)}` }),
        delayed: true,
        deferred: false,
        deferredByWPR: false,
        fdtExcluded: null,
        minifyAttribute: false
      }));
      const data: FdtData = {
        ...base,
        wprDetections: {
          ...base.wprDetections,
          delay_js: { present: true, version: null, delayedScripts: 5_000, scripts },
          defer_all_js: {
            present: true,
            scripts: scripts.map((script) => script.src ?? ''),
            deferredScripts: scripts.length
          }
        }
      };
      // The named regression, counted exactly: each web URL in the page is
      // parsed once, and no ordinary value (`ver=1.2`) reaches the throwing
      // parser.
      expect(urlParses(() => redactPageDataForExport(data))).toBe(webUrlCount(data));
      // Gross-slowdown tripwire only, machine-relative.
      const cost = relativeCost(
        () => redactPageDataForExport(data),
        () => {
          for (let copy = 0; copy < EXPORT_BASELINE_COPIES; copy++) copyTree(data);
        },
        MAX_EXPORT_COST_RATIO
      );
      expect(cost.violation).toBeUndefined();
    },
    RELATIVE_COST_TIMEOUT_MS
  );
});
