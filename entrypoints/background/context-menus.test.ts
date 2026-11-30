/**
 * The menu registry's two pure surfaces: the routing contract (every
 * registered id maps to exactly one action) and — pinned exactly — the
 * creation rows the browser receives, plus the click dispatch's per-entry
 * decision tree over injected effects (the real `browser.*` calls stay glue
 * and are never reached by these tests).
 */
import { describe, expect, it, vi } from 'vitest';
import type { Browser } from 'wxt/browser';
import { CONTEXT_MENU_IDS, URL_PATTERNS } from '../../lib/wp-rocket/constants';
import { PAGE_CONTENT_CONTEXTS } from './menu-contexts';
import type { DbUpdateResult } from '../../lib/messaging/validate';
import {
  dispatchMenuClickEvent,
  menuActionFor,
  menuBypassUrl,
  menuClickOrigin,
  createMenuRows,
  buildMenuCreateParams,
  menuCreateParams,
  menuGateUpdates,
  menuTabPlacement,
  openBypassedCopy,
  platformMenuCreateParams,
  whatsNewMenuTitle,
  reportMenuCreateFailure,
  resolveMenuClickInfo,
  type MenuClickDeps,
  type MenuTabPlacement,
  type PlatformMenuCreateParams
} from './context-menus';

/** The dockerized site's origin (the e2e site's URL host form in unit tests). */
const SITE = 'http://127.0.0.1:8493';

/**
 * Chromium's action-menu cap on top-level rows (it drops the rest). Not
 * reachable at runtime here (no extension context), so it is typed by the
 * installed declaration's literal: a changed cap fails compilation.
 */
const ACTION_MENU_TOP_LEVEL_LIMIT: typeof Browser.contextMenus.ACTION_MENU_TOP_LEVEL_LIMIT = 6;

/** The page-only rows' contexts as the browser receives them (both manifest versions). */
const PAGE_ONLY = [...PAGE_CONTENT_CONTEXTS];

/** The installed version the creation rows are built for (any valid one). */
const VERSION = '3.0.0';

/** The toolbar-only What's new row, last in the registry; the gate keeps it. */
const WHATS_NEW_ROW = {
  id: CONTEXT_MENU_IDS.openWhatsNew,
  title: 'What’s new in 3.0.0',
  contexts: ['action']
};

/** The palette and gate rows (page-only, after the nowprocket row), gate on. */
const PAGE_ONLY_ROWS_ON = [
  {
    id: CONTEXT_MENU_IDS.openCommandPalette,
    title: 'Open command palette',
    contexts: PAGE_ONLY,
    documentUrlPatterns: [...URL_PATTERNS]
  },
  {
    id: CONTEXT_MENU_IDS.pageUiGate,
    title: 'Turn off all on-page UI',
    contexts: PAGE_ONLY,
    documentUrlPatterns: [...URL_PATTERNS]
  }
];

/**
 * Whether a row shows in the toolbar button's own menu (`'all'` includes it
 * on both browsers).
 *
 * @param contexts A creation row's contexts.
 */
function reachesActionMenu(contexts: readonly string[]): boolean {
  return contexts.some((context) => ['all', 'action', 'browser_action'].includes(context));
}

describe('resolveMenuClickInfo', () => {
  it("keeps the event's own pageUrl over the tab URL", () => {
    expect(
      resolveMenuClickInfo(
        { menuItemId: 1, pageUrl: `${SITE}/page/` },
        { id: 4, url: `${SITE}/other/` }
      )
    ).toEqual({ menuItemId: 1, pageUrl: `${SITE}/page/` });
  });

  it("falls back to the tab URL when the event has none (Firefox's action menu)", () => {
    expect(resolveMenuClickInfo({ menuItemId: 1 }, { id: 4, url: `${SITE}/tab/` })).toEqual({
      menuItemId: 1,
      pageUrl: `${SITE}/tab/`
    });
  });

  it('leaves pageUrl absent when neither carries one, and drops link/frame URLs', () => {
    expect(resolveMenuClickInfo({ menuItemId: 1 }, { id: 4 })).toEqual({ menuItemId: 1 });
    expect(resolveMenuClickInfo({ menuItemId: 1 }, undefined)).toEqual({ menuItemId: 1 });
    const info = { menuItemId: 1, linkUrl: `${SITE}/link/`, frameUrl: `${SITE}/frame/` };
    expect(resolveMenuClickInfo(info, { id: 4 })).toEqual({ menuItemId: 1 });
  });
});

describe('menuTabPlacement', () => {
  it('opens right after the source tab, in its window, with it as opener', () => {
    expect(menuTabPlacement(4, { id: 4, windowId: 12, index: 2 })).toEqual({
      windowId: 12,
      index: 3,
      openerTabId: 4
    });
    // The first slot's neighbor is index 1, not a falsy-skipped 0.
    expect(menuTabPlacement(4, { id: 4, windowId: 0, index: 0 })).toEqual({
      windowId: 0,
      index: 1,
      openerTabId: 4
    });
  });

  it('omits unknown keys so the browser decides them', () => {
    const placement = menuTabPlacement(4, { id: 4 });
    expect(placement).toEqual({ openerTabId: 4 });
    expect(Object.keys(placement)).toEqual(['openerTabId']);
    expect(Object.keys(menuTabPlacement(4, undefined))).toEqual(['openerTabId']);
  });
});

describe('menuClickOrigin', () => {
  it('derives the origin from the click document URL, without the path', () => {
    expect(
      menuClickOrigin({
        menuItemId: CONTEXT_MENU_IDS.toggleDetectionWidget,
        pageUrl: `${SITE}/fdt/`
      })
    ).toBe(SITE);
  });

  it('answers null for an absent or unparseable document URL', () => {
    expect(menuClickOrigin({ menuItemId: 42 })).toBeNull();
    expect(menuClickOrigin({ menuItemId: 42, pageUrl: 'not a url ?%' })).toBeNull();
  });

  it('answers null for non-http(s) documents (their origin serializes as "null")', () => {
    for (const pageUrl of ['chrome://extensions/', 'about:blank', 'moz-extension://abc/p.html']) {
      expect(menuClickOrigin({ menuItemId: 42, pageUrl })).toBeNull();
    }
  });
});

describe('menuBypassUrl', () => {
  it('adds the bypass to the click document URL, query and fragment kept', () => {
    expect(menuBypassUrl(`${SITE}/fdt/`)).toBe(`${SITE}/fdt/?nowprocket`);
    expect(menuBypassUrl(`${SITE}/fdt/?a=b#h`)).toBe(`${SITE}/fdt/?a=b&nowprocket#h`);
    expect(menuBypassUrl('https://example.test/?q=a%20b')).toBe(
      'https://example.test/?q=a%20b&nowprocket'
    );
  });

  it('appends the bypass when only a look-alike parameter is present', () => {
    // Parameter names are case-sensitive and matched whole.
    expect(menuBypassUrl(`${SITE}/?NOWPROCKET=1`)).toBe(`${SITE}/?NOWPROCKET=1&nowprocket`);
    expect(menuBypassUrl(`${SITE}/?xnowprocket=1`)).toBe(`${SITE}/?xnowprocket=1&nowprocket`);
  });

  it('opens an already-bypassed document unchanged (=0 and array forms included)', () => {
    for (const href of [
      `${SITE}/?nowprocket`,
      `${SITE}/?nowprocket=1#h`,
      `${SITE}/?nowprocket=0`,
      `${SITE}/?a=1&nowprocket[]=1`
    ]) {
      expect(menuBypassUrl(href), href).toBe(href);
    }
  });

  it('answers null for absent, relative, malformed or non-http(s) document URLs', () => {
    for (const pageUrl of [
      undefined,
      '',
      '/relative?a=1',
      'not a url ?%',
      'chrome://extensions/',
      'file:///tmp/page.html',
      'javascript:alert(1)',
      'data:text/html,hi'
    ]) {
      expect(menuBypassUrl(pageUrl), String(pageUrl)).toBeNull();
    }
  });
});

describe('menuActionFor', () => {
  it('routes each registered entry to its action and its action only', () => {
    expect(menuActionFor(CONTEXT_MENU_IDS.wprSideBySide)).toBe('side-by-side');
    expect(menuActionFor(CONTEXT_MENU_IDS.psiSideBySide)).toBe('psi-side-by-side');
    expect(menuActionFor(CONTEXT_MENU_IDS.exclusionBuilder)).toBe('exclusion-builder');
    expect(menuActionFor(CONTEXT_MENU_IDS.updateKnownConflictsDB)).toBe('refresh-database');
    expect(menuActionFor(CONTEXT_MENU_IDS.toggleDetectionWidget)).toBe('toggle-detection-widget');
    expect(menuActionFor(CONTEXT_MENU_IDS.openNowProcket)).toBe('open-nowprocket');
    expect(menuActionFor(CONTEXT_MENU_IDS.openCommandPalette)).toBe('open-command-palette');
    expect(menuActionFor(CONTEXT_MENU_IDS.pageUiGate)).toBe('page-ui-gate');
    expect(menuActionFor(CONTEXT_MENU_IDS.openWhatsNew)).toBe('open-whats-new');
  });

  it('leaves foreign or numeric ids unrouted', () => {
    expect(menuActionFor('something-else')).toBeNull();
    expect(menuActionFor(42)).toBeNull();
  });
});

describe('reportMenuCreateFailure', () => {
  it('stays silent on both success spellings (Chromium undefined, Firefox null)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(reportMenuCreateFailure('entry', {})).toBeNull();
      expect(reportMenuCreateFailure('entry', { lastError: undefined })).toBeNull();
      // Firefox's success value: a dereference here used to throw.
      expect(reportMenuCreateFailure('entry', { lastError: null })).toBeNull();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('logs and answers a failed create with its entry id', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(reportMenuCreateFailure('entry', { lastError: { message: 'Duplicate id' } })).toBe(
        'Duplicate id'
      );
      expect(warn).toHaveBeenCalledWith('[WPR FDT] [context-menus] Menu entry creation skipped', {
        id: 'entry',
        message: 'Duplicate id'
      });
    } finally {
      warn.mockRestore();
    }
  });
});

describe('menuCreateParams', () => {
  it('hands the browser exactly one row per entry, with the page-scoped restriction', () => {
    // Every property pinned: id, title, contexts, and the document pattern
    // restriction that keeps page entries off browser-internal pages (the
    // action-only refresh entry carries none).
    expect(menuCreateParams(VERSION)).toEqual([
      {
        id: CONTEXT_MENU_IDS.wprSideBySide,
        title: 'Open Side By Side',
        contexts: ['all'],
        documentUrlPatterns: [...URL_PATTERNS]
      },
      {
        id: CONTEXT_MENU_IDS.psiSideBySide,
        title: 'Open Side By Side Performance',
        contexts: ['all'],
        documentUrlPatterns: [...URL_PATTERNS]
      },
      {
        id: CONTEXT_MENU_IDS.exclusionBuilder,
        title: 'Exclusion Builder',
        contexts: ['action'],
        documentUrlPatterns: [...URL_PATTERNS]
      },
      {
        id: CONTEXT_MENU_IDS.updateKnownConflictsDB,
        title: 'Update Known Conflicts database',
        contexts: ['action']
      },
      {
        id: CONTEXT_MENU_IDS.toggleDetectionWidget,
        title: 'Toggle the detection widget on this site',
        contexts: ['all'],
        documentUrlPatterns: [...URL_PATTERNS]
      },
      {
        id: CONTEXT_MENU_IDS.openNowProcket,
        title: 'Open ?nowprocket',
        contexts: PAGE_ONLY,
        documentUrlPatterns: [...URL_PATTERNS]
      },
      ...PAGE_ONLY_ROWS_ON,
      WHATS_NEW_ROW
    ]);
  });

  it("keeps the action menu's top-level rows within the browsers' cap", () => {
    // All rows are top-level; only 'all'/'action' ones reach the action menu.
    for (const rows of [menuCreateParams(VERSION), platformMenuCreateParams(2, VERSION)]) {
      const reaching = rows.filter((row) => reachesActionMenu(row.contexts));
      expect(reaching.length).toBeLessThanOrEqual(ACTION_MENU_TOP_LEVEL_LIMIT);
    }
  });

  it('fills the action menu with exactly these rows, What’s new last', () => {
    // A row past the cap is dropped silently: pin which six are shown.
    for (const rows of [menuCreateParams(VERSION), platformMenuCreateParams(2, VERSION)]) {
      expect(rows.filter((row) => reachesActionMenu(row.contexts)).map((row) => row.id)).toEqual([
        CONTEXT_MENU_IDS.wprSideBySide,
        CONTEXT_MENU_IDS.psiSideBySide,
        CONTEXT_MENU_IDS.exclusionBuilder,
        CONTEXT_MENU_IDS.updateKnownConflictsDB,
        CONTEXT_MENU_IDS.toggleDetectionWidget,
        CONTEXT_MENU_IDS.openWhatsNew
      ]);
    }
  });

  it('names the installed version in the What’s new title', () => {
    expect(whatsNewMenuTitle('3.1.2')).toBe('What’s new in 3.1.2');
    expect(menuCreateParams('3.1.2').at(-1)).toEqual({
      ...WHATS_NEW_ROW,
      title: 'What’s new in 3.1.2'
    });
  });

  it('keeps the page-only rows out of the action menu on both manifest versions', () => {
    const pageOnly: string[] = [
      CONTEXT_MENU_IDS.openNowProcket,
      CONTEXT_MENU_IDS.openCommandPalette,
      CONTEXT_MENU_IDS.pageUiGate
    ];
    for (const rows of [
      menuCreateParams(VERSION),
      platformMenuCreateParams(2, VERSION),
      menuCreateParams(VERSION, false)
    ]) {
      for (const row of rows.filter((entry) => pageOnly.includes(entry.id))) {
        expect(row.contexts, row.id).toEqual(PAGE_ONLY);
        expect(reachesActionMenu(row.contexts), row.id).toBe(false);
      }
    }
  });

  it('creates the rows in the gate-off state: page UI rows disabled, the rescue retitled', () => {
    // Pinned literally: what a recreation while on-page UI is off creates.
    expect(menuCreateParams(VERSION, false)).toEqual([
      {
        id: CONTEXT_MENU_IDS.wprSideBySide,
        title: 'Open Side By Side',
        contexts: ['all'],
        documentUrlPatterns: [...URL_PATTERNS],
        enabled: false
      },
      {
        id: CONTEXT_MENU_IDS.psiSideBySide,
        title: 'Open Side By Side Performance',
        contexts: ['all'],
        documentUrlPatterns: [...URL_PATTERNS],
        enabled: false
      },
      {
        id: CONTEXT_MENU_IDS.exclusionBuilder,
        title: 'Exclusion Builder',
        contexts: ['action'],
        documentUrlPatterns: [...URL_PATTERNS],
        enabled: false
      },
      {
        id: CONTEXT_MENU_IDS.updateKnownConflictsDB,
        title: 'Update Known Conflicts database',
        contexts: ['action']
      },
      {
        id: CONTEXT_MENU_IDS.toggleDetectionWidget,
        title: 'Toggle the detection widget on this site',
        contexts: ['all'],
        documentUrlPatterns: [...URL_PATTERNS],
        enabled: false
      },
      {
        id: CONTEXT_MENU_IDS.openNowProcket,
        title: 'Open ?nowprocket',
        contexts: PAGE_ONLY,
        documentUrlPatterns: [...URL_PATTERNS]
      },
      {
        id: CONTEXT_MENU_IDS.openCommandPalette,
        title: 'Open command palette',
        contexts: PAGE_ONLY,
        documentUrlPatterns: [...URL_PATTERNS],
        enabled: false
      },
      {
        id: CONTEXT_MENU_IDS.pageUiGate,
        title: 'Turn on all on-page UI',
        contexts: PAGE_ONLY,
        documentUrlPatterns: [...URL_PATTERNS]
      },
      WHATS_NEW_ROW
    ]);
    // Enabled is the API's default: gate-on rows never carry the key.
    expect(menuCreateParams(VERSION, true).some((row) => 'enabled' in row)).toBe(false);
    expect(menuCreateParams(VERSION)).toEqual(menuCreateParams(VERSION, true));
  });

  it('leaves only the rescue row enabled among the on-page UI rows while off', () => {
    const enabledIds = menuCreateParams(VERSION, false)
      .filter((row) => row.enabled !== false)
      .map((row) => row.id);
    // The refresh, the cache-bypassed tab and What's new open no on-page UI: the gate keeps them.
    expect(enabledIds).toEqual([
      CONTEXT_MENU_IDS.updateKnownConflictsDB,
      CONTEXT_MENU_IDS.openNowProcket,
      CONTEXT_MENU_IDS.pageUiGate,
      CONTEXT_MENU_IDS.openWhatsNew
    ]);
  });
});

describe('menuGateUpdates', () => {
  it('turning off disables the on-page UI rows and retitles the gate row to the rescue', () => {
    expect(menuGateUpdates(false)).toEqual([
      { id: CONTEXT_MENU_IDS.wprSideBySide, props: { enabled: false } },
      { id: CONTEXT_MENU_IDS.psiSideBySide, props: { enabled: false } },
      { id: CONTEXT_MENU_IDS.exclusionBuilder, props: { enabled: false } },
      { id: CONTEXT_MENU_IDS.toggleDetectionWidget, props: { enabled: false } },
      { id: CONTEXT_MENU_IDS.openCommandPalette, props: { enabled: false } },
      { id: CONTEXT_MENU_IDS.pageUiGate, props: { title: 'Turn on all on-page UI' } }
    ]);
  });

  it('turning on re-enables the same rows and restores the gate row title', () => {
    expect(menuGateUpdates(true)).toEqual([
      { id: CONTEXT_MENU_IDS.wprSideBySide, props: { enabled: true } },
      { id: CONTEXT_MENU_IDS.psiSideBySide, props: { enabled: true } },
      { id: CONTEXT_MENU_IDS.exclusionBuilder, props: { enabled: true } },
      { id: CONTEXT_MENU_IDS.toggleDetectionWidget, props: { enabled: true } },
      { id: CONTEXT_MENU_IDS.openCommandPalette, props: { enabled: true } },
      { id: CONTEXT_MENU_IDS.pageUiGate, props: { title: 'Turn off all on-page UI' } }
    ]);
  });

  it("never touches the rows the gate keeps, nor the rescue row's enabled state", () => {
    for (const uiEnabled of [true, false]) {
      const updates = menuGateUpdates(uiEnabled);
      const ids = updates.map((update) => update.id);
      expect(ids).not.toContain(CONTEXT_MENU_IDS.updateKnownConflictsDB);
      expect(ids).not.toContain(CONTEXT_MENU_IDS.openNowProcket);
      expect(ids).not.toContain(CONTEXT_MENU_IDS.openWhatsNew);
      const rescue = updates.find((update) => update.id === CONTEXT_MENU_IDS.pageUiGate);
      expect(rescue?.props).not.toHaveProperty('enabled');
    }
  });

  it('ends in the state a recreation with the same gate creates', () => {
    for (const uiEnabled of [true, false]) {
      const created = menuCreateParams(VERSION, uiEnabled);
      for (const update of menuGateUpdates(uiEnabled)) {
        const row = created.find((entry) => entry.id === update.id);
        if (update.props.title !== undefined) expect(row?.title).toBe(update.props.title);
        if (update.props.enabled !== undefined) {
          expect(row?.enabled ?? true).toBe(update.props.enabled);
        }
      }
    }
  });
});

describe('platformMenuCreateParams', () => {
  it('hands a Manifest V3 browser exactly the registry rows (Chromium unchanged)', () => {
    // Pinned literally, not derived: ids, titles, contexts, patterns, order
    // and key order are what the Chromium build has always created.
    const rows = platformMenuCreateParams(3, VERSION);
    expect(rows).toEqual([
      {
        id: CONTEXT_MENU_IDS.wprSideBySide,
        title: 'Open Side By Side',
        contexts: ['all'],
        documentUrlPatterns: [...URL_PATTERNS]
      },
      {
        id: CONTEXT_MENU_IDS.psiSideBySide,
        title: 'Open Side By Side Performance',
        contexts: ['all'],
        documentUrlPatterns: [...URL_PATTERNS]
      },
      {
        id: CONTEXT_MENU_IDS.exclusionBuilder,
        title: 'Exclusion Builder',
        contexts: ['action'],
        documentUrlPatterns: [...URL_PATTERNS]
      },
      {
        id: CONTEXT_MENU_IDS.updateKnownConflictsDB,
        title: 'Update Known Conflicts database',
        contexts: ['action']
      },
      {
        id: CONTEXT_MENU_IDS.toggleDetectionWidget,
        title: 'Toggle the detection widget on this site',
        contexts: ['all'],
        documentUrlPatterns: [...URL_PATTERNS]
      },
      {
        id: CONTEXT_MENU_IDS.openNowProcket,
        title: 'Open ?nowprocket',
        contexts: PAGE_ONLY,
        documentUrlPatterns: [...URL_PATTERNS]
      },
      ...PAGE_ONLY_ROWS_ON,
      WHATS_NEW_ROW
    ]);
    expect(rows).toEqual(menuCreateParams(VERSION));
    expect(rows.map((row) => Object.keys(row))).toEqual(
      menuCreateParams(VERSION).map((row) => Object.keys(row))
    );
    expect(JSON.stringify(rows)).not.toContain('browser_action');
  });

  it("names the toolbar rows 'browser_action' on Manifest V2, all else unchanged", () => {
    const rows = platformMenuCreateParams(2, VERSION);
    const expected = menuCreateParams(VERSION).map((row) => ({
      ...row,
      contexts: row.contexts.map((context) => (context === 'action' ? 'browser_action' : context))
    }));
    expect(rows).toEqual(expected);
    expect(
      rows.filter((row) => row.contexts.includes('browser_action')).map((row) => row.id)
    ).toEqual([
      CONTEXT_MENU_IDS.exclusionBuilder,
      CONTEXT_MENU_IDS.updateKnownConflictsDB,
      CONTEXT_MENU_IDS.openWhatsNew
    ]);
    expect(JSON.stringify(rows)).not.toContain('"action"');
  });

  it('carries the gate state through the Manifest V2 translation', () => {
    const rows = platformMenuCreateParams(2, VERSION, false);
    // Same titles and enabled states row by row; only toolbar contexts are renamed.
    expect(rows.map((row) => [row.id, row.title, row.enabled])).toEqual(
      menuCreateParams(VERSION, false).map((row) => [row.id, row.title, row.enabled])
    );
    expect(rows.find((row) => row.id === CONTEXT_MENU_IDS.pageUiGate)?.title).toBe(
      'Turn on all on-page UI'
    );
    expect(platformMenuCreateParams(3, VERSION, false)).toEqual(menuCreateParams(VERSION, false));
  });

  it('refuses an unsupported manifest version', () => {
    expect(() => platformMenuCreateParams(1, VERSION)).toThrow(RangeError);
  });
});

describe('buildMenuCreateParams', () => {
  it('hands a Manifest V3 build the registry rows untouched', () => {
    // The test build is the Chromium (MV3) one: this pins its creation wiring.
    // Vitest serves `import.meta.env` defines as strings; builds inline the number.
    expect(String(import.meta.env.MANIFEST_VERSION)).toBe('3');
    expect(buildMenuCreateParams(VERSION)).toEqual(menuCreateParams(VERSION));
    expect(buildMenuCreateParams(VERSION, false)).toEqual(menuCreateParams(VERSION, false));
  });
});

describe('createMenuRows', () => {
  /** A create stub recording each call; `throwFor` ids throw synchronously. */
  function stubCreate(throwFor: readonly string[] = []): {
    create: (params: PlatformMenuCreateParams, callback: () => void) => void;
    created: string[];
    callbacks: Array<() => void>;
  } {
    const created: string[] = [];
    const callbacks: Array<() => void> = [];
    return {
      created,
      callbacks,
      create: (params, callback) => {
        if (throwFor.includes(params.id)) throw new Error(`Bad context for ${params.id}`);
        created.push(params.id);
        callbacks.push(callback);
      }
    };
  }

  it('creates every row in order and reports nothing refused', () => {
    const stub = stubCreate();
    const rows = platformMenuCreateParams(3, VERSION);
    expect(createMenuRows(rows, stub.create, {})).toEqual([]);
    expect(stub.created).toEqual(rows.map((row) => row.id));
  });

  it('keeps creating the rows after one that throws, logging its id and cause', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const rows = platformMenuCreateParams(3, VERSION);
      const stub = stubCreate([CONTEXT_MENU_IDS.exclusionBuilder]);
      expect(createMenuRows(rows, stub.create, {})).toEqual([CONTEXT_MENU_IDS.exclusionBuilder]);
      expect(stub.created).toEqual(
        rows.map((row) => row.id).filter((id) => id !== CONTEXT_MENU_IDS.exclusionBuilder)
      );
      expect(error).toHaveBeenCalledOnce();
      expect(error).toHaveBeenCalledWith('[WPR FDT] [context-menus] Menu entry creation refused', {
        id: CONTEXT_MENU_IDS.exclusionBuilder,
        cause: new Error(`Bad context for ${CONTEXT_MENU_IDS.exclusionBuilder}`)
      });
    } finally {
      error.mockRestore();
    }
  });

  /** Registry ids in order: the cases below name rows by position. */
  const ids = platformMenuCreateParams(3, VERSION).map((row) => row.id);

  it.each([
    { name: 'the first row', throwing: [0] },
    { name: 'the last row', throwing: [ids.length - 1] },
    { name: 'every row', throwing: ids.map((_, index) => index) },
    { name: 'two non-adjacent rows', throwing: [1, 4] }
  ])('isolates $name throwing: refused in order, the rest created', ({ throwing }) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const refusedIds = throwing.map((index) => ids[index] ?? '');
      const stub = stubCreate(refusedIds);
      let refused: string[] = [];
      expect(() => {
        refused = createMenuRows(platformMenuCreateParams(3, VERSION), stub.create, {});
      }).not.toThrow();
      expect(refused).toEqual(refusedIds);
      expect(stub.created).toEqual(ids.filter((id) => !refusedIds.includes(id)));
      expect(error).toHaveBeenCalledTimes(refusedIds.length);
      expect(error.mock.calls.map((call) => (call[1] as { id: string }).id)).toEqual(refusedIds);
    } finally {
      error.mockRestore();
    }
  });

  it("reads each row's lastError in its own callback, with that row's id", () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const runtime: { lastError?: { message: string } | null } = {};
      const stub = stubCreate();
      const rows = platformMenuCreateParams(2, VERSION);
      createMenuRows(rows, stub.create, runtime);
      // Success on Firefox's spelling stays silent.
      runtime.lastError = null;
      stub.callbacks[0]?.();
      expect(warn).not.toHaveBeenCalled();
      runtime.lastError = { message: 'Duplicate id' };
      stub.callbacks[3]?.();
      expect(warn).toHaveBeenCalledWith('[WPR FDT] [context-menus] Menu entry creation skipped', {
        id: rows[3]?.id,
        message: 'Duplicate id'
      });
    } finally {
      warn.mockRestore();
    }
  });
});

/** The recording deps: every glue effect lands in one of these observables. */
interface Recorded {
  sent: Array<{ type: string; target: { tabId: number } }>;
  /** Tabs the exclusion builder overlay was opened on. */
  opened: number[];
  refreshes: number;
  toggles: string[];
  /** The rejection the next toggle inside throws (undefined: it resolves). */
  toggleFailure?: Error;
  /** URLs opened in a new tab, with the window they targeted. */
  openedUrls: Array<{ url: string; windowId: number | undefined }>;
  /** Each opened tab's full placement, in open order. */
  placements: MenuTabPlacement[];
  /** Gate entry clicks that reached the toggle. */
  gateToggles: number;
  /** The rejection the next gate toggle throws (undefined: it resolves `false`). */
  gateFailure?: Error;
  /** What's new page openings. */
  whatsNewOpens: number;
  /** The rejection the next What's new opening throws (undefined: it resolves). */
  whatsNewFailure?: Error;
}

function recordingDeps(): { deps: MenuClickDeps; recorded: Recorded } {
  const recorded: Recorded = {
    sent: [],
    opened: [],
    refreshes: 0,
    toggles: [],
    openedUrls: [],
    placements: [],
    gateToggles: 0,
    whatsNewOpens: 0
  };
  const deps: MenuClickDeps = {
    sendToTab: (type, data, target) => {
      recorded.sent.push({ type, target });
      return Promise.resolve(true);
    },
    openExclusionBuilder: (tabId) => {
      recorded.opened.push(tabId);
      return Promise.resolve('injected');
    },
    refreshDatabase: (): Promise<DbUpdateResult | null> => {
      recorded.refreshes += 1;
      return Promise.resolve({ updatedAt: 1 });
    },
    toggleDetectionWidget: (origin) => {
      recorded.toggles.push(origin);
      if (recorded.toggleFailure !== undefined) {
        return Promise.reject(recorded.toggleFailure);
      }
      // The storage module owns the flip; the recording answers its
      // regression shape: an unknown origin's first flip enables.
      return Promise.resolve(true);
    },
    openUrl: (url, placement) => {
      recorded.openedUrls.push({ url, windowId: placement.windowId });
      recorded.placements.push(placement);
      return Promise.resolve({ id: 100 });
    },
    togglePageUiGate: () => {
      recorded.gateToggles += 1;
      return recorded.gateFailure === undefined
        ? Promise.resolve(false)
        : Promise.reject(recorded.gateFailure);
    },
    openWhatsNew: () => {
      recorded.whatsNewOpens += 1;
      return recorded.whatsNewFailure === undefined
        ? Promise.resolve()
        : Promise.reject(recorded.whatsNewFailure);
    }
  };
  return { deps, recorded };
}

/** The click's warning half is console output (the shared logger) — silenced. */
function spyMenuWarnings(): { sawWarning(fragment: string): boolean; restore(): void } {
  const spy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  return {
    sawWarning: (fragment) => spy.mock.calls.some((call) => String(call[0]).includes(fragment)),
    restore: () => {
      spy.mockRestore();
    }
  };
}

describe('openBypassedCopy', () => {
  it('opens the bypassed copy beside its source tab and answers true', async () => {
    const openUrl = vi.fn(() => Promise.resolve({}));
    await expect(
      openBypassedCopy(`${SITE}/fdt/`, 4, { windowId: 12, index: 2 }, openUrl)
    ).resolves.toBe(true);
    expect(openUrl).toHaveBeenCalledExactlyOnceWith(`${SITE}/fdt/?nowprocket`, {
      windowId: 12,
      index: 3,
      openerTabId: 4
    });
  });

  it('opens nothing for an absent or non-http(s) URL', async () => {
    const openUrl = vi.fn(() => Promise.resolve({}));
    await expect(openBypassedCopy(undefined, 4, undefined, openUrl)).resolves.toBe(false);
    await expect(openBypassedCopy('chrome://settings/', 4, undefined, openUrl)).resolves.toBe(
      false
    );
    expect(openUrl).not.toHaveBeenCalled();
  });
});

describe('dispatchMenuClickEvent', () => {
  it('routes the side-by-side entry to its channel, on the clicked tab', async () => {
    const { deps, recorded } = recordingDeps();
    await dispatchMenuClickEvent(
      { menuItemId: CONTEXT_MENU_IDS.wprSideBySide },
      { id: 9, incognito: false },
      deps
    );
    expect(recorded.sent).toEqual([{ type: 'openSideBySide', target: { tabId: 9 } }]);
    expect(recorded.opened).toHaveLength(0);
    expect(recorded.refreshes).toBe(0);
  });

  it('the PSI entry targets its own channel and tab, not the plain one', async () => {
    const { deps, recorded } = recordingDeps();
    await dispatchMenuClickEvent({ menuItemId: CONTEXT_MENU_IDS.psiSideBySide }, { id: 9 }, deps);
    expect(recorded.sent).toEqual([{ type: 'openSideBySidePerformance', target: { tabId: 9 } }]);
    expect(recorded.opened).toHaveLength(0);
    expect(recorded.refreshes).toBe(0);
  });

  it('a missing content script (browser-internal page) logs visibly and resolves', async () => {
    const { deps, recorded } = recordingDeps();
    deps.sendToTab = (): Promise<never> =>
      Promise.reject(new Error('Could not establish connection. Receiving end does not exist.'));
    const warnings = spyMenuWarnings();
    try {
      // The expected, visible failure branch — never an escaping rejection.
      await expect(
        dispatchMenuClickEvent({ menuItemId: CONTEXT_MENU_IDS.wprSideBySide }, { id: 3 }, deps)
      ).resolves.toBeUndefined();
      expect(warnings.sawWarning('Side-by-side send failed')).toBe(true);
      expect(recorded.opened).toHaveLength(0);
      expect(recorded.refreshes).toBe(0);
    } finally {
      warnings.restore();
    }
  });

  it('the exclusion builder entry opens the overlay on the clicked tab', async () => {
    const { deps, recorded } = recordingDeps();
    await dispatchMenuClickEvent(
      { menuItemId: CONTEXT_MENU_IDS.exclusionBuilder },
      { id: 7 },
      deps
    );
    expect(recorded.opened).toEqual([7]);
    expect(recorded.sent).toHaveLength(0);
    expect(recorded.refreshes).toBe(0);
  });

  it('a page the browser refuses to script resolves quietly (no overlay, no throw)', async () => {
    const { deps, recorded } = recordingDeps();
    deps.openExclusionBuilder = (tabId) => {
      recorded.opened.push(tabId);
      return Promise.resolve('unsupported-page');
    };
    await expect(
      dispatchMenuClickEvent({ menuItemId: CONTEXT_MENU_IDS.exclusionBuilder }, { id: 4 }, deps)
    ).resolves.toBeUndefined();
    expect(recorded.opened).toEqual([4]);
  });

  it('the exclusion builder opens from private windows too (owner ditched the skip)', async () => {
    const { deps, recorded } = recordingDeps();
    await dispatchMenuClickEvent(
      { menuItemId: CONTEXT_MENU_IDS.exclusionBuilder },
      { id: 7, incognito: true },
      deps
    );
    // An owner decision (2026-10-08) ditched the parity skip for private
    // windows — the overlay opens on a private window's page like any other.
    expect(recorded.opened).toEqual([7]);
    expect(recorded.sent).toHaveLength(0);
    expect(recorded.refreshes).toBe(0);
  });

  it('the refresh entry triggers the shared database hook once', async () => {
    const { deps, recorded } = recordingDeps();
    await dispatchMenuClickEvent(
      { menuItemId: CONTEXT_MENU_IDS.updateKnownConflictsDB },
      { id: 2 },
      deps
    );
    expect(recorded.refreshes).toBe(1);
    expect(recorded.sent).toHaveLength(0);
    expect(recorded.opened).toHaveLength(0);
  });

  it('a tabless click is a logged no-op: nothing to target, nothing called', async () => {
    const { deps, recorded } = recordingDeps();
    const warnings = spyMenuWarnings();
    try {
      await dispatchMenuClickEvent({ menuItemId: CONTEXT_MENU_IDS.psiSideBySide }, undefined, deps);
      expect(recorded.sent).toHaveLength(0);
      expect(recorded.opened).toHaveLength(0);
      expect(recorded.refreshes).toBe(0);
      expect(warnings.sawWarning('Menu click ignored')).toBe(true);
    } finally {
      warnings.restore();
    }
  });

  it('an unusable tab reference (not a tab id) takes the same ignored path', async () => {
    const { deps, recorded } = recordingDeps();
    const warnings = spyMenuWarnings();
    try {
      await dispatchMenuClickEvent(
        { menuItemId: CONTEXT_MENU_IDS.updateKnownConflictsDB },
        { id: -1 },
        deps
      );
      expect(recorded.refreshes).toBe(0);
      expect(recorded.sent).toHaveLength(0);
      expect(recorded.opened).toHaveLength(0);
    } finally {
      warnings.restore();
    }
  });

  it('foreign menu ids dispatch nothing at all', async () => {
    const { deps, recorded } = recordingDeps();
    await dispatchMenuClickEvent({ menuItemId: 'foreign-ext:menu' }, { id: 5 }, deps);
    expect(recorded.sent).toHaveLength(0);
    expect(recorded.opened).toHaveLength(0);
    expect(recorded.refreshes).toBe(0);
    expect(recorded.toggles).toHaveLength(0);
  });

  it('the detection-widget toggle writes the click document origin', async () => {
    const { deps, recorded } = recordingDeps();
    await dispatchMenuClickEvent(
      { menuItemId: CONTEXT_MENU_IDS.toggleDetectionWidget, pageUrl: `${SITE}/fdt/` },
      { id: 4 },
      deps
    );
    expect(recorded.toggles).toEqual([SITE]);
    expect(recorded.sent).toHaveLength(0);
    expect(recorded.refreshes).toBe(0);
  });

  it('a toggle click whose document origin is unresolvable is a logged no-op', async () => {
    const warnings = spyMenuWarnings();
    const { deps, recorded } = recordingDeps();
    try {
      // No pageUrl (an action-scoped forgery) and a malformed pageUrl both
      // must not guess a site.
      await dispatchMenuClickEvent(
        { menuItemId: CONTEXT_MENU_IDS.toggleDetectionWidget },
        { id: 4 },
        deps
      );
      await dispatchMenuClickEvent(
        { menuItemId: CONTEXT_MENU_IDS.toggleDetectionWidget, pageUrl: '%' },
        { id: 4 },
        deps
      );
      expect(recorded.toggles).toHaveLength(0);
      expect(warnings.sawWarning('could not resolve the page origin')).toBe(true);
    } finally {
      warnings.restore();
    }
  });

  it('a rejected toggle is an error-level branch, never an escaping rejection', async () => {
    const { deps, recorded } = recordingDeps();
    recorded.toggleFailure = new Error('storage write failed');
    const errors: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(String(args[0]));
    });
    try {
      await expect(
        dispatchMenuClickEvent(
          { menuItemId: CONTEXT_MENU_IDS.toggleDetectionWidget, pageUrl: `${SITE}/fdt/` },
          { id: 4 },
          deps
        )
      ).resolves.toBeUndefined();
      expect(errors.some((line) => line.includes('Toggling the detection widget failed'))).toBe(
        true
      );
    } finally {
      spy.mockRestore();
    }
  });

  it('the nowprocket entry opens the bypassed document in the click window', async () => {
    const { deps, recorded } = recordingDeps();
    await dispatchMenuClickEvent(
      { menuItemId: CONTEXT_MENU_IDS.openNowProcket, pageUrl: `${SITE}/fdt/?a=b#h` },
      { id: 4, windowId: 12 },
      deps
    );
    expect(recorded.openedUrls).toEqual([{ url: `${SITE}/fdt/?a=b&nowprocket#h`, windowId: 12 }]);
    expect(recorded.sent).toHaveLength(0);
    expect(recorded.opened).toHaveLength(0);
    expect(recorded.toggles).toHaveLength(0);
    expect(recorded.refreshes).toBe(0);
  });

  it('an already-bypassed document opens unchanged; a windowless tab defers to the browser', async () => {
    const { deps, recorded } = recordingDeps();
    await dispatchMenuClickEvent(
      { menuItemId: CONTEXT_MENU_IDS.openNowProcket, pageUrl: `${SITE}/?nowprocket=0` },
      { id: 4 },
      deps
    );
    expect(recorded.openedUrls).toEqual([{ url: `${SITE}/?nowprocket=0`, windowId: undefined }]);
  });

  it('a nowprocket click without a usable page URL opens nothing and never logs a URL', async () => {
    const { deps, recorded } = recordingDeps();
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      for (const pageUrl of [undefined, 'chrome://settings/?token=secret', '%']) {
        await dispatchMenuClickEvent(
          {
            menuItemId: CONTEXT_MENU_IDS.openNowProcket,
            ...(pageUrl === undefined ? {} : { pageUrl })
          },
          { id: 4, windowId: 1 },
          deps
        );
      }
      expect(recorded.openedUrls).toHaveLength(0);
      expect(spy).toHaveBeenCalledTimes(3);
      for (const call of spy.mock.calls) {
        expect(String(call[0])).toContain('Open ?nowprocket ignored');
        expect(call[1]).toEqual({ action: 'open-nowprocket', tabId: 4 });
      }
    } finally {
      spy.mockRestore();
    }
  });

  it('a rejected tab create is an error-level branch without the page URL', async () => {
    const { deps } = recordingDeps();
    const failure = new Error('No window with id: 12.');
    deps.openUrl = (): Promise<never> => Promise.reject(failure);
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(
        dispatchMenuClickEvent(
          { menuItemId: CONTEXT_MENU_IDS.openNowProcket, pageUrl: `${SITE}/?token=secret` },
          { id: 4, windowId: 12 },
          deps
        )
      ).resolves.toBeUndefined();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(String(spy.mock.calls[0]?.[0])).toContain('Opening the cache-bypassed page failed');
      expect(spy.mock.calls[0]?.[1]).toEqual({
        action: 'open-nowprocket',
        tabId: 4,
        cause: failure
      });
    } finally {
      spy.mockRestore();
    }
  });
  it('the nowprocket copy opens right after its source tab, which is its opener', async () => {
    const { deps, recorded } = recordingDeps();
    await dispatchMenuClickEvent(
      { menuItemId: CONTEXT_MENU_IDS.openNowProcket, pageUrl: `${SITE}/fdt/` },
      { id: 4, windowId: 12, index: 2 },
      deps
    );
    expect(recorded.placements).toEqual([{ windowId: 12, index: 3, openerTabId: 4 }]);
  });

  it('only the page URL opens: link and frame URLs under the pointer are ignored', async () => {
    const { deps, recorded } = recordingDeps();
    const info = {
      menuItemId: CONTEXT_MENU_IDS.openNowProcket,
      pageUrl: `${SITE}/page/`,
      linkUrl: `${SITE}/link/`,
      frameUrl: `${SITE}/frame/`
    };
    await dispatchMenuClickEvent(info, { id: 4, windowId: 12, url: `${SITE}/tab/` }, deps);
    expect(recorded.openedUrls).toEqual([{ url: `${SITE}/page/?nowprocket`, windowId: 12 }]);
  });

  it("a click without pageUrl (Firefox's action menu) uses the tab's URL for both page arms", async () => {
    const { deps, recorded } = recordingDeps();
    const tab = { id: 4, windowId: 12, index: 0, url: `${SITE}/fdt/?a=b` };
    await dispatchMenuClickEvent({ menuItemId: CONTEXT_MENU_IDS.openNowProcket }, tab, deps);
    await dispatchMenuClickEvent({ menuItemId: CONTEXT_MENU_IDS.toggleDetectionWidget }, tab, deps);
    expect(recorded.openedUrls).toEqual([{ url: `${SITE}/fdt/?a=b&nowprocket`, windowId: 12 }]);
    expect(recorded.toggles).toEqual([SITE]);
  });

  it('an action-menu toggle on a non-http(s) tab stores nothing and warns without the URL', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { deps, recorded } = recordingDeps();
    const urls = ['chrome://settings/?tok=s3cr3t', 'about:blank', 'moz-extension://abc/p.html'];
    try {
      for (const url of urls) {
        await dispatchMenuClickEvent(
          { menuItemId: CONTEXT_MENU_IDS.toggleDetectionWidget },
          { id: 4, url },
          deps
        );
      }
      expect(recorded.toggles).toHaveLength(0);
      expect(warn).toHaveBeenCalledTimes(urls.length);
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).toContain('could not resolve the page origin');
      for (const url of urls) expect(logged).not.toContain(url);
      expect(logged).not.toContain('s3cr3t');
    } finally {
      warn.mockRestore();
    }
  });

  it('no nowprocket log line ever carries the page URL (it can hold secrets)', async () => {
    const SECRET = 'tok-5ecr3t';
    const { deps } = recordingDeps();
    deps.openUrl = (): Promise<never> => Promise.reject(new Error('refused'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      // Rejected create (error branch) and non-http page (warn branch), with
      // the secret in the event URL and in the tab fallback URL.
      await dispatchMenuClickEvent(
        { menuItemId: CONTEXT_MENU_IDS.openNowProcket, pageUrl: `${SITE}/?token=${SECRET}` },
        { id: 4 },
        deps
      );
      await dispatchMenuClickEvent(
        { menuItemId: CONTEXT_MENU_IDS.openNowProcket },
        { id: 4, url: `chrome://settings/?token=${SECRET}` },
        deps
      );
      expect(error).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify([warn.mock.calls, error.mock.calls])).not.toContain(SECRET);
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it('the What’s new entry opens the page and touches nothing else', async () => {
    const { deps, recorded } = recordingDeps();
    await dispatchMenuClickEvent(
      { menuItemId: CONTEXT_MENU_IDS.openWhatsNew },
      { id: 6, url: 'chrome://newtab/' },
      deps
    );
    expect(recorded.whatsNewOpens).toBe(1);
    expect(recorded.sent).toHaveLength(0);
    expect(recorded.openedUrls).toHaveLength(0);
    expect(recorded.gateToggles).toBe(0);
  });

  it('a refused What’s new opening is logged as an error and resolves', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { deps, recorded } = recordingDeps();
    const failure = new Error('No window');
    recorded.whatsNewFailure = failure;
    try {
      await expect(
        dispatchMenuClickEvent({ menuItemId: CONTEXT_MENU_IDS.openWhatsNew }, { id: 6 }, deps)
      ).resolves.toBeUndefined();
      expect(error).toHaveBeenCalledWith(
        '[WPR FDT] [context-menus] Opening the What’s new page failed',
        { action: 'open-whats-new', tabId: 6, cause: failure }
      );
    } finally {
      error.mockRestore();
    }
  });

  it('the command palette entry sends its request to the clicked tab', async () => {
    const { deps, recorded } = recordingDeps();
    await dispatchMenuClickEvent(
      { menuItemId: CONTEXT_MENU_IDS.openCommandPalette, pageUrl: `${SITE}/fdt/` },
      { id: 6 },
      deps
    );
    expect(recorded.sent).toEqual([{ type: 'openCommandPalette', target: { tabId: 6 } }]);
    expect(recorded.gateToggles).toBe(0);
    expect(recorded.opened).toHaveLength(0);
  });

  it('a palette send without a receiver (gate off, no script) logs and resolves', async () => {
    const { deps } = recordingDeps();
    const failure = new Error('Could not establish connection. Receiving end does not exist.');
    deps.sendToTab = (): Promise<never> => Promise.reject(failure);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(
        dispatchMenuClickEvent({ menuItemId: CONTEXT_MENU_IDS.openCommandPalette }, { id: 6 }, deps)
      ).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(
        '[WPR FDT] [context-menus] Command palette send failed — content script absent or on-page UI off on this page',
        { action: 'open-command-palette', tabId: 6, cause: failure }
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('the gate entry flips on-page UI once and sends nothing', async () => {
    const { deps, recorded } = recordingDeps();
    await dispatchMenuClickEvent(
      { menuItemId: CONTEXT_MENU_IDS.pageUiGate, pageUrl: `${SITE}/fdt/` },
      { id: 6 },
      deps
    );
    expect(recorded.gateToggles).toBe(1);
    expect(recorded.sent).toHaveLength(0);
    expect(recorded.toggles).toHaveLength(0);
  });

  it('a failed gate write is an error-level branch, never an escaping rejection', async () => {
    const { deps, recorded } = recordingDeps();
    recorded.gateFailure = new Error('QUOTA_BYTES_PER_ITEM quota exceeded');
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(
        dispatchMenuClickEvent({ menuItemId: CONTEXT_MENU_IDS.pageUiGate }, { id: 6 }, deps)
      ).resolves.toBeUndefined();
      expect(error).toHaveBeenCalledWith('[WPR FDT] [context-menus] Switching on-page UI failed', {
        action: 'page-ui-gate',
        tabId: 6,
        cause: recorded.gateFailure
      });
    } finally {
      error.mockRestore();
    }
  });
});
