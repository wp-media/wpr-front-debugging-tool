# P24: Cache checks — desktop and mobile copies (issue #2) + cache reuse test

## TLDR

Two support questions about WP Rocket's page cache, answered on Detections in one **Cache checks** block (target **3.1.0**):

1. **"Which copy is this, and how old are the desktop and mobile copies?"** ([issue #2](https://github.com/wp-media/wpr-front-debugging-tool/issues/2))
   - **P24A** names the copy already shown ("Desktop copy" / "Mobile copy" / "No separate mobile copy declared") from the generator meta's device token, with no requests.
   - **P24B–D:** **Check both copies** requests the page twice without cookies, as a desktop visitor and as a phone (UA set by a seconds-long DNR session rule scoped to the extension's own request). It shows each copy's timestamp, age and the "this tab" marker.
2. **"Is the cache actually reused, or lost on every visit?"** (P24E, owner 2026-12-10)
   - **Test cache reuse** requests the page up to 4 times, 3 s apart, without cookies, and compares the cache timestamps. It never reloads the tab and runs no page scripts.
   - It stops after 2 loads when neither has a timestamp, and says why.
   - The verdict is one of: **Reused**, **Cache doesn't survive between visits**, **Rendered every time, never kept**, **Rebuilt once**, **Inconsistent answers**, **Host cache answers**, **Not handled by WP Rocket** or **Couldn't test**.

**No cookies, said up front:** both checks ask as a logged-out first-time visitor. The block says so before any click, and louder when the user is logged in, since their own session isn't used.

Both checks are **manual only**: they cost real requests to customer sites and can make WP Rocket render or store a copy. No new permission, no new dependency. Firefox gets the same code paths (per-browser seams, runtime self-checks); the owner verifies them at the end (P24.1).

Status: **owner gate answered 2026-12-10** (all recommendations accepted). Ready to implement.

**Stack:** the installed one (WXT ^0.21.5, Solid ^1.9.20, TS ^5.9.3 strict, `@webext-core/messaging` ^4.0.2, Vitest 5.0.3, Playwright ^1.65.1); DNR session rules via the shipped `declarativeNetRequestWithHostAccess`.

## Verified facts (2026-12-10)

Evidence base: WP Rocket 3.24.1 source (`docker/wpr/wpr-rocket.zip`), a throwaway Chromium 159 probe extension, curl on the docker site, two independent audits.

**Stamp and footer:**

- `cached@<time()>` is written **only into the stored file** (`inc/classes/Buffer/class-cache.php:361-386`).
- WP Rocket appends the **stampless** footer whenever it doesn't write a file:
  - the render that creates the copy;
  - **every** render on hosts that disable file generation through `do_rocket_generate_caching_files` (Kinsta, WP Engine, SiteGround, Pressable, Savvii, SpinUpWP, Dreampress, Flywheel, Presslabs, WordPress.com — `inc/ThirdParty/Hostings/*`, `inc/3rd-party/hosting/*`);
  - invalid URLs;
  - unverified logged-in requests (`class-cache.php:331-354`).
- So a stampless footer never proves "created now". The repo's `uncertain-signature` state (`lib/detection/cache-context.ts`) already refuses that claim.
- WP Rocket answers `If-Modified-Since` (`class-cache.php:516-519`): a revalidating reload can get a 304 for an unchanged file.

**Separate mobile copy:**

- `index-mobile…html` exists only with `cache_mobile` **and** `do_caching_mobile_files`. The UA picks the file in `advanced-cache.php` (MobileDetect: phone = `isMobile && !isTablet`). Tablets get the desktop file by default.
- File names also vary with `-https`, `-webp` (from the request `Accept` when `cache_webp` is on, `class-cache.php:777-800`) and dynamic-cookie suffixes.
- With separate files on, no `.htaccess` rewrite is written: PHP serves every copy.
- With `cache_mobile` off, phones get a live render with no footer.

**Device token:**

- The meta's `wpr_mobile`/`wpr_desktop` token (`inc/Engine/Support/Meta.php:121-123`) follows `do_caching_mobile_files` **only**, never `cache_mobile`. It names the **generating** request's device; tablets count as mobile.
  - `wpr_desktop` proves the desktop file.
  - `wpr_mobile` = the mobile file, or a desktop file first rendered by a tablet.
  - **No token** = separate files off: one shared copy, **or** mobile not cached at all.
- `mobileCacheVariant` returns `null` for no token, both tokens and a degraded declaration (`lib/detection/detect-optimizations.ts:366-374`). Labels must read `FeatureMetaEvidence`.

**Request mechanics:**

- WP Rocket sends no `Vary: User-Agent`.
- `fetch()` from the Chromium service worker **silently drops** a `User-Agent` header.
- A session DNR rule does apply to the extension's own fetch: `{ urlFilter: '|<exact href>|', tabIds: [-1], initiatorDomains: [<extension host>], resourceTypes: ['xmlhttprequest'], action: modifyHeaders set user-agent }`. Another initiator does not match.
  - Chromium's extension host = `runtime.id`. Firefox's `moz-extension://` host is a per-install UUID: derive it from `new URL(runtime.getURL('')).host`.
- `redirect: 'manual'` gives an `opaqueredirect` response: status 0, no headers.
- `cache: 'no-store'` adds `Pragma`/`Cache-Control: no-cache` (WP Rocket ignores them). `cache: 'default'` is wrong: the HTTP cache key ignores the UA.

**Docker site:**

- `/fdt/` desktop → `wpr_desktop` + `cached@1796230963`; phone → `wpr_mobile` + `cached@1796231117` (each = its file's mtime).
- HEAD on a missing copy created nothing.
- A phone GET on `/hello-world/` created `index-mobile.html`; the next GET carried a stamp.
- `?fdt-no-store=1` = rendered on every request, never stored.

**Repo facts:**

- Parsers take a `Document` (`detectWpr`, `parseFeatureMeta`) or build one (`parsePage(html)`). The Chromium MV3 service worker has no `DOMParser`; the panel has one but imports none of these today, so they load on first use.
- `utils/read-capped-text.ts` is unfit here: fatal UTF-8, and it drops the tail, where the footer is.
- No `nowprocket` strip helper exists (`isCacheBypassUrl` only detects; SBS's strip re-serializes the query).
- `FdtData` has no page URL (the hub reads `documentUrl`) and no logged-in fact. The `wordpress_logged_in_*` cookie is HttpOnly, so it is invisible to `cookies.names`.
- Device simulation uses session rule `id == tabId`; neither browser reuses tab ids.
- Today's cache surfaces all read one copy table (`lib/detection/cache-context.ts`):
  - the Page cache tile (`overview-tiles.tsx`/`overview.ts`, a `StatTile`, ~130 px wide at a 320 px panel);
  - the Cached card;
  - the top-bar pill;
  - the strip chip;
  - the reports (`describe.ts`, `support-report.ts`).
- The DNR permission comment (`wxt.config.ts`) and `store/listing.md` justification rows mention only Side by Side's mobile comparison.

**Unverified, by design (P24.1):**

- DNR on own requests in Chrome 145–158; the token self-check catches a failure.
- Firefox 150–161: the mechanics below were verified on **Firefox 162** only (audit 2026-12-10): a DNR session rule with the moz-extension host sets the UA of the background page's own fetch; `fetch` honors a `User-Agent` header; the extension's `fetch` reads `Date` and the layer headers.
- Real CDNs.

## P24.0 — Owner gate (answered 2026-12-10)

- [x] **Q0** Reverse the T8 drop (P14.5, 2026-11-09): **yes**. Write the dated revision line in [P14.5](./15b-phase-14-5-coverage-and-tooling.md) and master §4 in P24A.1's commit.
- [x] **Q1** Trigger: **on demand only** (both checks).
- [x] **Q2** Missing copy: a plain GET may render/store it; the outcome never claims more than the stamp proves.
- [x] **Q3** `nowprocket` in the tab URL: **strip it**, check the cached URL.
- [x] **Q4** **Phone + desktop only.**
- [x] **Q5** No change to `FIREFOX_DATA_COLLECTION` or the privacy fields/policy. P24C updates the DNR + host-permission justification text.
- [x] **Q6** Release: **3.1.0**.
- [x] **Q7** Cache reuse test: **manual**, up to 4 loads, stop after 2 without a timestamp (owner idea, refined in P24E).
- [x] **Firefox:** same features and correct per-browser code; the owner tests at the end (P24.1).

## Design

### Words (W-1)

| Concept            | Word                                                                                      |
| ------------------ | ----------------------------------------------------------------------------------------- |
| Block              | **Cache checks**                                                                          |
| Devices            | **Desktop copy** · **Mobile copy**                                                        |
| Token absent       | **No separate mobile copy declared**                                                      |
| The tab's own copy | **this tab**                                                                              |
| Actions            | **Check both copies** · **Test cache reuse** · **Check again** · **Run again** · **Stop** |
| Cookie notice      | see [Cookie notice](#cookie-notice)                                                       |

### Placement

- **P24A:** the Page cache tile's stamp line gains its device word: "Desktop copy generated <stamp>".
  - Cached card, top-bar pill and strip chip change **only their tooltips**.
  - No second pill (UX-D8, L-1). No tool on the strip (SB-D9).
- **Cache checks block:** full width under the overview tile grid. It shows when WP Rocket is detected on an http(s) page; the tile grid is unchanged.
  - Two sub-blocks, each a few calm rows (T-3): **Copies** (P24D) and **Reuse** (P24E.3).
  - At compact widths every row stacks: label + marker, then stamp · age (L-3/L-4).
- **Support report + Copy report:** a "Cache copies" line and a "Cache reuse" line, each only after its check ran.

### Cookie notice

Both checks send requests **without cookies** (`credentials: 'omit'`), so the user's login and any other session on the site (cart, consent, preview) are not used. The user must know this before the first click and when reading a result:

- **Always:** one muted line under the block title, visible without hovering: "Both checks ask as a logged-out first-time visitor: no cookies, so your login and other sessions on this site aren't used."
- **When `FdtData.loggedIn === true`** (P24B.1): that line becomes a warn-tone notice (UX-D7): "You're logged in, but these checks run logged out. They show what visitors get, not the page you see."
- **Every result** (Copies tail, reuse verdict, report lines) ends with "as a logged-out visitor (no cookies)".
- Button tooltips repeat "without cookies" (P24D, P24E.3).

### Copies states (S-1; tones UX-D7)

| Situation                         | Copies rows                                                                                                                                                                                                  |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Idle, token names the served copy | Served device row: stamp · age · **this tab**. Other device row: **Check both copies**                                                                                                                       |
| Idle, no token                    | "This tab's copy" stamp · "No separate mobile copy declared" + button (the check settles shared vs mobile-not-cached)                                                                                        |
| Idle, no generator meta           | "This tab's copy" stamp + button                                                                                                                                                                             |
| Checking                          | Button busy (real wait, M-5); rows "Checking…"                                                                                                                                                               |
| Busy (another check running)      | "Another check is running" + Retry                                                                                                                                                                           |
| Result                            | One row per device with its outcome (P24B.3). Delta "3 min newer" when > 60 s. **this tab** on the matching row, else "This tab got another copy (cookies, login or a newer render)". Tail + **Check again** |
| Page changed since the click      | Result dropped; idle                                                                                                                                                                                         |
| Non-http                          | Block hidden                                                                                                                                                                                                 |

Absolute UTC stays primary (support pastes stamps); relative age secondary; `text-2xs`, mono stamps (T-1/T-2); no new motion (M-3).

### Lifetime

- Results are kept in panel state keyed by the **checked URL**, shown while the panel's `FdtData.pageUrl` (P24B.1) equals it: same-URL refreshes and reloads keep them (S-2).
- Another URL drops them; panel close drops them; never persisted.

## P24A — Served-copy label (no network)

### P24A.1 — Label helper + reports

Deps: —. Parallel: P24B. Size: xs. Difficulty: low. **Goal:** one declaring site for the served-copy words. **Done when:** helper + reports tested; T8 revision lines written.

- [ ] `servedCopyLabel(meta: FeatureMetaEvidence): ServedCopyLabel` beside `cacheCopy` in `lib/detection/cache-context.ts`. Returns `{ kind: 'desktop' | 'mobile' | 'not-declared' | 'unknown'; caveat?: string }`:
  - `wpr_desktop` alone → `desktop`;
  - `wpr_mobile` alone → `mobile`, caveat "A tablet visit can also label the desktop copy this way";
  - meta present, no token → `not-declared`;
  - both tokens, degraded meta or meta absent → `unknown`.
  - Tokens are imported from `lib/wp-rocket/constants.ts`. Confirm the caveat against the WP Rocket KB (W-1/UX-D12).
- [ ] `describe.ts` + `support-report.ts`: "Cached, generated X (desktop copy)"; `unknown` adds nothing.
- [ ] Docs: the T8 reversal lines (P24.0 Q0).
- [ ] Unit tests: every input case; report strings.

### P24A.2 — Panel surfaces

Deps: P24A.1. Parallel: P24A.3, P24B. Size: s. Difficulty: low. **Goal:** the panel names the served copy. **Done when:** tile line + card/top-bar tooltips tested; §D receipts.

- [ ] Tile line "Desktop copy generated <stamp>"; tooltips on the Cached card and the top-bar pill. Chip and pill **texts** unchanged.
- [ ] Tests: extend tile/card/top-bar tests; e2e (docker `/fdt/`): "Desktop copy".
- [ ] §D: D-1 320/760/1100 both palettes, D-6; panel start row measured.

### P24A.3 — Strip tooltip

Deps: P24A.1. Parallel: P24A.2. Size: xs. Difficulty: low. **Goal:** the strip names the copy. **Done when:** strip test + isolated budget (raw + gzip) green.

- [ ] `strip-state.ts` tooltip via `servedCopyLabel`; chip text unchanged.

## P24B — Shared facts + pure probe core

### P24B.1 — `pageUrl`, `loggedIn`, `delivery` in `FdtData`

Deps: —. Parallel: P24A, P24B.2, P24B.3. Size: xs–s. Difficulty: low. Also consumed by [P25](./25-phase-25-compare.md). **Goal:** each load knows its served URL, whether the visitor is logged in, and how the HTML was delivered. **Done when:** additive fields validated, redacted on export, tested.

- [ ] Additive `FdtData.pageUrl: string | null`: the hub's `documentUrl` without its fragment.
- [ ] Additive `FdtData.loggedIn: boolean | null`: body class `logged-in` or `#wpadminbar` in the snapshot.
- [ ] Additive `FdtData.delivery`: Navigation Timing `type`, `transferSize`, `encodedBodySize`, `responseStatus`, `deliveryType` (feature-detected: Firefox < 158 lacks it), plus a derived `htmlFrom`: `browser-cache` (`transferSize === 0` or `deliveryType === 'cache'`), `revalidated` (`0 < transferSize < encodedBodySize`), else `network`. A load stopped mid-parse is never captured (the hub releases readers with no data), so there is no completeness flag.
- [ ] Both validated in `lib/messaging`; old readers ignore them (tolerant validator).
- [ ] Export redaction (`lib/redaction/page-data.ts` walks every field) + a planted-secret query test.
- [ ] Tests: present/absent; fragment dropped; logged-in markers each way; delivery fields present/missing and each `htmlFrom` value; bad shapes rejected.

### P24B.2 — Request side (pure)

Deps: —. Parallel: P24A, P24B.1, P24B.3. Size: s. Difficulty: medium. New module `lib/cache-copies/`. **Goal:** everything a safe single request needs. **Done when:** every function unit-tested.

- [ ] `stripCacheBypass(url: URL): URL` in `lib/wp-rocket/constants.ts` (beside `phpQueryKeyBase`).
  - Drops every segment whose PHP key base is `nowprocket`, working on raw string segments; other segments stay byte-identical.
- [ ] `planCopyRequest(pageUrl: string, device: 'desktop' | 'phone'): CopyRequest | PlanRefusal`:
  - http(s) only;
  - fragment dropped;
  - bypass stripped;
  - **never** a cache-busting parameter.
- [ ] `phoneRule(id, href, extensionHost, userAgent)` + `isCacheCopyRuleShape(rule)`.
  - The UA comes from `DEVICE_SIMULATION_PROFILE`; the host is a parameter (per-browser seam).
  - Neither shape predicate may match the other's rules; tests both ways.
- [ ] `pickFreeRuleId(existingIds, liveTabIds)`: the smallest id ≥ 1 in neither set, ≤ INT32_MAX. Throws naming its inputs if none is free. Doc comment: tab ids are never reused; the rule lives seconds.
- [ ] `NAVIGATION_ACCEPT`: Chrome's exact navigation `Accept` (incl. `image/webp`, so the same `-webp` variant a Chrome visitor gets); the doc comment says why.
- [ ] `readHeadAndTail(stream, { headCap: 256 KiB, tailCap: 32 KiB, totalCap: 32 MiB })`: streaming; keeps the bytes through the first `</head>` (or `headCap`) and a rolling tail; non-fatal UTF-8 (the markers are ASCII). Returns `{ head, tail, headComplete, totalCapped }`.
- [ ] Tests: strip (bare, valued, `nowprocket[x]`, `+nowprocket`, mixed, byte-identical rest), refusals, rule shapes, allocator (collisions, INT32), reader (chunk boundaries across `</head>`, tiny/huge bodies, non-UTF-8 bytes).

### P24B.3 — Response side (pure)

Deps: —. Parallel: P24B.1, P24B.2. Size: s. Difficulty: medium. **Goal:** responses → outcomes without wrong claims. **Done when:** classifier table + excerpt equivalence pass.

- [ ] `excerptDocumentText(head, tail): string | 'unreadable'`:
  - the head through the first `</head>` + the tail **from the last case-insensitive `</html>`** to the end (WP Rocket appends the footer after it; `is_html` requires `</html>`);
  - no `</html>` or no complete head → `unreadable`; parts never overlap;
  - **never** cut inside body content (a `<!--` inside a script would swallow the footer).
- [ ] `classifyCopy(input, expected)`. It runs where a `DOMParser` exists (the panel) and reuses `detectWpr`, `parseFeatureMeta`, `mobileCacheVariant`, `cacheStateFromCapture`, `scanServedLayer`.

  | Outcome             | When                                                | Tone · copy                                                                                                                                     |
  | ------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
  | `stored`            | signature + stamp                                   | ok · stamp + age                                                                                                                                |
  | `not-proven-stored` | signature, no stamp                                 | neutral · "WP Rocket rendered this copy; it isn't proven stored (first visit, or the host doesn't let WP Rocket store pages)" + **Check again** |
  | `not-cached`        | HTML, no signature                                  | neutral · "Not served from WP Rocket's cache (mobile not cached, page excluded, or another cache answered)"                                     |
  | `wrong-device`      | phone request, split declared, token ≠ `wpr_mobile` | warn · "Got the desktop copy: a cache in front of WP Rocket (<layer>) doesn't vary by device, or this browser couldn't send a phone request"    |
  | `redirect`          | `type === 'opaqueredirect'`                         | neutral · "Redirects for <device>"                                                                                                              |
  | `http-error`        | `!ok`, challenge (`cf-mitigated`)                   | warn · "Site answered <status>" + Check again                                                                                                   |
  | `failed`            | timeout, network, `totalCapped` before `</html>`    | warn · remedy + Check again                                                                                                                     |
  | `unreadable`        | excerpt unreadable                                  | neutral · "Couldn't read this copy's details"                                                                                                   |

- [ ] `comparePair(desktop, phone, tabStamp, splitDeclared): PairView`:
  - same stamp, no split → "Both devices get this copy";
  - same stamp with split → `wrong-device` wording;
  - delta when > 60 s;
  - **this tab** marker.
- [ ] Tests:
  - every classifier row, white-label footer, mismatched token, opaque redirect;
  - **excerpt equivalence** over every `lib/detection/fixtures` page **plus** adversarial synthetic pages (a script holding `<!--` near the end, an attribute holding `<!--`, no `</head>`, no `</html>`, a head > 256 KiB, a short page): same `detectWpr` + `parseFeatureMeta` answer as the full page, or `unreadable`, never a different answer.

## P24C — Background single-request service

Deps: P24B.2. Parallel: P24A, P24B.3. Size: s. Difficulty: medium. **Goal:** one safe, serialized, self-cleaning request primitive that both checks use. **Done when:** contract validated both ends; every exit path removes the rule; Firefox path implemented; permission docs updated.

- [ ] Contract in `lib/messaging/` (additive, validated both ends): `fetchCacheCopy({ tabId, pageUrl, device }) → { checkedUrl, response: CopyResponse } | CopyRequestError`.
  - The background verifies `tabs.get(tabId).url` has the same origin + path as `pageUrl`, else `page-changed`. It is never an open proxy and never checks a page the panel isn't showing.
  - `CopyResponse = { ok, status, type, head, tail, headComplete, totalCapped, layerHeaders, date }`: `date` is the response's `Date` header, the server clock (P24E); layer header values go through the existing header redaction.
  - `CopyRequestError = 'busy' | 'page-changed' | 'not-http' | 'ua-override-unavailable'`.
- [ ] `entrypoints/background/cache-copies.ts` (wiring only):
  1. **One request at a time**, globally; others get `busy`.
  2. **Fetch options:** `credentials: 'omit'`, `redirect: 'manual'`, `cache: 'no-store'`, `Accept: NAVIGATION_ACCEPT`, `AbortSignal.timeout(15 s)`, `readHeadAndTail`, and the `rucss-fetch.ts` keep-alive pattern.
  3. **Phone, through a per-browser UA-override seam** (`lib/cache-copies/ua-override.ts`, picked by `import.meta.env.BROWSER`):
     - **Chromium:** `getSessionRules` + `tabs.query({})` ids → `pickFreeRuleId` → **awaited** `updateSessionRules({ addRules })` → fetch → `removeRuleIds` in `finally`. Initiator host = `runtime.id`.
     - **Firefox:** the same DNR rule with the host from `runtime.getURL('')`. If DNR is absent, fall back to a `User-Agent` request header on `fetch` (allowed by the Fetch spec; Firefox support verified in P24.1).
     - The token self-check (`wrong-device`) catches a seam that silently fails.
  4. **Boot sweep:** remove every session rule matching `isCacheCopyRuleShape`.
  5. **Logging:** `[WPR FDT]` with operation + origin only; never the query or bodies.
- [ ] Update the DNR permission comment in `wxt.config.ts` and the `store/listing.md` justification rows (DNR + host permissions).
- [ ] Tests with fake `declarativeNetRequest`/`fetch`/`tabs` (the `rucss-fetch.test.ts` style):
  - the rule is removed on every path;
  - the sweep touches only this shape;
  - `busy`;
  - `page-changed`;
  - non-http;
  - hostile messages;
  - both seam branches (Chromium build and Firefox build, via the build flag in tests).
- [ ] Budgets: background row (both builds) measured.

## P24D — Copies UI

Deps: P24A.2, P24B.1, P24B.3, P24C. Size: s. Difficulty: low–medium. **Goal:** support reads both copies on Detections. **Done when:** every Copies state renders and is tested; the start set gains only the block shell.

- [ ] Cache checks block shell (on start) + Copies sub-block.
  - **Check both copies** = two sequential `fetchCacheCopy` calls (desktop, then phone).
  - The excerpts are parsed by the classifier, which loads by **dynamic `import()` on first click** (no start-set growth).
- [ ] States from [Copies states](#copies-states-s-1-tones-ux-d7) with `components/ui` `Button` + tokens.
- [ ] Report line, e.g. `Cache copies: desktop 2026-12-02 17:02:43 UTC (this tab) · mobile 2026-12-02 17:05:17 UTC · checked 17:30 UTC as a logged-out visitor (no cookies)`.
- [ ] Tests:
  - every state;
  - kept on same-URL refresh/reload, dropped on another URL;
  - non-http hides;
  - `panel-boot` start set: only the shell added.
- [ ] §D: D-1 320–1920 both palettes, D-2, D-5, D-6; start-row delta receipted.

## P24E — Cache reuse test

Owner request (2026-12-10): some sites never reuse their cache, so the timestamp changes on every visit. The test detects it on demand.

How it refines the owner's idea (4 sequential loads, stop after 2 without a timestamp):

- **Cookieless requests, never tab reloads** (owner 2026-12-10). Each sample is one P24C `fetchCacheCopy` request, as a logged-out visitor (see the [Cookie notice](#cookie-notice)). The tab is never reloaded and no page script runs, so the test is quick, leaves the user's tab alone, doesn't fire the site's analytics or ads, and measures what visitors get even when the user is logged in.
- **What it can and can't see.** A cached hit is answered before WordPress loads: `advanced-cache.php` serves the file and exits (`class-cache.php` `serve_cache_file`: `readfile` + `exit`), so no plugin code runs on a hit. A copy lost between two requests was therefore removed by something **outside** them: a cron task, an import or sync updating posts, other traffic, another server's copy, or a request the page's own scripts send.
  - **Known limit:** that last case (a page script calling the server, which then updates the post and so purges the page) is not reproduced, because no script runs. It's rare: view counters usually store counts in post meta, and saving post meta doesn't purge (WP Rocket purges on `clean_post_cache`, `delete_post`, `wp_update_comment_count`; `inc/common/purge.php:277-279`; post-meta writes only bump `wp_cache_set_posts_last_changed`). The P25K hint, built from the user's own real loads, still sees it.
- **"Cache lost" events, not just "did the stamp change".** WP Rocket's preload does **not** rebuild a purged page right away: purging only marks the URL pending, and the preload queue runs from WP-cron about every 60 s, only with preload on (`Preload/Controller/ClearCache.php`, `Preload/Cron/Subscriber.php`). So a page purged on every view shows up as "stamped, then unstamped renders" (`S, ∅, ∅, ∅`). On busy sites, where other visits re-store it in between, it shows as new stamps (`S1, S2, S3`). Both are the same problem, and the verdict rules below treat both.
- **3 s between requests** (counted from the previous answer), so another visit, a cron run or an async purge can land in between.
- **Server-clock ages** per request: age = `Date` + `Age` (when a shared cache added it) − stamp, all from the server, ±1 s for 1-s resolution. Shown with each request as supporting evidence, never as the verdict's driver.

### Protocol

1. **Device:** the tab's served copy (desktop unless the token says mobile; phone uses the P24C seam).
2. **Samples:** up to 4 `fetchCacheCopy` requests, 3 s apart (from the previous answer), each capped at 20 s. `cache: 'no-store'` sends no conditional headers, so WP Rocket never answers 304. **Early stop** when the first two **successful** samples both lack a stamp.
3. **A sample** is classified as one of:
   - `stored(stamp)`;
   - `unstamped` (signature, no stamp);
   - `no-signature`;
   - `failed`: HTTP error, challenge, redirect, timeout, or a `CopyRequestError`.

   Each sample also records its `Date`/`Age`, the host-layer reading (`scanServedLayer`) and its request time (fetch wall time).

4. **Abort** on Stop, panel close, page change (another URL loads in the tab) or tab close: "Stopped after N requests", never a verdict.
   - The running test lives in a panel-level store (not the Detections component), so route changes, the panel's soft refreshes and same-URL reloads by the user don't stop it.

### Verdict rules (pure, `lib/cache-copies/reuse-verdict.ts`, evaluated in this order)

**"Cache lost" event:** between consecutive successful samples:

- `stored(S)` → `unstamped`, or `stored(S)` → `stored(S′ ≠ S)` (the copy was removed or replaced);
- `unstamped` → `unstamped` (the previous render wasn't kept).

`unstamped` → `stored(S)` with `S` ≥ that render's `Date` − 1 s is **not** an event: it's the render being stored.

| #   | Verdict                                  | Rule                                                                                                                                                                        | Tone · copy                                                                                                                                                                                                                                                                                                                                                              |
| --- | ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | **Couldn't test**                        | ≥ 2 failed samples                                                                                                                                                          | warn · cause + **Run again**                                                                                                                                                                                                                                                                                                                                             |
| 2   | **Host cache answers**                   | early stop; both samples `unstamped`, with the host layer reading "served"                                                                                                  | info · "<host>'s cache answered. WP Rocket doesn't store pages on this host, so its reuse can't be measured here."                                                                                                                                                                                                                                                       |
| 3   | **Not handled by WP Rocket**             | early stop; both `no-signature`                                                                                                                                             | neutral · "WP Rocket didn't handle these loads (page excluded, bypassed by a cookie such as cart or comment cookies, or another cache answered)"                                                                                                                                                                                                                         |
| 4   | **Rendered every time, never kept**      | early stop; both `unstamped`                                                                                                                                                | warn · "WP Rocket rendered the page on both loads and the copy wasn't kept. Usual causes: the page is purged right after each visit, the host stops WP Rocket from storing pages, or the cache folder isn't writable."                                                                                                                                                   |
| 5   | **Inconsistent answers**                 | early stop with one `no-signature` and one `unstamped`; or a stamp reappears after a different one (`A, B, A` or `A, ∅, A`); or a stored stamp older than an earlier render | warn · "Loads got different copies or kinds of answer: several servers or cache layers each keep their own copy, or cookies change what is served."                                                                                                                                                                                                                      |
| 6   | **Cache doesn't survive between visits** | ≥ 2 cache-lost events                                                                                                                                                       | warn · "The cached copy was lost between loads <n> times." Then "It was removed after being served and the next loads were rendered fresh" (only `unstamped` after) or "It was replaced by a new copy each time" (new stamps). Then "Something outside these requests purges this page: a scheduled task, an import or sync updating posts, other traffic, or a plugin." |
| 7   | **Rebuilt once**                         | exactly 1 cache-lost event                                                                                                                                                  | info · "The cache was rebuilt once during the test (expiry, a purge or another visit). Run again to confirm." + **Run again**                                                                                                                                                                                                                                            |
| 8   | **Reused**                               | 0 events; all stamps equal ("Created on the first load, then reused" when sample 1 was `unstamped`)                                                                         | ok · "The same cached copy answered every load (generated <stamp>, <age> old)"                                                                                                                                                                                                                                                                                           |

- Every verdict lists the samples: `# · time · result · stamp · age · cache layer`.
- Every verdict ends with "as a logged-out visitor (no cookies)" ([Cookie notice](#cookie-notice)).
- When a host layer answered HIT on every sample, the verdict adds "<layer> answered every load, so WP Rocket's own reuse may be hidden behind it".

### P24E.1 — Sequencer + verdict (pure)

Deps: P24B.3. Parallel: P24C, P24D. Size: s. Difficulty: medium. **Goal:** the protocol and verdict rules as pure, injected-clock code. **Done when:** every transition and every verdict row tested.

- [ ] `lib/cache-copies/reuse-test.ts`, a state machine: `idle → sampling{ k } → waiting{ k } → done{ verdict } | stopped{ samples } | failed`.
  - Injected `takeSample()` and clock; 3 s spacing; 20 s cap; the early stop (successful samples only); abort events.
- [ ] `reuse-verdict.ts`: sample classification + the cache-lost rule + the table, in order. Spacing and the ±1 s margin live in one constants block.
- [ ] Tests, one per pattern:
  - `S,S,S,S`;
  - `∅,S,S,S`;
  - `S,∅,∅,∅`;
  - `S1,S2,S3,S4`;
  - `S,∅,S′,S′` (rebuilt once);
  - `A,B,A`;
  - `A,∅,A`;
  - `∅,∅` (+ host served);
  - `✗,✗`;
  - `A,✗,✗,A`;
  - no-sig + unstamped;
  - `Date` + `Age` ages;
  - abort at every state.

### P24E.2 — Sampler

Deps: P24E.1, P24C. Size: xs. Difficulty: low. **Goal:** one sample = one cookieless request, classified. **Done when:** sampler tested against fakes.

- [ ] `takeSample({ tabId, pageUrl, device })`: one `fetchCacheCopy` + `classifyCopy` (P24B.3) → a P24E.1 sample. The classifier chunk is loaded once per test.
- [ ] Tests (fake messaging): each sample class; every `CopyRequestError` → `failed` with its cause; `busy` (a Copies check running) → `failed` "Another check is running"; `Date`/`Age` passed through.

### P24E.3 — Reuse UI + fixture + report

Deps: P24E.2, P24D. Size: s–m. Difficulty: medium. **Goal:** the Reuse sub-block and proof on the docker site. **Done when:** states, report line and e2e green; runbook updated.

- [ ] **Reuse sub-block:**
  - idle: **Test cache reuse**, tooltip "Requests this page up to 4 times, 3 s apart, without cookies (as a logged-out visitor), and compares WP Rocket's cache timestamps. Your tab isn't reloaded.";
  - running: "Request 2 of 4" + **Stop**;
  - verdict + samples table (compact rows stack);
  - **Run again**.
  - One check at a time across the block.
- [ ] Report line, e.g. `Cache reuse: cache doesn't survive between visits (4 requests, 3 s apart, as a logged-out visitor, no cookies) · S 10:02:01, fresh render, fresh render, fresh render`.
- [ ] **Docker fixture:**
  - a dedicated page `/fdt-rebuild/`, created by the bootstrap, so purging it touches no other fixture's cache;
  - a route `POST /wp-json/fdt/v1/purge-rebuild` (no parameters) that calls `rocket_clean_post()` for that page only, standing in for an outside purger (cron, sync). Nothing re-requests the page: the next visit renders it fresh, as on a real site;
  - add their runbook rows.
- [ ] e2e:
  - `/fdt/` → Reused;
  - a freshly purged page → "Created on the first load, then reused";
  - `?fdt-no-store=1` → early stop "Rendered every time, never kept";
  - `/fdt-rebuild/` (seeded with one stored copy), the spec calling `purge-rebuild` every second during the run → "Cache doesn't survive between visits" (removed);
  - Stop mid-run;
  - route change mid-run continues;
  - the tab is never reloaded (its load id unchanged);
  - the cookie line always shown; a logged-in session → the warn notice, and the samples still unstamped-or-stored as for a visitor (no per-user copy).
- [ ] §D (D-1, D-2, D-5, D-6); budgets.

## P24.1 — Acceptance + Firefox handover

Deps: P24D, P24E.3. Size: s. Difficulty: medium. **Goal:** proof on real browsers. **Done when:** e2e green; Chrome floor recorded; the owner's Firefox checklist delivered.

- [ ] e2e on the docker site (Chromium):
  - `/fdt/` two different stamps, **this tab** on desktop (assert shape and inequality, never literal epochs);
  - a purged page → `not-proven-stored`, then **Check again** → `stored`;
  - no probe-shape rule left afterwards;
  - the P24E.3 matrix.
- [ ] Chrome 145 (floor) once if available; else record "unverified 145–158; the token self-check covers it".
- [ ] **Firefox:** run whatever the Firefox harness research allows automatically (see the [README](./README.md) Firefox row). Hand the owner a checklist with steps and expected results:
  1. Check both copies on `/fdt/` (expect two stamps, `wpr_mobile` on the phone row; a "Got the desktop copy" message means the UA seam failed);
  2. Test cache reuse on `/fdt/` and `?fdt-no-store=1`;
  3. the labels and tooltips.
  - Record the results in [Firefox parity](./17-firefox-runtime-parity.md). A failed item is fixed, or hidden on Firefox with a reason, before 3.1.0.
- [ ] README/master rows; condense into a completed record ([Maintenance](./README.md#maintenance)).

## Order and parallelism

`(A.1 ∥ B.1 ∥ B.2 ∥ B.3) → (A.2 ∥ A.3 ∥ C ∥ E.1) → (D ∥ E.2) → E.3 → P24.1`. Depends on no other open plan. P25 consumes P24B.1 and P24E.1's cache-lost rule.

## Risks

| Risk                                                       | Mitigation                                                                                                           |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Checks render/store copies or count as visits              | Manual only; tooltips say what happens before the click; ≤ 2 requests (copies) / ≤ 4 loads (reuse)                   |
| Hosts where WP Rocket never stores pages read as "missing" | `not-proven-stored` wording + the "Host cache answers" verdict name the host case                                    |
| Page-script purges missed                                  | Rare (post-meta writes don't purge); documented limit; the P25K hint sees it from real loads                         |
| User expects their session to be used                      | [Cookie notice](#cookie-notice): always-visible line, warn notice when logged in, every result says "no cookies"     |
| Clock skew                                                 | Ages from the server's own `Date` header vs its own stamp                                                            |
| Browser cache fakes "Reused"                               | `cache: 'no-store'` requests: no browser cache, no conditional 304                                                   |
| Rule leaks / id collisions                                 | Exact URL + `tabIds: [-1]` + own initiator host; seconds-long; `finally`; boot sweep; free-id allocation; serialized |
| UA override fails (old Chrome, Firefox)                    | Token self-check → `wrong-device`, never a wrong stamp                                                               |
| Excerpt loses footer/meta                                  | Cut only at `</head>` / last `</html>`; adversarial equivalence tests                                                |
| Panel start-set growth                                     | Block shell only; classifier on first click                                                                          |
| Firefox unverified                                         | Per-browser seams + self-checks + owner checklist before 3.1.0                                                       |
