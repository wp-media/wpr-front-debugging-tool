# P25: Compare — what changed between two loads

## TLDR

A new **Compare** page in the DevTools panel shows what changed between two loads of **the same page**: WP Rocket detections, cache state, scripts, images, hints, headers, cookies, conflicts and, in a later tier, errors, vitals and LCP.

- **References:**
  - **Previous load** is automatic: the last load of this same address in this tab, so the user can compare after the fact (zero clicks).
  - **Baseline** is intentional: **Pin as baseline** reloads the page bypassing the browser cache and keeps that fresh load as the reference until cleared. The owner's "save, then auto-refresh" idea is kept: the visible page may be stale, already interacted with (Delay JS ran), under a RUCSS test or a browser-cached 304 body, and the reload makes the reference a clean load under known conditions.
  - **Why both:** automatic = no forgotten save, but uncontrolled conditions; pinned = clean, controlled, survives many reloads. Every later load compares with the pin.
- **One engine.** Each load gets a redacted, bounded **fingerprint** (hashes, never raw inline code). A pure, registry-driven diff engine lives in `lib/page-compare/`: one section row per data domain, keys that survive WP Rocket's file renames, noise rules, "not read" never counted as "removed". [P26](./26-phase-26-side-by-side-compare.md) reuses it for the Side by Side halves.
- **Reliable by construction.** The default (structural) tier reads only the served document captured at `DOMContentLoaded`. Data that changes after it (errors, delayed scripts, vitals) is the **live tier**, compared only when both loads meet one settle rule under the same interaction state.
- **Placement:** the Compare route (Diagnose group, lazy chunk), panel palette rows, the nav row's live count and one notice line on Detections. **No top-bar control** (L-1 fold cost).

Status: **owner gate answered 2026-12-10; target 3.1.0.** The panel navigation-refresh work it builds on is on `develop` (merge `e3f18788`).

**Stack:** the installed one (WXT ^0.21.5, Solid ^1.9.20, TS ^5.9.3 strict, `@kobalte/core` 0.13.x via `components/ui` only, `@tanstack/solid-virtual` ^3.13.58 via `virtual-list` (sticky rows ship), `lucide-solid` ^1.85.0 per-icon `git-compare`, Vitest 5.0.3, Playwright ^1.65.1). No new dependency, no new permission.

## Verified facts (2026-12-10)

**Capture:**

- `FdtData` (`lib/wp-rocket/types.ts:605-651`) is built from one serialization of the served document at `DOMContentLoaded` (`entrypoints/isolated.content/data-hub.ts`), top frame only.
- Its **live** members change after that:
  - `undefinedReferencesOnPage` (grows with page errors; with Delay JS, after interaction);
  - `allScriptsLoaded`;
  - `rucssTestRuns`;
  - headers (fetched async).
- A load stopped mid-parse is never captured: the hub releases readers with no data (`data-hub.ts`, `onParserDone` → `aborted`).

**Load identity:**

- The random per-load `scriptSnapshotId`, via `pageIdOf` / `pageSettledOf` (`entrypoints/panel/state/page-identity.ts`).
- `pageIdOf` is `null` while refreshing.
- A back/forward-cache restore keeps the same id and re-notifies the panel.
- `FdtData` has **no URL**. [P24B.1](./24-phase-24-cache-copies.md#p24b1--pageurl-loggedin-delivery-in-fdtdata) adds `pageUrl`, which binds a URL to a load id.
- `readInspectedPageUrl` reads the live `location.href`. The navigation signal fires before capture and on `pushState`, so neither can label a load.

**Reload and cache:**

- `reloadInspected` calls `devtools.inspectedWindow.reload` with no options. The API returns nothing, so the panel can never learn whether an option was honored.
- `ignoreCache` is the option name (typings + MDN).
- Exclusion Builder Apply reloads with `tabs.reload(…, { bypassCache: true })`.
- After a purge, a normal reload can keep a stale, unstamped body through a 304 (`docs/plans/12-phase-11-detection-coverage.md`).

**Panel lifetime:**

- The panel survives inspected reloads; only its data swaps (soft refresh, UX-D5).
- It dies with DevTools close, tab close or extension reload.

**Cross-load identity:**

- Today's script identity is per load (`entrypoints/panel/pages/javascript/script-identity.ts`, `fnv1a`).
- `recoverOriginalScript` and `isCombinedBundle` (`lib/wp-rocket/minify-url-recovery.ts`) map minified **JS** URLs back and spot md5 bundles; CSS is unverified.
- Inline captures can be clipped by payload caps (512 KiB/script, 8 MiB total, `lib/messaging/payload-bounds.ts`).

**Other facts:**

- `cookies.names` never shows the HttpOnly `wordpress_logged_in_*`, so logged-in state needs another signal.
- `VITAL_THRESHOLDS` covers `lcp`/`cls`/`inp` only (`lib/web-vitals/current-visit.ts`). TTFB comes from `lib/lcp-analysis/breakdown.ts` (`timeToFirstByte`). FCP and TTFB have no rating bands here.
- `NavLiveStateSelector = (data: FdtData | null) => NavLiveState | null` (`entrypoints/panel/routes.ts:102`): a nav count from a compare result needs an additive contract change.
- The top bar's "⋯" holds only folded parts (`top-bar/overflow-menu.tsx`, L-1), so no Compare entry goes there.
- `components/ui/virtual-list` ships `stickyIndexes`.
- The panel start row is near its ceiling (P23.2 receipts).
- `storage.session`: 10 MiB, in memory, extension contexts only (Chrome ≥ 112, Firefox ≥ 115). Exclusion sessions reserve ≤ 4 MiB of it.
- Navigation Timing: `responseStatus` Chrome 109 / FF 129; `deliveryType` Chrome 117 / FF 158 (feature-detect on the FF 150 floor).

**Prior decisions:**

- UX-D14: "Optional Compare P17 requires a decision" (this plan is it for the panel).
- P14.5 T1 was dropped 2026-11-09; its successor is P26.

Design patterns come from Lighthouse CI's audit diff (normalized keys, band-change-only scores), Perfherder (noise left uncolored), DebugBear/k6 (previous result by default, pinned reference) and Blackfire (one-sided items get no delta). Research notes are in the P25.0 receipt.

**Unverified (owned by a phase):**

- CSS minify path mirroring (P25A.2).
- Host layers reacting to a reload's `no-cache` request header (P25F.2).
- Firefox 150–161 honoring `ignoreCache` (verified on Firefox 162; unknowable at run time, so P25F.2 records the observed delivery instead).
- Noise values (P25H.2).

## P25.0 — Owner gate (answered 2026-12-10) + binding docs

Deps: —. Size: xs. Difficulty: low. **Goal:** binding docs for the answers. **Done when:** UX-D20 added; UX-D14 amended; master §3/§4 rows updated.

Owner accepted every recommendation (2026-12-10):

- [x] **Q1** Compare route in **Diagnose**; entries = panel palette, nav count, Detections notice; **no top-bar control**.
- [x] **Q2** **Previous load** (automatic, same address) **+ Baseline** (pinned).
- [x] **Q3** Pin and "Reload and compare" **bypass the browser cache**.
- [x] **Q4** **Panel memory only** in 3.1.0 (P25I stays optional).
- [x] **Q5** Inline code: **hashes + length only**.
- [x] **Q6** Two addresses: **allowed behind Compare anyway** with a "Different pages" banner. Useful for two pages of one template (e.g. two product pages, one cached and one not), where shared scripts, detections, cache and headers compare meaningfully. Images, inline data and hints fold as "page-specific (expected)".
- [x] **Q7** Release: **3.1.0**.
- [ ] Add **UX-D20 Compare** to [design decisions](./design-decisions.md) (placement, references, the words table below, "not read ≠ removed", noise rule, no top-bar control); amend UX-D14 and master §3/§4.

## Design

### Words — one table for P25 and P26 (`lib/page-compare/words.ts`, W-1)

| Concept                                            | Word                                                                                                                                                                       |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Route, nav row                                     | **Compare** (lucide `git-compare`)                                                                                                                                         |
| References · current                               | **Previous load** · **Baseline** (**Pin as baseline**, **Clear baseline**) · **This load**                                                                                 |
| Side by Side sides                                 | **Cached** · **Not cached** (shipped `SIDE_COPY`)                                                                                                                          |
| Change kind chips (icon + word, never color alone) | **Added** `+` · **Removed** `−` · **Changed** `~` · **Moved** (muted) · **Not read** (neutral, dashed: "not read on <side>") · **Same** (inside normal variation, no tone) |
| Reading (P26 expectations, P25 problems)           | **Possible problem** (warn) · **Expected (WP Rocket)** (ok, P26 only) · none (neutral)                                                                                     |
| Timing confidence                                  | **Rough (loaded together)** (P26 Quick look) · "1 load each side" (P25) · median + range (P26 Measure)                                                                     |
| Deltas                                             | "3.4 s · 0.9 s slower · was 2.5 s"; "Good → Needs improvement"                                                                                                             |
| Visual diff (P26E)                                 | **areas** ("7 areas differ"), never "changes"                                                                                                                              |

A row shows **at most 2 chips**: kind + reading (T-3). Rejected words: "Snapshot" (means the page snapshot already), "Diff" (jargon), "Before/After" (wrong for P26), "Different" (use Changed), "Indicative" (jargon).

### Page anatomy (UX-D17 calm list + master–detail, UX-D18 facets)

1. **Header.** h1 "Compare" + `Compare with [Previous load ▾]` (Previous load · Baseline). A muted line names the reference: "Previous load · 4 min ago".
2. **Conditions strip**, only when the loads differ in a comparable condition (warn): e.g. "Not the same conditions: Exclusion Builder active only on this load". Conditions are never counted as changes.
3. **One Change facet** (UX-D18): `Changes` (default) · `Possible problems` · `Added` · `Removed` · `Changed` · `All`, each with its count, the summary at a glance. No separate segmented control, no second filter. Search joins the find protocol (UX-D4).
4. **One virtualized list** (`components/ui/virtual-list`) with **sticky section headers** in fixed order:
   Page cache & headers → Detections → JavaScript → Images → Preloads & hints → Cookies → Known conflicts → (live tier) Errors → Vitals & LCP → Script runtime → Stylesheets.
   - A section without matching rows shows one muted line: "Detections — no changes (22 compared)", or "Not read on the previous load".
5. **Rows:** `name · kind chip · reading chip · this value · delta · reference value (muted)`. One line at ≥ regular width, stacked at compact.
   - Sort within a section: possible problems, added, changed, removed, moved, same.
   - Selection is keyed `section:key` and survives refresh (S-2).
6. **Row detail** (pane or drill-in, UX-D17): "This load" then the reference, stacked (one column, L-3), differing fields highlighted. Inline code reads "content changed (1 204 → 1 310 chars)" (text diff only if Q5 = yes).

### States (S-1, no dead ends UX-D9)

| State                                          | Title · sentence · actions                                                                                                                        |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Loading (real wait)                            | Skeleton: facet row + 3 section headers                                                                                                           |
| No reference yet                               | **No earlier load of this page** · "Reload the page to see what changed, or pin this load as a baseline." · [Reload page] [Pin as baseline]       |
| Pinning (reload running)                       | **Pinning a fresh load…** · button busy · [Cancel]                                                                                                |
| Pinning, reload unavailable                    | **Reload the page from its tab** · "The next load becomes the baseline." · [Cancel] (no timeout)                                                  |
| Baseline pinned, waiting                       | **Baseline pinned 10:42** · "Make your change, then reload. Every load of this page is compared with it." · [Reload and compare] [Clear baseline] |
| Result                                         | Facet + list                                                                                                                                      |
| No changes                                     | **No changes** · "52 items compared (4 changing values ignored)." · [Show all]                                                                    |
| Different address (baseline only)              | **Baseline is from another page** · "/shop/ vs /cart/." · [Compare anyway] [Pin this load]                                                        |
| Restored load (bfcache: a load id seen before) | **Restored from the back/forward cache** · "Reload to compare a fresh load." · [Reload page]                                                      |
| Failed                                         | **Couldn't pin a baseline** + cause (timed out) · [Retry]                                                                                         |
| Page without data                              | **Nothing to compare on this page**                                                                                                               |
| Context invalidated                            | The shipped remedy copy                                                                                                                           |

## Architecture: `lib/page-compare/` (shared with P26)

Pure: no `browser.*`; DOM only through injected seams.

```
lib/page-compare/
  reading.ts       Reading<T>: measured | no-data(reason) | unsupported | unavailable(reason)
  fingerprint.ts   PageFingerprint (versioned) + FingerprintInput + builder
  validate.ts      tolerant boundary parse
  identity.ts      cross-load keys
  conditions.ts    LoadConditions + comparable rules
  settle.ts        settle predicate + named profiles (LIVE_TIER, VISUAL)
  stats.ts         median, min/max, range separation, noise test
  noise.ts         the one noise/threshold table (P25 + P26)
  sections/        registry rows: cache, detections, scripts, images, hints, headers,
                   cookies, conflicts; live: errors, vitals, lcp, runtime, styles
  diff.ts          runs the registry → PageDiff
  summary.ts       typed summary lines
  expectations.ts  per CompareKind: 'reload' (here), 'cached-vs-not-cached' (P26C.2)
  session.ts       the pin/compare state machine
  references.ts    previous-per-address + baseline
  words.ts         the words table
```

Key types (names final unless review finds a clash):

```ts
/** Why two loads are or aren't comparable; shown as conditions, never as changes. */
interface LoadConditions {
  readonly htmlFrom: 'network' | 'revalidated' | 'browser-cache' | 'unknown'; // observed Navigation Timing
  readonly device: 'mobile' | 'desktop' | null; // served-copy label (P24A.1)
  readonly loggedIn: boolean | null; // P24B.1
  readonly exclusionSession: 'none' | 'active' | 'unknown';
  readonly simulated: readonly string[];
  readonly rucssTest: boolean;
  readonly interacted: boolean | null; // live tier only
}

/** One load, redacted and bounded. Never raw inline code, cookie values or secret header values. */
interface PageFingerprint {
  readonly v: 1;
  readonly loadId: string;
  readonly source: 'tab' | 'frame'; // 'frame' = a P26 half
  readonly url: string | null; // redactUrlReference(pageUrl)
  readonly capturedAt: number;
  readonly conditions: LoadConditions;
  readonly sections: { readonly [K in SectionId]?: Reading<SectionData[K]> };
}

/** One registry row = one data domain; adding a domain = one row + tests. */
interface CompareSection<Id extends SectionId> {
  readonly id: Id;
  readonly order: number;
  readonly tier: 'structural' | 'live';
  extract(input: FingerprintInput): Reading<SectionData[Id]>;
  key(item: SectionItem[Id]): string;
  compare(a: SectionItem[Id], b: SectionItem[Id]): readonly FieldDelta[];
  noise(delta: FieldDelta): 'signal' | 'info' | 'noise';
  comparableWhen?(a: LoadConditions, b: LoadConditions): true | NotComparableReason;
}
```

Rules every section obeys:

- **Not read ≠ removed.** A `Reading` that isn't `measured` on either side makes the section "Not read", never added/removed.
- **Never classify past a cap.** Rows past a list cap, and inline items whose capture is clipped, read "not compared".
- **One-sided items get no delta.**
- **Order changes are "Moved"**, hidden by default.
- **Conditions:** `unknown` never raises a condition. `revalidated` vs `network` raises one only for the live tier (the structural body is the served document either way).
- **Privacy:**
  - hashes + lengths for inline code;
  - header values re-run through the existing header redaction;
  - URLs via `redactUrlReference`;
  - cookie names only;
  - **never** written to `storage.local` or IndexedDB.

## P25A — Foundations (four parallel slices)

### P25A.1 — `Reading`, fingerprint types, validator

Deps: P25.0. Parallel: A.2–A.4. Size: s. Difficulty: low. **Goal:** typed, versioned shapes. **Done when:** types + tolerant validator tested.

- [ ] `reading.ts`, `fingerprint.ts` (types), `conditions.ts` (types + `comparableConditions(a, b)` with the rules above), `validate.ts` (unknown fields ignored; wrong shapes rejected naming the path).
- [ ] Tests: hostile inputs, wrong version, unknown fields, every `Reading` state, the conditions rules (`unknown` silent, `revalidated` live-only).

### P25A.2 — Cross-load identity keys

Deps: P25.0. Parallel: A.1, A.3, A.4. Size: s. Difficulty: **high**. **Goal:** the same file gets the same key across WP Rocket rewrites. **Done when:** every tier tested on real fixture pairs.

- [ ] `identity.ts`, key tiers, first hit wins:
  1. Minified per file → `path:<original path>` via `recoverOriginalScript` (query dropped; `minified: true` an attribute). First **read** `inc/Engine/Optimization/Minify/CSS/*` in the pinned zip. If CSS mirrors paths like JS, extend `lib/wp-rocket/minify-url-recovery.ts` (its owner) with a CSS twin and tests; if not, CSS skips this tier.
  2. Combined bundle (`isCombinedBundle`) → `combined#<occurrence>`. Grouped: "N scripts now combined into K files".
  3. Other external → host class (same site ∪ CDN hosts seen on this page) + pathname. The query is an attribute (`ver`/`v` → "version changed").
  4. Delayed/deferred: `src` already holds `data-rocket-src`, so tiers 1–3 apply.
  5. Inline, **complete captures only** → exact hash + masked hash (hex/base64 runs ≥ 8, digit runs ≥ 6, nonce-shaped quoted values). Same masked, different exact → "Same (changing values only)", hidden.
  6. Duplicates → occurrence suffix.
- [ ] Promote `fnv1a` from `entrypoints/panel/pages/javascript/script-identity.ts` to `utils/` (second consumer). The page's tests stay green unmodified.
- [ ] Tests: each tier; minify on/off; combine on/off; CDN rewrite; nonce masking; clipped inline → not compared; `?nowprocket` pairs from `lib/detection/fixtures` (P26 reuses them).

### P25A.3 — Stats + noise table

Deps: P25.0. Parallel: A.1, A.2, A.4. Size: xs. Difficulty: low. **Goal:** one place for every threshold. **Done when:** table + stats tested.

- [ ] `stats.ts`: median, min/max, complete range separation, `beyondNoise(a, b, band)` (`|Δ| ≥ max(abs, rel × smaller)`). Non-finite or negative input throws, naming it.
- [ ] `noise.ts`: starting values, calibrated in P25H.2 / P26F.4; P26's thresholds live here too.

  | Metric          | Absolute | Relative | Source                               |
  | --------------- | -------- | -------- | ------------------------------------ |
  | LCP             | 150 ms   | 10 %     | `lib/web-vitals`                     |
  | INP             | 40 ms    | 15 %     | `lib/web-vitals`                     |
  | CLS             | 0.02     | —        | `lib/web-vitals`                     |
  | FCP             | 100 ms   | 10 %     | paint entries                        |
  | TTFB            | 50 ms    | 20 %     | `lib/lcp-analysis` `timeToFirstByte` |
  | Encoded bytes   | —        | 2 %      | resource timing                      |
  | DOM nodes (P26) | —        | 10 %     | DOM count                            |

  Rating-band crossings use `VITAL_THRESHOLDS` (LCP/CLS/INP only; imported, never re-typed). FCP/TTFB have no bands.

- [ ] Tests: odd/even n, ties, n = 1, the 5-vs-5 separation cases, band edges.

### P25A.4 — Settle predicate

Deps: P25.0. Parallel: A.1–A.3. Size: xs. Difficulty: low. **Goal:** one pure "page settled" rule for P25H and P26. **Done when:** both profiles tested.

- [ ] `settle.ts`: `settleState(signals, profile, now) → 'settling' | 'settled' | 'timeout'` over a signals record: `readyState`, `loadAt`, `lastLcpAt`, `lastResourceAt`, `lastShiftAt`, `fontsLoaded`, `pendingViewportImages`, `everHidden`.
- [ ] Profiles in one table:
  - `LIVE_TIER`: complete; ≥ 2 s after load; LCP quiet 1 s; never hidden; 20 s timeout.
  - `VISUAL`: complete; fonts loaded; no pending in-view images; resources + shifts quiet 500 ms; 5 s timeout.

  Interaction is **recorded**, never awaited.

- [ ] Tests: each signal, both profiles, timeout, `everHidden` → never settled.

## P25B — Fingerprint builder (structural)

Deps: P25A.1, P25A.2. Size: s. Difficulty: medium. **Goal:** load → bounded, redacted fingerprint. **Done when:** redaction, determinism and caps tested.

- [ ] `buildFingerprint(input: FingerprintInput): PageFingerprint`. The source-neutral input lets P26 feed a frame document. The panel adapter `fingerprintInputFromFdtData(data, conditions)` lives in `entrypoints/panel/state/` (one surface).
- [ ] Only **structural** sections here; live sections come in P25H.
- [ ] ≤ 512 KiB JSON (typical ~50 KB); truncation marked, never silent.
- [ ] Tests: `lib/redaction/planted-secrets.fixtures.ts` (no secret survives); same input → identical JSON; the 5 000-row fixture stays under the cap; truncation marks.

## P25C — Diff engine + structural sections

### P25C.1 — Engine + cache/detections

Deps: P25B. Size: m. Difficulty: medium. **Goal:** a working diff for the two most important sections. **Done when:** goldens green.

- [ ] `diff.ts` applies the registry + rules.
- [ ] `cache`: state kind, stamp (a change reads "cache regenerated at …", info), version, served layer.
- [ ] `detections`: per-row verdict/source/counts in the Detections vocabulary (UX-D18).
- [ ] Goldens: identical → empty; purge → regenerated; feature on/off.

### P25C.2 — Scripts, images, hints

Deps: P25C.1. Parallel: C.3, D. Size: s. Difficulty: medium. **Goal:** asset sections. **Done when:** goldens green.

- [ ] Rows keyed by P25A.2. Attributes: delayed / deferred / excluded / minified / combined / type / served URL.
- [ ] Goldens: Delay JS on/off, Minify JS on/off, combine, LazyLoad on/off, preload added/removed, CDN rewrite.

### P25C.3 — Headers, cookies, conflicts

Deps: P25C.1. Parallel: C.2, D. Size: s. Difficulty: low. **Goal:** remaining structural sections. **Done when:** tests green.

- [ ] Headers: lowercase name + occurrence. A volatility table in the section (date, age, expires, last-modified, etag, cf-ray, x-request-id, server-timing, report-to, nel, x-served-by, …): `noise`, hidden, counted ("6 changing headers ignored"; "Show changing headers" toggle).
- [ ] Cookies: name set.
- [ ] Known conflicts: id set; a DB version change is a condition.
- [ ] Tests per section; headers unavailable on one side → **Not read**.

## P25D — Summary + `reload` expectations

Deps: P25C.1. Parallel: C.2, C.3. Size: s. Difficulty: medium. **Goal:** "what changed" in a few lines. **Done when:** ordering + empty/condition lines tested.

- [ ] `summary.ts`: typed lines from `words.ts`, e.g. "Delay JavaScript execution: 3 scripts now delayed" or "Cache: Not detected → Cached (generated 10:42 UTC)".
  - Order: possible problems → changes → info. Top 5 + "and N more".
- [ ] `expectations.ts` `'reload'`: everything should match. **Possible problem** for:
  - a lost cache;
  - a feature going Off;
  - a new undefined reference (live tier);
  - a rating band getting worse.
- [ ] Tests: ordering, cut, empty, condition-first.

## P25E — Session machine + references

Deps: P25A.1. Parallel: P25B–D. Size: s. Difficulty: medium. **Goal:** pin/compare behavior with no guessing. **Done when:** the full transition table is tested.

- [ ] `session.ts`, a pure total table (unknown pairs no-op; the `fdt-state-machine.ts` style).
  - **States:** `idle`, `pinning{ afterLoad, manual: boolean, deadline | null }`, `pinned{ baseline }`, `result{ baseline | previous, current }`, `mismatch{ baseline, current }`, `restored{ loadId }`, `failed{ cause }`.
  - **Events:** `pin{ currentLoad }` (only while the page is settled; otherwise the Pin button is disabled with "Wait for the page to finish loading"), `reload-failed`, `load{ fingerprint }`, `compare-anyway`, `clear` (also Cancel), `tick{ now }`.
- [ ] Rules:
  - **Pinning:**
    - `pinning` + `load` (id ≠ `afterLoad`) → `pinned`, whatever its URL (a redirect is fine; the pin shows its URL). Mismatch is judged at compare time, never during pinning.
    - `reload-failed` → `pinning{ manual: true, deadline: null }`: the manual path never times out.
    - Our own reload gets a 30 s deadline → `failed('timeout')`.
  - **New loads:**
    - A new load of the baseline's address → `result` vs baseline.
    - Another address → `mismatch` (Compare anyway / Pin this load).
    - With no baseline, compare vs `previous` of the same address, else stay `idle`. **The baseline stays until Clear or a new Pin.**
  - **Restores:** any load id already seen (bfcache) → `restored`; `previous` is not updated.
  - **Repeat reloads:** "Reload and compare" uses the pin's reload mode.
- [ ] `references.ts`:
  - `previous` = a map of normalized address → last fingerprint, LRU ≤ 8 addresses;
  - `baseline` = the pinned fingerprint.
- [ ] Tests: the whole table, including the redirect pin, manual pin without timeout, A → B → A (compares A with A), bfcache seen id, Cancel mid-pin, pin refused while refreshing.

## P25F — Panel wiring

### P25F.1 — Page facts (done by P24B.1)

`pageUrl`, `loggedIn` and `delivery` (with `htmlFrom`) come from [P24B.1](./24-phase-24-cache-copies.md#p24b1--pageurl-loggedin-delivery-in-fdtdata); if P24 hasn't landed, implement them here, unchanged.

### P25F.2 — Store, reload mode, engine loading

Deps: P24B.1, P25B, P25E. Size: m. Difficulty: medium. **Goal:** every load is fingerprinted and fed to the machine without growing the start set. **Done when:** the store passes its transition tests and the start set is unchanged except the store shell.

- [ ] A **compare store shell** on the panel start set observes `pageIdOf` at `pageSettledOf`.
  - The **engine** (builder, identity, diff, summary) is a chunk fetched with `prefetchWhenIdle` (`utils/chunk-loader.ts`).
  - Until it loads, the shell keeps at most the raw `FdtData` of the current and the previous load. On load it fingerprints them, then drops the raw refs.
- [ ] `reloadInspected(options?)` gains an options parameter; Pin and "Reload and compare" pass `{ ignoreCache: true }`; other callers stay unchanged.
  - The mode is **never** recorded from the option (Firefox can't confirm it); `htmlFrom` is read from the delivery fact.
  - Check on the docker edge-layer fixtures whether a host layer reacts to the reload's `no-cache` request header. If one does, the conditions line names it.
- [ ] Tests: store over fake data-store transitions (load, refresh, navigation, bfcache id, a stopped load that never arrives); engine-not-loaded buffering; reload options pass-through; existing reload tests untouched.

## P25G — Compare page UI

### P25G.1 — Route, entries, states

Deps: P25D, P25F.2. Size: m. Difficulty: medium. **Goal:** the page exists with every non-result state. **Done when:** route, palette rows, nav count and states tested; the chunk is lazy.

- [ ] One `ROUTE_IDS` row (Diagnose, `canvas: 'split'`) + one `LAZY_PAGE_LOADERS` row; `pages/compare/compare.ts` → `chunks/compare-*.js` with `required` budget rows (both builds).
- [ ] Additive nav contract: `NavLiveStateSelector` gains an optional second argument `context: NavLiveContext` (`{ compare: CompareSummary | null }`). Existing selectors are unchanged. The Compare row shows "3 changes" (warn when there are possible problems), empty otherwise (UX-D2).
- [ ] Panel palette rows: Pin as baseline · Reload and compare · Compare with previous load · Clear baseline.
- [ ] States from the table except the result.
- [ ] Tests: registry rows, palette rows, nav selector with/without context, each state; `panel-boot` start set unchanged except the store shell.

### P25G.2a — Shared compare pieces (`components/compare/`)

Deps: P25D. Parallel: P25G.1. Size: s. Difficulty: medium. **Goal:** presentational pieces both the panel and the P26 drawer can render. **Done when:** pieces + tests in `components/compare/`.

- [ ] Build in **`components/compare/`** from day one (no later promotion):
  - change chip, reading chip, delta text, section header, compare row, conditions line;
  - inputs only `lib/page-compare` types; uses only `components/ui` (no Kobalte), never the panel list kit.
- [ ] Each element carries stable `data-fdt-compare-*` hooks next to its Tailwind classes, so a shadow-root surface without Tailwind (P26 drawer) can style them with its own CSS (the command-palette precedent).
- [ ] Tests: render per kind/reading; hooks present.

### P25G.2b — Result list

Deps: P25G.1, P25G.2a. Size: m. Difficulty: medium. **Goal:** the result view. **Done when:** facet, list, detail and perf tested; §D receipted.

- [ ] The Change facet (counts as labels) + one `virtual-list` with sticky section headers (`stickyIndexes`) + master–detail (`pages/resource-list/master-detail.tsx`), selection `section:key`.
- [ ] Tests:
  - facet counts;
  - filtered-empty (S-1);
  - selection survives refresh (S-2);
  - detail before/after;
  - 5 000-row fixture without long tasks (P-3, `vitest.shared.ts` guards).
- [ ] §D (D-1 320–1920 both palettes, D-2, D-5, D-6); budgets.

### P25G.2c — Copy

Deps: P25G.2b. Size: xs. Difficulty: low. **Goal:** support can paste a comparison. **Done when:** copy text tested.

- [ ] "Copy changes": summary + changed rows as text, redacted, with the export redaction notice.

### P25G.3 — Detections notice

Deps: P25G.2b. Size: xs. Difficulty: low. **Goal:** reverify in ≤ 1 interaction. **Done when:** shown/hidden tested; start delta receipted.

- [ ] Under the overview tiles, only when the current comparison has changes:
  - `3 changes since the previous load · View changes`;
  - or `… since the baseline · View changes`.

  One link, no dismiss.

## P25H — Live tier

### P25H.1 — Live facts + sections

Deps: P25A.4, P25C.1. Parallel: P25G. Size: m. Difficulty: high. **Goal:** errors, vitals, LCP, runtime and stylesheets compared honestly. **Done when:** each section's goldens and not-comparable paths pass.

- [ ] One page-side ask returns the live facts once `settleState(…, LIVE_TIER)` is `settled` (or `timeout` → "not comparable (page never settled)"): interaction recorded, `allScriptsLoaded`, undefined references, vitals, LCP element, script runtime states, stylesheet inventory.
- [ ] Sections (`tier: 'live'`), all with `comparableWhen` = same interaction state:
  - `errors` (a new undefined reference is a possible problem);
  - `vitals` (LCP/CLS/INP from `lib/web-vitals`, TTFB from `lib/lcp-analysis`; "Same" inside the band; LCP/CLS/INP band crossings always shown);
  - `lcp` element identity (a change is a structural signal);
  - `runtime` (a new `failed` is a possible problem);
  - `styles` (keyed by P25A.2).
- [ ] Honesty line per timing section: "1 load each side; small timing differences are normal variation."
- [ ] Tests: goldens per section; interaction mismatch → not comparable; timeout path.

### P25H.2 — Noise calibration

Deps: P25H.1. Size: s. Difficulty: medium. **Goal:** measured noise values. **Done when:** `noise.ts` updated with a receipt here.

- [ ] Docker site, 3 pages (cached home, uncached page, Delay JS page), 10 consecutive pinned-mode reloads each → 9 consecutive pairs per page.
  - abs floor = p95 of `|Δ|`;
  - rel floor = p95 of `|Δ| / median`;
  - each taken as the max across pages.
- [ ] Acceptance: rerun 10 identical reloads; ≥ 95 % of consecutive pairs must read **Same**.

## P25I — Optional: survive DevTools close

Deps: P25G.2b, Q4 = yes. Size: s. Difficulty: medium. **Goal:** references outlive the panel. **Done when:** mirror tested incl. quota failure.

- [ ] Per-tab `storage.session` mirror of `baseline` + `previous`: LRU ≤ 4 tabs; `tabs.onRemoved` cleanup; validated on read.
- [ ] Adds the state "Baseline can't be read (made by an older version)" + [Pin this load].
- [ ] Quota error → drop the mirror, keep memory, log once; never crowd exclusion sessions.

## P25J — Optional: repeat ×N

Deps: P25H.2. Size: m. Difficulty: medium. **Goal:** timing verdicts. **Done when:** verdict rule + confirm line tested.

- [ ] "Reload 5 times and compare medians": sequential reloads in the pin mode; verdict = range separation **and** beyond noise; a confirm line names the page-view cost.

## P25K — "Cache lost on your last loads" hint (zero requests)

Deps: P25E, P25G.3, P24E.1. Size: xs. Difficulty: low. **Goal:** spot a cache that doesn't survive between visits from loads the user already makes, with no extra requests. **Done when:** rule + notice tested.

- [ ] `references.ts` also keeps, per address, the cache samples of the last 4 loads: the same classification as the P24E samples (`stored(stamp)` / `unstamped` / `no-signature`), plus `Date` and load time; numbers only, same LRU.
- [ ] Rule in `lib/page-compare/rebuild-hint.ts`: reuse P24E.1's **cache-lost event** function (one declaring site). Fire when ≥ 2 events occur among the last ≥ 3 loads of one address, all within **2 min**, none restored from the back/forward cache and none from the browser cache.
  - The window keeps the usual support loop (clear the cache, reload) from firing it: one event.
- [ ] The Detections notice shows `The cached copy was lost on each of your last 3 loads · Test cache reuse` **instead of** the P25G.3 changes line (one line; the problem wins). The link runs the [P24E](./24-phase-24-cache-copies.md#p24e--cache-reuse-test) test.
- [ ] Tests: event boundaries; window edge; restored/browser-cache loads ignored; precedence over the changes line.

## P25.1 — Acceptance

Deps: P25G.3 (+ P25H for the live tier). Size: m. Difficulty: medium. **Goal:** end-to-end proof on the docker site. **Done when:** every scenario green; docs condensed.

- [ ] e2e:
  1. Pin → `wp-cli` toggles Delay JS → Reload and compare: Delay JavaScript execution changed, N scripts now delayed.
  2. Purge → reload: cache regenerated; reload again: cached.
  3. Exclusion Builder Apply arrives as the next load, compared, with the conditions line.
  4. A → B → A: Previous load compares A with A.
  5. Baseline on A, load B: mismatch → Compare anyway.
  6. Back/forward → restored state.
  7. Reload unavailable → manual pin, no timeout.
  8. Stopped load → no new load arrives; the previous comparison stays.
  9. Panel reopen → no reference (unless P25I).
  10. Three reloads of `/fdt-rebuild/` within 2 min → the P25K hint.
- [ ] Budgets, §D, README/master rows; condense into a completed record.

## Order and parallelism

`P25.0 → (A.1 ∥ A.2 ∥ A.3 ∥ A.4) → B → C.1 → (C.2 ∥ C.3 ∥ D) ; E ∥ B–D ; G.2a after D`
`→ F.2 → G.1 → G.2b → (G.2c ∥ G.3) ; H.1 after A.4 + C.1 → H.2 → (I, J optional) → P25.1` · K after E + G.3 + P24E.1

## Risks

| Risk                                                              | Mitigation                                                                                                 |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| False "changed" noise (nonces, volatile headers, renamed bundles) | Masked hashes, volatility table, minify recovery; noise hidden + counted; goldens from real docker renders |
| Condition changes read as site changes                            | Conditions strip first; `comparableWhen`; `unknown` silent                                                 |
| Live data read at different moments                               | Live tier only at `LIVE_TIER` settle under the same interaction state                                      |
| Truncated lists fake removals                                     | Never classify past a cap; stopped loads are never captured                                                |
| Timing deltas over-read                                           | Noise table, "Same" with no tone, honesty line; verdicts only with repeat ×N                               |
| Panel start budget                                                | Store shell only on start; engine idle-prefetched; route lazy                                              |
| Privacy                                                           | Hashes only; redaction re-run; memory (or `storage.session`) only; export notice                           |
| Uncommitted navigation work                                       | P25A–E are pure and independent of it; P25F.2+ waits for it                                                |
