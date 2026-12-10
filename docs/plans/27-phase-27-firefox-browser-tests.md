# P27: Firefox browser-test tier (WebdriverIO, local-only)

## TLDR

- Today only Chromium has automated browser tests (Playwright). Playwright can't load Firefox extensions, so every Firefox check is manual.
- P27 adds a **second, local-only browser tier**: **WebdriverIO** standalone (`remote()`) drives **headless Firefox** (pinned release, hash-pinned download) through **geckodriver**, run by the existing **Vitest**. Never wired into CI.
- It loads the real `.output/firefox-mv2` build and reaches every surface: host pages and content scripts, extension pages, the background page (and its console), the **DevTools panel** (through a test-only Firefox helper), and the toolbar button.
- It ships 5 smoke specs. Later plans (P24.1, P25.1, P26.1) add their Firefox checks to it; the owner's manual Firefox checklists shrink to what only a human can judge (look, real gestures, AMO signing).
- Owner decisions (2026-12-10): WebdriverIO, not a home-made client; full browser control ("system access") allowed **only** in this local tier, on loopback; GTK libraries from apt (`libgtk-3-0t64`, installed). **Not implemented: implement on request.**

**Stack (latest stable, checked 2026-12-10):** `webdriverio` 10.2.0 (MIT; Node `>=24.22.1 <25` on our major), `@puppeteer/browsers` 3.3.2 (the download library WebdriverIO uses; direct dev dependency for the hash-checked install), geckodriver 0.37.1 (Mozilla's GitHub release binary, sha256-pinned), Firefox 162.0 (current release; ESR 153.9), the installed Vitest 5.0.3, pnpm 12.9.1. No change to shipped code.

## Verified facts (2026-12-10, Linux aarch64, Firefox 162 + the real build + the docker site)

Each fact was observed by a probe (session scratch; the recipes that matter are copied into this plan).

- **Install:** `webExtensionInstall({ extensionData: { type: 'path', path } })` installs the unpacked build as a temporary add-on, repeatably in one session. The path **must be absolute** (relative → `NS_ERROR_FILE_UNRECOGNIZED_PATH`).
- **Fixed extension address:** the pref `extensions.webextensions.uuids` = `JSON.stringify({ [geckoId]: uuid })` pins `moz-extension://<uuid>/`.
- **Extension pages need system access:** without it, navigating to `moz-extension://…` fails ("not allowed in this context"). With it, extension pages load and run `browser.*` code.
- **System access, official way:** `'wdio:geckodriverOptions': { allowSystemAccess: true }` → geckodriver `--allow-system-access` (0.37.1 release notes: required; the Firefox argument via capabilities is no longer supported). `moz:firefoxOptions.env.MOZ_REMOTE_ALLOW_SYSTEM_ACCESS` is refused.
- **Loopback:** geckodriver's default host in WebdriverIO is `0.0.0.0` (all interfaces). `geckodriverOptions.host: '127.0.0.1'` is honored; `--allow-hosts=localhost` is always added by `@wdio/utils`.
- **No downloads when binaries are given:** with `moz:firefoxOptions.binary` + `wdio:geckodriverOptions.binary`, WebdriverIO downloads nothing.
- **Chrome scope:** `browsingContextGetTree({ 'moz:scope': 'chrome' })` + `scriptEvaluate({ target: { context }, awaitPromise: true, expression })` run browser-internal code.
- **Background tab without moving the selected tab:** `browsingContextCreate({ type: 'tab', background: true })` + `browsingContextNavigate({ context, url, wait: 'complete' })` + `scriptEvaluate` on that context. (WebDriver `execute` runs in the current window; switching windows would select the tab.)
- **DevTools panel:** opened from chrome scope (recipe R2); it lives in the extension process with no BiDi context, so a test-only **JSWindowActor** evaluates code in it (R1, R3). The actor's files load **only from inside the Firefox install folder** (from outside, the query timed out). `browser.extension.getViews()` does not list the panel.
- **Background console:** BiDi `log.entryAdded` reports page and content-script logs, **not** extension pages or the background page. The actor child in any extension page reads the extension process's console events (`nsIConsoleAPIStorage.getEvents()`), including the background's start logs (`… @background.js`).
- **Toolbar button:** widget id `_f6991cc9-09e3-43d0-a6dd-4aae5f676452_-browser-action` (Firefox's `makeWidgetId`: lowercase, every char outside `[a-z0-9_-]` → `_`, suffix `-browser-action`). On a fresh profile it always sits in the unified-extensions panel (no node in the document). `CustomizableUI.addWidgetToArea(id, CustomizableUI.AREA_NAVBAR)` then `.click()` on its `toolbarbutton` (`…-BAP`) fired the action: the command palette opened on `/fdt/` (R4). `resource:///modules/CustomizableUI.sys.mjs` doesn't load in 162; use the window's `CustomizableUI` global.
- **Blocked hosts:** pref `network.dns.localDomains` = the hosts of `tests/e2e/helpers/blocked-hosts.ts` makes background fetches to them fail fast; a control host still answers. `blocked-hosts.ts` is already Playwright-free.
- **Downloads and hashes:** `@puppeteer/browsers` resolves `stable_162.0` (plain `162.0` fails on `linux_arm`) from `archive.mozilla.org/pub/firefox/releases/`; `install({ expectedHash })` takes lowercase hex sha256 and rejects a mismatching **download** (staged file deleted). It does **not** check an archive already in its cache, nor an existing install folder (`install.js`: "Using existing archive").
- **pnpm:** under pnpm 12.9.1, `webdriverio` pulls `geckodriver@8.0.0` + `edgedriver@8.0.0`, whose postinstall scripts (unverified driver downloads) make `pnpm add`/`pnpm install --frozen-lockfile` exit 1 (`ERR_PNPM_IGNORED_BUILDS`). `allowBuilds: { edgedriver: false, geckodriver: false }` in `pnpm-workspace.yaml` → install passes.
- **Firefox writes into `$HOME`:** without `-profile`, a headless run creates `~/.config/mozilla/firefox/profiles.ini` + profiles; with `-no-remote -profile <tmp>` it still creates `~/Downloads` (and, per the audit, `~/.config/mozilla/firefox/{Crash Reports,Pending Pings}`).
- **Repo:** the root Vitest excludes `tests/e2e/**` (`vitest.config.ts`) but runs `scripts/**/*.test.ts`; Playwright runs only `tests/e2e/suites/**/*.spec.ts` (+ `capture/`); `**/test-results/**` is git-ignored, ESLint-ignored and in `SOURCES_ZIP_EXCLUDES`; dot paths (`.cache/`, the stamps) are left out of the sources zip by WXT, and `SOURCES_ZIP_EXCLUDES` is pinned by an exact-list test (`wxt.config.test.ts`); ESLint does **not** ignore `.cache/`; `readSiteEnv` in `tests/e2e/helpers/site.ts` (imports Playwright) is unexported; the ready marker `/fdt-state/bootstrap-ready.txt` is declared only in `playwright.config.ts`; `site-baseline-setup.ts` touches Playwright only through `SITE_URL`; `scripts/build-stamp.ts`'s main guard compares only `argv[1]`, so a target argument is additive; `engines.node` is `>=24.20.0`; `xz` and `tar` exist on this machine.

**Unverified (owned by a phase):** pointing Firefox's `HOME` at a cache folder through geckodriver's process environment (P27B.1); the floor build (150) with geckodriver 0.37.1 + BiDi install + system access (P27.1); the suite's run time (P27.1); x86_64 (only the table row); running both browser tiers at once against the shared docker site (P27.1 notes it; default: don't).

## P27.0 — Owner gate (answered 2026-12-10)

- [x] Client: WebdriverIO. System access: this tier only, loopback. Libraries: apt `libgtk-3-0t64`.
- [x] Versions (owner-confirmed 2026-12-10): 162.0 pinned by default; `FF_E2E_VERSION=150.0` (the floor) pinned too. Any other version needs `FF_E2E_SHA256=<hex>` (weaker: the user vouches for the hash).
- [x] `engines.node` raised to `>=24.22.1`, WebdriverIO's floor on major 24 (owner-confirmed 2026-12-10; `.nvmrc` and CI stay on 24).
- [x] No screen-capture check in the smoke suite: the build has no `activeTab` yet; the toolbar spec checks the command palette, and the capture check lands with P26E.1 (owner-confirmed 2026-12-10).

## Design

- **Where things live:**
  - `scripts/firefox-e2e/` — pure, unit-tested code run by the root Vitest: `install-table.ts` (pins), `install.ts` (the install script), `widget-id.ts`, and their `*.test.ts`.
  - `tests/e2e/firefox/` — the tier (inside the root runner's `tests/e2e/**` exclude, outside Playwright's match): `vitest.config.ts`, `setup.ts`, `helpers/`, `gecko-helper/` (the actor, `*.sys.mjs`), `suites/*.ff.ts`, `README.md`. Failure screenshots go to `tests/e2e/firefox/test-results/` (already ignored everywhere).
  - `.cache/firefox-e2e/` — Firefox, geckodriver, `install.json`, and `home/` (Firefox's `HOME`). Git-ignored; added to ESLint's ignores (`.cache/**`).
- **Commands:** `pnpm test:e2e:firefox` = `vitest run --config tests/e2e/firefox/vitest.config.ts`; `pnpm firefox:e2e:install` = `node scripts/firefox-e2e/install.ts`. `E2E_HEADED=1` drops `-headless`. `E2E_BUILD_STRICT=1` (fail instead of rebuilding a stale build) and `E2E_INSTALL_STRICT=1` (fail instead of installing).
- **Security:** system access = full control of the test browser, so: geckodriver on `127.0.0.1` (+ `allow-hosts=localhost`); a fresh temporary profile per session; Firefox's `HOME` inside `.cache/firefox-e2e/home/`; refuses to start when `CI` is set; no workflow references the command.
- **Errors:** helpers throw `[WPR FDT e2e:firefox] <operation>: <input>: <cause>`; a missing install, library, build or site fails **setup** once, with its fix, before any spec runs.

### Recipes (verified on Firefox 162; the implementer copies these shapes)

- **R1 — Register the actor** (chrome scope, once per session; `NotSupportedError` on a second call = already registered):
  ```js
  Services.io
    .getProtocolHandler('resource')
    .QueryInterface(Ci.nsIResProtocolHandler)
    .setSubstitution(
      'fdte2e',
      Services.io.newFileURI(new FileUtils.File(INSTALL_DIR + '/fdt-e2e-helper'))
    );
  ChromeUtils.registerWindowActor('FdtE2e', {
    parent: { esModuleURI: 'resource://fdte2e/FdtE2eParent.sys.mjs' },
    child: { esModuleURI: 'resource://fdte2e/FdtE2eChild.sys.mjs' },
    matches: ['moz-extension://*/*'],
    allFrames: true
  });
  ```
- **R2 — Open the panel** (chrome scope):
  ```js
  const { require } = ChromeUtils.importESModule(
    'resource://devtools/shared/loader/Loader.sys.mjs'
  );
  const { gDevTools } = require('devtools/client/framework/devtools');
  const toolbox = await gDevTools.showToolboxForTab(gBrowser.selectedTab, { toolId: 'webconsole' });
  const tools = toolbox.getAdditionalTools(); // re-read every 100 ms until non-empty (≤ 5 s)
  await toolbox.selectTool(tools[0].id);
  const browserEl = toolbox.doc
    .getElementById('toolbox-panel-iframe-' + toolbox.currentToolId)
    .contentDocument.getElementById('webext-panels-browser');
  const actor = browserEl.browsingContext.currentWindowGlobal.getActor('FdtE2e');
  ```
- **R3 — Actor files.** Parent: `export class FdtE2eParent extends JSWindowActorParent {}`. Child: `receiveMessage(msg)` handles two names, anything else → `null`:
  - `eval`: `const sb = Cu.Sandbox(win, { sandboxPrototype: win, wantXrays: false, sameZoneAs: win })`, `await Cu.evalInSandbox('(async () => { ' + msg.data.body + ' })()', sb)` → `{ ok: true, value: JSON.stringify(v) }`, a throw → `{ ok: false, error: String(e) }`;
  - `console`: `Cc['@mozilla.org/consoleAPI-storage;1'].getService(Ci.nsIConsoleAPIStorage).getEvents()` mapped to `{ level, text, filename }`.
  - Callers: `await actor.sendQuery('eval', { body })`, raced against a 10 s timeout.
- **R4 — Toolbar click** (chrome scope): `const id = widgetId(geckoId)`; `CustomizableUI.addWidgetToArea(id, CustomizableUI.AREA_NAVBAR)`; `document.getElementById(id).querySelector('toolbarbutton').click()`.

## P27A — Dependencies + pinned install

Deps: P27.0. Parallel: P27B.1. Size: s. Difficulty: medium. **Goal:** one command puts a hash-pinned Firefox and geckodriver in `.cache/firefox-e2e/`, reused until a pin changes. **Done when:** `pnpm install --frozen-lockfile` green; unit tests pass; fresh install, cached re-run and a wrong-hash download behave as below.

- [ ] Dev dependencies, exact pins: `webdriverio@10.2.0`, `@puppeteer/browsers@3.3.2`. In the same change:
  - `pnpm-workspace.yaml`: `allowBuilds: { edgedriver: false, geckodriver: false }` (deny: their postinstalls fetch unverified drivers; the tier pins its own);
  - `package.json` `engines.node` → `>=24.22.1` (WebdriverIO's floor on major 24);
  - run `pnpm audit`; record the result in the commit (8 moderate advisories under npm in `css-what` + a nested `minimatch`; dev-only, never bundled);
  - AGENTS.md: the two dependencies, the engines floor, the `allowBuilds` reason.
- [ ] `scripts/firefox-e2e/install-table.ts` — the one declaring site of the pins:
  - Firefox: `{ '162.0': { 'linux-aarch64': '33ba86ddbf361fcc55e63dc4133370de2ed2a46d51f7d87bd753936aa54d03ff', 'linux-x86_64': '3cd015b2a42a2ae679680bfc711c3fcc1e18efc76c0c1a91e3a020b5a1747c03' }, '150.0': { 'linux-aarch64': '9e6e2974ddfa840544caf26efda765c4988931bf2ada85c6b107500cd916cee7', 'linux-x86_64': '2ff987e94bfa6ed51f53d6b4baa7f0f8ec3fc26c4c47bd9f86c70d11aa0fbd60' } }` (from Mozilla's `SHA256SUMS`, `linux-<arch>/en-US/firefox-<v>.tar.xz`); default `162.0`.
  - geckodriver `0.37.1`: `geckodriver-v0.37.1-linux-aarch64.tar.gz` → `8fd90b951422fbad5b56539fb344dff66eb3f986d615d8d6fde9f1f62dad610c`; `geckodriver-v0.37.1-linux64.tar.gz` → `e815130ea95983e162ae91843b48d3a3ce991735635fce83a647afde21e09f7e` (GitHub release digests).
  - `platformKey(process.platform, process.arch)`: `linux`+`arm64` / `linux`+`x64`; anything else throws naming it.
- [ ] `scripts/firefox-e2e/install.ts` (Node's native TS, `main` guarded like `build-stamp.ts`):
  1. version = `FF_E2E_VERSION` or the default; hash = the table's, else `FF_E2E_SHA256`, else throw ("unpinned Firefox <v>: add it to the table or pass FF_E2E_SHA256");
  2. **Firefox:** delete any cached archive `<cacheDir>/firefox/stable_<v>-*` first (the library skips the hash check for a cached archive), then `install({ browser: 'firefox', buildId: 'stable_<v>', cacheDir, unpack: true, expectedHash })`;
  3. **geckodriver:** download the tarball to a temp file, sha256 it (`node:crypto`), compare with the pin, then `tar -xzf` into `.cache/firefox-e2e/geckodriver-<v>/` and `chmod 0o755`; a mismatch deletes the temp file and throws with expected vs actual;
  4. copy `tests/e2e/firefox/gecko-helper/*.sys.mjs` into `<firefox install>/fdt-e2e-helper/` (every run, so edits apply);
  5. **library check** (only when step 2 or 3 ran): `HOME=<tmp> firefox --headless -no-remote -profile <tmp>/p --screenshot <tmp>/s.png about:blank`, then delete `<tmp>`; failure → "Firefox can't start: `sudo apt install libgtk-3-0t64 xz-utils`" + the first stderr lines;
  6. write `.cache/firefox-e2e/install.json` (`{ firefox, firefoxSha256, geckodriver, platform, firefoxPath, geckodriverPath, helperDir }`); a record matching version + hash with both binaries present = skip steps 2, 3 and 5.
- [ ] Unit tests (`scripts/firefox-e2e/*.test.ts`; network, `install()`, `tar`, spawn injected):
  - platform mapping + unsupported platform;
  - default, pinned floor, unpinned without/with `FF_E2E_SHA256`;
  - the cached archive deleted before `install()`;
  - geckodriver hash mismatch → throws, temp file gone;
  - record reuse vs a version or hash change;
  - library-check failure message;
  - `widgetId('{f6991cc9-…}')` = `_f6991cc9-09e3-43d0-a6dd-4aae5f676452_-browser-action` (in `widget-id.ts`, used by P27B.1).

## P27B — Harness

### P27B.1 — Session, extension, panel, toolbar helpers

Deps: P27.0. Parallel: P27A, P27B.3. Size: s–m. Difficulty: medium-high. **Goal:** a spec gets a Firefox with the extension installed and a typed way into each surface. **Done when:** a throwaway check passes once: `openFirefox` → `installBuild` → `openPanel` → `inPanel` returns the Detections heading on `/fdt/` → `clickToolbarButton` opens the palette.

- [ ] `helpers/session.ts` — `openFirefox()`:
  - reads `install.json`; throws (with `pnpm firefox:e2e:install`) when missing;
  - `remote({ logLevel: 'warn', capabilities: { browserName: 'firefox', 'moz:firefoxOptions': { binary, args: E2E_HEADED ? [] : ['-headless'], prefs }, 'wdio:geckodriverOptions': { binary, allowSystemAccess: true, host: '127.0.0.1' } } })`;
  - prefs: `extensions.webextensions.uuids` (Gecko id → the fixed test UUID `E2E_EXTENSION_UUID` declared here), `devtools.toolbox.host: 'bottom'`, `network.dns.localDomains` (P27B.3);
  - Firefox's `HOME`: set `process.env.HOME` to `.cache/firefox-e2e/home/` for the geckodriver process before `remote()` (restored after); verify Firefox inherits it (nothing new under the real `~/.config/mozilla`). If it doesn't, document the leftovers in the README instead;
  - throws when `process.env.CI` is set;
  - `closeFirefox(b)`: `deleteSession()` in `afterAll`, always.
- [ ] `helpers/extension.ts`:
  - `installBuild(b)`: `webExtensionInstall({ extensionData: { type: 'path', path: <absolute repo root>/.output/firefox-mv2 } })`; asserts the id equals `FIREFOX_ADDON_ID` imported from `wxt.config.ts`;
  - `extensionUrl(path)`;
  - `inExtensionPage(b, path, fn)`: background tab via `browsingContextCreate({ type: 'tab', background: true })` + navigate + `scriptEvaluate` (the selected tab never changes); closes the tab after. The background page is reached from there with `browser.runtime.getBackgroundPage()`.
  - Tab id of the page under test: `browser.tabs.query({ active: true, currentWindow: true })` (match patterns ignore ports, so a URL query with `:8493` finds nothing).
- [ ] `helpers/devtools-panel.ts`: `openPanel(b)` (R1 once + R2; "panel not registered" after 5 s), `inPanel(b, body)` (R3 `eval`), `extensionConsole(b)` (R3 `console`, through the panel or any extension page's actor).
- [ ] `helpers/toolbar.ts`: `clickToolbarButton(b)` (R4).
- [ ] `gecko-helper/FdtE2eParent.sys.mjs` + `FdtE2eChild.sys.mjs` (R3). Test-only: no build reads this folder. Plain `.mjs` lint applies (`no-undef` is off there); no override needed.

### P27B.2 — Setup gates

Deps: P27A, P27B.1. Size: s. Difficulty: medium. **Goal:** a run never uses a missing install, a stale build or a down site. **Done when:** each refusal seen once by hand, its message pasted into the PR description (the README lands in P27D).

- [ ] `tests/e2e/firefox/vitest.config.ts`: `defineConfig({ test: { root: <repo root>, include: ['tests/e2e/firefox/suites/**/*.ff.ts'], environment: 'node', fileParallelism: false, testTimeout: 60_000, hookTimeout: 120_000, globalSetup: ['tests/e2e/firefox/setup.ts'] } })` — standalone (doesn't extend the root config: no happy-dom, no coverage).
- [ ] `setup.ts`, in order:
  1. **CI guard.**
  2. **Install gate:** `install.json` missing or not matching the requested version → run `install.ts`, or fail under `E2E_INSTALL_STRICT=1`.
  3. **Build gate:** `scripts/build-stamp.ts` takes an optional target (`chrome-mv3` default → `tests/e2e/.build-stamp.json`, `firefox-mv2` → `tests/e2e/.build-stamp-firefox.json`); `build:firefox` becomes `wxt build -b firefox && node scripts/build-stamp.ts firefox-mv2`. Stale → `pnpm build:firefox`, or fail under `E2E_BUILD_STRICT=1`. Add the new stamp to `.gitignore` **in this phase** (dot path: already outside the sources zip). Extend `build-stamp.test.ts` for the target; Chromium behavior unchanged.
  4. **Site gate:** never boots docker (the user runs `docker/scripts/up.sh`). Move `readSiteEnv` (exported), `SITE_URL`, `SITE_ORIGIN` and the ready-marker path (`/fdt-state/bootstrap-ready.txt`, today only in `playwright.config.ts`) into `tests/e2e/helpers/site-env.ts`; `site.ts`, `playwright.config.ts` and `site-baseline-setup.ts` import it from there. The Firefox setup fetches the marker (down → "start the site: `docker/scripts/up.sh`"), then runs `site-baseline-setup.ts`'s default export. `pnpm test:e2e` still passes.

### P27B.3 — Blocked hosts

Deps: P27.0. Parallel: P27A, P27B.1. Size: xs. Difficulty: low. **Goal:** no run reaches the live exclusion-list endpoint or the RUCSS service (as in the Chromium tier). **Done when:** the boot spec (P27C) asserts it.

- [ ] Export the pref value from `helpers/session.ts`: `network.dns.localDomains` = the hosts in `tests/e2e/helpers/blocked-hosts.ts` joined by `,` (imported; one declaring site). The known-conflicts endpoint stays live, as in Chromium.

## P27C — Smoke suite

Deps: P27B.1–B.3. Size: s. Difficulty: medium. **Goal:** five specs prove each surface works on Firefox. **Done when:** all green twice in a row headless; each spec < 30 s.

- [ ] `boot.ff.ts`: the install id; `manifest_version === 2`; the background page answers; `extensionConsole` holds no `error`-level `[WPR FDT]` event with a `filename` ending `/background.js`; a background fetch to each blocked host fails fast.
- [ ] `detection-strip.ff.ts`: `/fdt/` → `wpr-fdt-detection-widget` (open shadow root) shows WP Rocket detected.
- [ ] `devtools-panel.ff.ts`: `/fdt/` → `openPanel` → Detections heading, WP Rocket detected, `inspectedWindow.tabId` equals the page's tab id.
- [ ] `options-appearance.ff.ts`: options page (background tab) → Appearance Dark → stored value + `<html data-theme>` update without reload; restore the original afterwards.
- [ ] `toolbar-palette.ff.ts`: `/fdt/` → `clickToolbarButton` → `wpr-fdt-command-palette` open with its combobox; Escape closes it.
- [ ] Assertions read state, never pixels; on failure save a screenshot to `tests/e2e/firefox/test-results/<spec>.png`.
- [ ] Specs never change site settings; don't run both browser tiers at once (the Chromium matrix suites write site settings).

## P27D — Docs

Deps: P27C. Size: xs. Difficulty: low. **Goal:** anyone can run the tier from the docs. **Done when:** docs merged; `pnpm compile && pnpm lint && pnpm format:check && pnpm test` green.

- [ ] `tests/e2e/firefox/README.md`: what runs; prerequisites (`sudo apt install libgtk-3-0t64 xz-utils`, the docker site up, `pnpm build:firefox`); commands and env; how to bump pins (version + both hashes from `SHA256SUMS`, geckodriver digests from the release API, `stable_<v>` build id); the security note; recipes R1–R4 by reference to the helpers; what still needs a human.
- [ ] `tests/e2e/README.md`: one line linking the Firefox tier.
- [ ] AGENTS.md: the Tests row (Firefox tier, local-only, never CI), Commands (`test:e2e:firefox`, `firefox:e2e:install`), the Repository structure line for `tests/e2e/` (+ `firefox/`) and `scripts/firefox-e2e/`.
- [ ] [Firefox parity](./17-firefox-runtime-parity.md): an "automated from here" note.

## P27.1 — Acceptance

Deps: P27D. Size: xs. Difficulty: low. **Goal:** the tier is reliable on this machine. **Done when:** results recorded in the README.

- [ ] Empty `.cache/firefox-e2e/` → `pnpm test:e2e:firefox` installs, builds and passes; the second run reuses everything; record both times.
- [ ] 5 consecutive green runs (flake check).
- [ ] `FF_E2E_VERSION=150.0` once: record pass/fail per spec (a floor-only failure is a Firefox-parity finding, not a harness bug).
- [ ] Each refusal once: `E2E_BUILD_STRICT=1` on a stale build, `E2E_INSTALL_STRICT=1` without an install, site down, `CI=1`.
- [ ] A run killed mid-spec: record any leftover Firefox/geckodriver processes or temp profiles, and add the cleanup to the README only if there are some.
- [ ] Condense into a completed record ([Maintenance](./README.md#maintenance)).

## What later plans gain

P24.1, P25.1, P26.1: their Firefox items become `*.ff.ts` specs here (UA seam + DNR rule, reuse test, compare, Side by Side modes, Difference blend pixels, `captureVisibleTab` after a toolbar click once P26E.1 adds `activeTab`). The owner checklist keeps the look, real gestures and AMO signing.

## Order and parallelism

`(A ∥ B.1 ∥ B.3) → B.2 → C → D → P27.1`. Depends on no open plan.

## Risks

| Risk                                          | Mitigation                                                                                                                  |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| System access = full browser control          | Loopback-bound geckodriver + `allow-hosts=localhost`; temp profile; refuses `CI`; local-only by rule                        |
| Tampered or corrupt Firefox/geckodriver       | Both hashes pinned in the repo (not read from the download server); cached archives deleted before install; mismatch throws |
| Driver postinstalls fetch unverified binaries | `allowBuilds` denies them; the tier uses its own pinned geckodriver                                                         |
| Firefox internals used by R1–R4 change        | Kept in two helpers + one actor; failures name the step; a pin moves only with a green run                                  |
| Tests touch the user's Firefox/home           | Own `HOME` under `.cache/firefox-e2e/`, temp profiles, never the user's Firefox                                             |
| Shared helpers drift between tiers            | `site-env.ts`, `blocked-hosts.ts`, `FIREFOX_ADDON_ID` imported by both tiers: one declaring site each                       |
| Chromium tier, unit gate or CI affected       | Separate folder/config/command; additive build-stamp target with tests; `pnpm test:e2e` re-run in P27B.2; CI untouched      |
| Engines floor raised                          | `>=24.22.1` stays on the `.nvmrc` major; CI's setup-node resolves the latest 24.x                                           |
| Flaky timing                                  | Bounded waits on state, never sleeps as assertions; 5-run flake check                                                       |
