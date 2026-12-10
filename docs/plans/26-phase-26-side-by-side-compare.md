# P26: Side by Side compare — view modes, data and measured metrics

## TLDR

Side by Side shows the page as served (**Cached**) next to `?nowprocket` (**Not cached**). P26 adds (all in 3.1.0, built in this order):

1. **View modes (P26A), no permission:** a View control `Side by side · Swipe · Fade · Difference`.
   - Swipe, Fade and Difference stack the two live frames in one box (CSS only: `clip-path`, `opacity`, `mix-blend-mode: difference`; verified in Chromium 159 across same-origin, scaled, cross-site and top-layer frames).
   - Stacked halves are non-interactive and scroll together at the **same pixel offset** (today's sync is proportional, which misaligns any pair whose heights differ).
2. **Data compare, "Quick look" (P26C):** the [P25](./25-phase-25-compare.md) engine runs over both halves with a `cached-vs-not-cached` expectation table.
   - **Possible problems** come first (an error only on Cached, a lazy-loaded LCP element, more render-blocking files, worse CLS); **Expected (WP Rocket)** rows fold at the end.
   - Shown in a drawer in the overlay, so it works without DevTools. Timings from the shared load are **Rough (loaded together)**, never a verdict.
3. **Measure (P26F):** sequential alternating reloads, one half at a time, N = 5 per side; median + range; a verdict only when the ranges separate **and** the gap beats the noise band.
4. **Find changes (P26E):** on demand, both halves are aligned and captured at the same instant, then diffed in the background. Numbered **areas** are outlined on both halves, each explained from the DOM ("Image: LazyLoad placeholder on Cached").
5. **Frame error capture (P26D):** errors raised inside each half, so "an error only on Cached" becomes a possible problem.

Everything ships in **3.1.0**, Firefox included: same code paths with feature checks; the owner runs the Firefox checklist at the end (P26.1).

Status: **owner gate answered 2026-12-10** (all recommendations accepted; Find changes in 3.1.0). Reverses the 2026-11-09 drop of P14.5 T1 "This page ± cache".

**Stack:** the installed one (as [P25](./25-phase-25-compare.md#tldr)) + **`pixelmatch` 8.0.0** (npm `latest`, ISC, `index.js` with no imports; its `pngjs` dependency is CLI-only and never bundled), background bundle only, P26E. **New permission:** `activeTab` (P26E; no install warning).

## Verified facts (2026-12-10)

**SBS today** (`entrypoints/isolated.content/side-by-side/*`, `lib/side-by-side/*`; [record](./completed-side-by-side.md)):

- One shadow-root overlay, raised into the top layer on each open; plain CSS (`side-by-side.css`), no Tailwind, no Kobalte.
- Two unsandboxed iframes; `src` set after the size-gate latch.
- Side labels `SIDE_COPY` = **Cached** / **Not cached** (`ui.tsx`).
- The bar holds 3 switches + Close and has no width rule (no `@media`/`@container`).
- The isolated script is **top-frame only**. It reaches the halves through `contentWindow.document` (`sync-session.ts` `windowOf` + blocked flag); a cross-origin half is flagged once.
- `reloadFrame` (`index.tsx`) reloads the frame's current document, or re-assigns `src`.

**Scroll sync:**

- Sync is **proportional** (`lib/side-by-side/scroll-sync.ts` `computeSyncTarget`).
- Zero range on either side returns `null`. An absolute mapping must instead map an unscrollable source to `y = 0`.

**Live view modes (Chromium 159, throwaway Playwright pages):**

- Difference blends live iframes, including transformed, cross-site and top-layer shadow-root frames.
- Swipe (`clip-path`) and Fade (`opacity`) work, and `clip-path` **hit-testing follows the clip** on iframes.
- **Trap 1:** a stacking context wrapping only the top frame disables the blend.
- **Trap 2:** a transparent page canvas gives false differences; an opaque backing fixes it.
- An `invert(1)` group gives "white = same".
- Swap is meaningless in Difference (`|a − b|` is symmetric).
- **Moving an iframe in the DOM reloads it**, so stacking must be CSS-only (same grid cell).
- `inert` on a frame's wrapper blocks mouse, wheel, Tab and keys into same-origin and cross-site frames.

**Shadow roots and budgets:**

- Tailwind classes do nothing in injected shadow roots (`command-palette.content/palette.css` header).
- `components/ui/choice-group.tsx` is Kobalte + Tailwind, so it is unusable in the overlay.
- A runtime content script mounts **its own** shadow root (`command-palette.content/index.tsx`) and publishes a validated bridge on the isolated world's global (`lib/page-commands/palette-bridge.ts`).
- Cross-entrypoint imports are lint-banned (`eslint.config.js`), and content scripts are self-contained bundles, so code reused by a second entrypoint ships twice.
- Budgets at 2026-12-10: `isolated.js` 211,093 B vs the 211.2 KiB row (≈ 5.1 KiB raw, ≈ 1.8 KiB gzip headroom); Chromium `background.js` 355.0 KiB vs 360.
- `processSerializedPage` (`data-hub.ts`) is an exported, near-pure page pass already inside `isolated.js`.

**Frame metrics (throwaway extension, Chromium 159):**

- The top isolated world can read a same-origin half's `contentWindow.performance` and construct `new contentWindow.PerformanceObserver(…)` with `buffered: true`. LCP is observer-only.
- A CSS-scaled frame reports the same LCP element and time (size × k²).
- A frame outside the viewport, at `opacity: 0` or `display: none` gets **no FCP/LCP**.
- Long tasks from every same-origin frame appear in every frame's observer: not attributable per half when loaded together.
- Concurrent loads skew timing heavily (identical pages: DCL 269 vs 754 ms).
- The HTTP cache is partitioned by top-level site: the Cached half reuses assets the host page loaded; Not cached starts cold.

**Delay JS** (WP Rocket 3.24.1 `assets/js/lazyload-scripts.min.js`):

- Starts on `keydown`, `mousedown`, `mouseup`, `mousemove` (the **second** one; the first is ignored), `touchstart`/`touchmove`/`touchend`/`touchcancel`, `wheel`, `click`, `dblclick`, `input` and `visibilitychange`. `keyup`/`mouseover`/`mouseout` are listened to but never start it.
- No `isTrusted` check; listeners on `window`.
- Once run, it **removes its markers** (`type`, `data-rocket-type`, `data-rocket-src`). So a DOM serialized after it no longer shows what WP Rocket delayed.
- Hovering one half starts it **on that half only**.

**Capture (P26E):**

- `tabs.captureVisibleTab` needs `<all_urls>` or `activeTab`; the shipped host permissions are refused. Quota 2/s; PNG must be requested.
- `activeTab` is granted only by an action click, a context-menu click, a `commands` shortcut or the omnibox, never by an in-page click or the palette's in-page chord. The toolbar click opens the on-page palette (`entrypoints/background/toolbar-click.ts`). Firefox ends the grant on any new top-level document.
- The MV3 service worker decodes a 2560×1600 PNG via `createImageBitmap` + `OffscreenCanvas` in ~11–18 ms.
- Naive crop math misregisters halves by 1 device px (5 % of pixels differ on identical pages at DPR 2), and scaled presentations at fractional DPR leave ~3 % residue.

**Frame error transport:** the existing window bridge posts to its **own** window (`@webext-core/messaging/page`), so a MAIN script in a half has no listener today.

**Firefox:** no LayoutShift, Long Tasks or LoAF; LCP since 122; `scripting.registerContentScripts` exists in MV2 (102+).

**Unverified (owned by a phase):**

- Firefox: blend, frame access, frame observers through Xray, MAIN registration → P26.1.
- The frame `DOMContentLoaded` capture method → P26C.0.
- The synthetic Delay JS start from the isolated world → P26B.2.
- Real HiDPI capture → P26E.
- Whether `<all_urls>` adds an install warning beyond the shipped all-sites host access (moot: `activeTab` chosen, Q13).

## P26.0 — Owner gate (answered 2026-12-10) + binding docs

Deps: —. Size: xs. Difficulty: low. **Goal:** binding docs for the answers. **Done when:** SB-D17 added; master + P14.5 revision lines written.

- [x] **Q1** T1 reversal: **yes** (dated revision in P14.5 + master §4).
- [x] **Q2** Scope for **3.1.0: A, B, C, D, E and F** (owner: Find changes in 3.1.0).
- [x] **Q3** Names: `Side by side · Swipe · Fade · Difference`.
- [x] **Q4** Stacked box = **one column width**.
- [x] **Q5** View mode **not persisted** (always opens in Side by side).
- [x] **Q6** Difference legend: **black = same**.
- [x] **Q7** **Run delayed JavaScript** offered as an action, **off by default** for Quick look and Measure. Find changes runs it in both halves only when the user ticks it in its menu.
- [x] **Q8** Frame error capture: **yes**.
- [x] **Q9** Measure: N = 5 per side, 14–18 page views, confirm line; **allowed in phone mode**.
- [x] **Q10** **Drawer only** (no panel view of Side by Side data).
- [x] **Q11** Firefox: **implement every feature correctly for Firefox** (feature checks, per-browser seams); the owner runs the Firefox checklist at the end. A failed item is fixed, or hidden on Firefox with a reason, before 3.1.0.
- [x] **Q12** Release: **3.1.0**.
- [x] **Q13** Find changes permission: **`activeTab`** (least privilege, no install warning), with the toolbar-click route in P26E.1 for tabs that lack the grant. `<all_urls>` was rejected: it is broader than needed, and whether it adds a warning on update is unverified.
- [ ] Add **SB-D17 Compare modes** to [design decisions](./design-decisions.md): modes, stacked geometry, inert halves + absolute sync, the bar fold rule, Find changes' capture rules, drawer words (from P25's table).

## Design

### Bar (SB-D2/D3 spirit; L-2/L-4 at the host's narrowest viewport)

- **Wide (≥ 720 px host width):** View (native radio group styled as a segmented control in `side-by-side.css`) · Sync scroll · Mobile comparison · Desktop width · **Find changes** · **Compare** (drawer toggle) · Close.
- **Below 720 px:** the three switches move into a **Settings** menu (a native `<details>` popover in the bar); View stays; Find changes and Compare become icon buttons with names (`title`).
- **Below 480 px:** View becomes a native `<select>`.
- **Mode extras** sit in a second, thin row under the bar, only in their mode:
  - Swipe: divider range;
  - Fade: opacity range;
  - Difference: legend "Black = same · bright = differs".
- Find changes results add one compact cluster to the extras row ("7 areas differ" · ‹ 2 of 7 › · Clear). Nothing else grows the bar.

### Stacked modes (Swipe, Fade, Difference)

- The two existing `.sbs-half` boxes stack in **one grid cell** (CSS only; frames never move or reload, asserted by frame `timeOrigin` in e2e). Both use one integer-sized fit (Q4).
- **Both halves are `inert`**, so hovering can't start Delay JS on one side and links can't navigate a half.
  - The overlay takes wheel and keyboard scroll over the stack and scrolls **both** halves to the same `y` (absolute mapping).
  - Sync shows on and disabled with the tooltip "Always on in Swipe, Fade and Difference".
  - One muted hint: "Scroll to compare. Switch to Side by side to use the pages."
- **Swipe:**
  - Cached on top, clipped at the divider.
  - The divider is driven by a range in the extras row (keyboard: arrows/Home/End, K-1) **and** a drag handle on the divider line (pointer capture).
  - **Swap** (which side is on top) exists only here.
  - Edge labels "◂ Cached | Not cached ▸".
- **Fade:** an opacity range "Cached ↔ Not cached", default 50. At 0 or 100 one half is invisible, so its frame gets no paint; never reload while stacked.
- **Difference:** the blend sits on the **outermost** stacked box of the top half, with an opaque backing (the frame's computed root background, white fallback).
- **Phone:** both layers inside one phone box. **Desktop width:** both share the fit.
- **PSI mode:** View, Compare and Measure are hidden, as the switches already are.

### Compare drawer (P26C)

- A separate runtime-script surface docked at the overlay's bottom.
  - It raises itself above the overlay after each overlay raise (top-layer order).
  - Through the bridge, it shrinks the frames area by its height: existing ResizeObserver rescale, no reload.
- **Header:** "Compare · Cached vs Not cached" + **Re-run** + **Copy**. Measure (P26F) adds **Measure**.
- **Body:** the P25 pieces (`components/compare/`, styled via their `data-fdt-compare-*` hooks with the drawer's own CSS) in two groups:
  - **Possible problems** first;
  - **Expected (WP Rocket) (n)** folded at the end.

  A row no rule covers stays **Changed** (neutral).

- **Metric rows:**
  - ≥ regular width: Metric · Cached · Not cached · Difference · Reading.
  - Compact: line 1 metric + reading chip; line 2 "Cached x · Not cached y · Δ".
- **Context line:** frame size + scale · "loaded together" or "one at a time" · cache warmth · "frames, not real tabs".
- Words come from P25's table only.

### States (S-1)

| Surface      | States                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| View modes   | Normal · half cross-origin ("not synced (different origin)"; Difference still blends pixels)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Drawer       | Reading (skeleton) · ready · half cross-origin ("The Not cached half couldn't be read: it's on another origin") · **Delayed scripts ran on one side only** (a condition line + Re-run) · half not loaded / never painted ("Not read") · measuring ("Not cached · run 2 of 5") · partial ("3 of 5 runs kept: the tab was hidden") · failed + Retry · aborted (overlay closed) · "Not measured in Firefox" per row                                                                                                                                                                                                                                                |
| Find changes | Idle · preparing/capturing/comparing (busy, real wait) · result "7 areas differ" or "No visible differences in this view" (scope: "visible area · compared at 56 %") · outdated (scroll, resize, mode or reload: outlines cleared, "Outdated · Find again") · needs permission ("Click the WP Rocket toolbar button once to allow capturing this tab"; the next toolbar click runs Find changes) · tab not in front ("Keep this tab in front while capturing") · quota (one auto-retry after 600 ms) · still changing ("Parts kept moving; they're ignored", hatched) · half cross-origin (unavailable: "Find changes needs both halves on this site's origin") |

## P26A — View modes

### P26A.1 — Scroll mapping strategies

Deps: —. Parallel: P26B.1. Size: xs. Difficulty: low. **Goal:** a pixel-aligned mapping beside the proportional one. **Done when:** both mappings unit-tested; shipped behavior unchanged.

- [ ] `computeSyncTarget(source, target, mapping: 'proportional' | 'absolute')` with one mapping table. `absolute` = the source `y` clamped to `[0, target.range]` (an unscrollable source maps to 0). The default stays proportional.
- [ ] Tests: equal/unequal ranges, clamp, zero ranges per mapping, idempotence; the existing tests unchanged.

### P26A.2 — View-mode machine

Deps: P26A.1, P26.0. Size: s. Difficulty: low. **Goal:** one pure source of per-mode behavior. **Done when:** every row tested.

- [ ] `lib/side-by-side/view-mode.ts`: mode × PSI × presentation → `{ stacked, mapping, syncForced, inert, extras, swap }`. Not persisted (Q5).
- [ ] Tests: every row; PSI hides; phone/desktop combinations.

### P26A.3 — Bar layout + View control

Deps: P26A.2. Size: s. Difficulty: medium. **Goal:** a bar that fits every host width. **Done when:** fold rule + control tested; D-1 receipts.

- [ ] Native radios styled as a segmented control (`side-by-side.css`, tokens only, like the shipped `.sbs-switch`); a `<select>` below 480 px; the Settings `<details>` menu below 720 px; the extras row.
- [ ] Tests: the control drives the machine; fold thresholds (container size via the overlay's own `@container`).
- [ ] §D: 320/480/768/1280+, both palettes, reduced motion. Isolated budget row (raw + gzip) measured; raise per the budget rule.

### P26A.4 — Stacked layout + Swipe

Deps: P26A.3. Size: m. Difficulty: medium. **Goal:** Swipe works on live frames with no reload. **Done when:** e2e green.

- [ ] Same-cell stacking via CSS classes from the machine; `inert` halves; overlay wheel/keys → absolute scroll of both; divider range + handle + Swap.
- [ ] e2e on the docker site:
  - mode switch keeps both frames' `timeOrigin`;
  - Swipe clips and its hit-testing follows the clip;
  - inert halves ignore hover (Delay JS stays pending on both, read via script runtime states);
  - absolute sync on unequal heights;
  - back to Side by side restores proportional sync and the user's switch state.

### P26A.5 — Fade + Difference

Deps: P26A.4. Size: s. Difficulty: medium. **Goal:** the two remaining modes. **Done when:** pixel-sample e2e green.

- [ ] Opacity range; blend on the outermost box + opaque backing; legend.
- [ ] e2e pixel samples on a docker fixture page whose `?nowprocket` render differs in one known box (mu-plugin fixture): black outside it, colored inside. Both traps pinned: no wrapper stacking context on the top half; a transparent-canvas page reads black where equal.
- [ ] Firefox: same code; the owner checks Difference colors in the P26.1 checklist (Q11).

## P26B — Frame access, settle, prepare

### P26B.1 — Frame access + settle adapter

Deps: P25A.4. Parallel: P26A. Size: s. Difficulty: medium. **Goal:** one safe way to read a half and to know it has settled. **Done when:** adapter tested with fake windows.

- [ ] Promote `windowOf` + the blocked flag from `sync-session.ts` to `side-by-side/frame-access.ts` (same entrypoint); sync uses it unchanged.
- [ ] A DOM adapter fills `settleState`'s signals per half (frame-window observers; Firefox has no layout shift, so resource quiet only) for the `VISUAL` and `LIVE_TIER` profiles.
- [ ] Tests: cross-origin → blocked; each signal; timeout honest ("Still changing").

### P26B.2 — Prepare actions

Deps: P26B.1. Size: s. Difficulty: medium. **Goal:** symmetric, opt-in "run delayed JavaScript" and "pause animations". **Done when:** e2e proves both halves start, or the feature is dropped.

- [ ] `DELAY_JS_START_EVENTS` in `lib/wp-rocket/constants.ts`: the **start** set from the facts, not the listened list.
  - Prepare dispatches `mousedown` + `mouseup` on **each frame's `window`** (never on an element).
  - Pause animations: `getAnimations()` pause; videos paused; resume on leave.
- [ ] e2e on a Delay JS page: delayed scripts leave `pending` in **both** halves. **If they don't (isolated-world dispatch not accepted), stop:** report to the owner, and Prepare is removed from scope.

## P26C — Data compare: Quick look

### P26C.0 — Spike: capture a half at its own `DOMContentLoaded`

Deps: P26B.1. Size: s. Difficulty: high. **Goal:** pick, with evidence, how the top isolated world gets each half's **served** document (after the half's scripts run, Delay JS and LazyLoad rewrite it). **Done when:** a recorded decision here, with the e2e probe that proved it.

- [ ] Candidates, in order:
  1. after setting a half's `src` (or reloading it), poll `frame.contentDocument` every task until a new document in `readyState === 'loading'` appears, then listen for its `DOMContentLoaded` and serialize;
  2. a dynamically registered isolated-world script for the halves (`registerContentScripts`, `allFrames`, per-open id, gated by a `data-fdt-sbs` attribute on the iframe element read via `frameElement`) that serializes at its own `DOMContentLoaded` and hands the text to the top world through a verified channel.
- [ ] Exit criteria:
  - the captured text equals the served document on 20 consecutive loads of the docker Delay JS page, cached and not cached;
  - no host-page breakage;
  - Firefox behavior noted.

  A late capture (missed `DOMContentLoaded`) must be **detected**, never silent: that half's structural sections read **Not read**.

### P26C.1 — Frame reader (in `isolated.js`)

Deps: P26C.0, P25B. Size: m. Difficulty: medium. **Goal:** two fingerprints, one per half. **Done when:** reader tested; isolated budget receipted.

- [ ] The reader lives in `entrypoints/isolated.content/side-by-side/`, beside the hub's `processSerializedPage`, so the detection engine **never ships twice**.
  - Structural: run `processSerializedPage` on the C.0 capture.
  - Live, at `LIVE_TIER` settle: the frame window's buffered observers give the LCP element + time, FCP, CLS (Chromium), navigation TTFB, resource counts / encoded bytes / render-blocking; plus the Delay JS start state per half.
  - Output: `buildFingerprint` with `source: 'frame'`. Headers read **Not read** (header capture is main-frame only).
- [ ] The bridge (P26C.3a) exposes `readHalves()`, `rerun()`, `frames()`.
- [ ] Tests:
  - fake frame windows;
  - scaled frame (element identity, never size);
  - hidden/out-of-view → `no-data('not-painted')`;
  - cross-origin → `unavailable`;
  - late capture → **Not read**.
- [ ] Budgets: isolated row raw + gzip measured; raise per the budget rule (cause in the commit).

### P26C.2 — `cached-vs-not-cached` expectations

Deps: P25D. Parallel: P26C.0, P26C.1. Size: s. Difficulty: medium. **Goal:** real problems first, by-design differences folded. **Done when:** every rule tested.

- [ ] Add the kind to `lib/page-compare/expectations.ts`. Thresholds come from `noise.ts`.

  | Row                                              | Expected (WP Rocket)   | Possible problem when                                                                                                     |
  | ------------------------------------------------ | ---------------------- | ------------------------------------------------------------------------------------------------------------------------- |
  | Cache state (Cached half)                        | Cached                 | Not cached → every timing row reads "Cached half wasn't a cache hit"                                                      |
  | Delay/defer/minify/combine states, renamed files | Expected               | —                                                                                                                         |
  | Images lazy vs eager                             | Expected               | —                                                                                                                         |
  | LCP element                                      | Same                   | The Cached LCP element is lazy-loaded (`loading=lazy`, `data-lazy-src`, rocket lazyload class, read from the C.0 capture) |
  | Undefined references / uncaught errors (P26D)    | None new on Cached     | Any Cached-only error                                                                                                     |
  | Render-blocking count                            | Cached ≤ Not cached    | Cached more                                                                                                               |
  | CLS (Chromium)                                   | Cached ≤ Not cached    | Cached worse beyond the band and in a worse rating band                                                                   |
  | TTFB / FCP / LCP                                 | Cached better or equal | Measure only: Cached slower beyond the band while a cache hit                                                             |
  | DOM nodes                                        | Same within the band   | Cached fewer beyond the band → info "content missing?"                                                                    |
  | Anything else                                    | —                      | Changed (neutral)                                                                                                         |

- [ ] Delay JS asymmetry: when delayed scripts started on one half only → a condition "Delayed scripts ran on Cached only" + Re-run; the affected sections read not comparable.
- [ ] Tests: each rule; uncovered rows neutral; Expected rows can never become problems; the asymmetry path.

### P26C.3a — Runtime-script host + bridge

Deps: P26C.1. Size: s. Difficulty: medium. **Goal:** pages pay nothing until the first Compare click. **Done when:** injection, bridge validation and layering tested.

- [ ] `entrypoints/sbs-compare.content/` (`registration: 'runtime'`), injected by the background on the first **Compare** click, modelled on the palette.
  - Bridge in `lib/side-by-side/compare-bridge.ts`: validated, dead-context aware; carries `readHalves`, `rerun`, `frames`, `reserveBottom(px)`, and lifecycle.
- [ ] Layering: the drawer raises after each overlay raise; `reserveBottom` shrinks the frames area (ResizeObserver rescale, no reload).
- [ ] `required` budget rows (both builds) for the new script.
- [ ] Tests: bridge validation (malformed/dead), layering order, reserve/release.

### P26C.3b — Drawer UI

Deps: P26C.3a, P26C.2, P25G.2a. Size: m. Difficulty: medium. **Goal:** the Quick look result on the page. **Done when:** e2e green; §D receipted.

- [ ] The drawer per [Design](#compare-drawer-p26c), using `components/compare/` with the drawer's own CSS for its hooks.
- [ ] Copy: redacted text + context line.
- [ ] e2e on the docker site:
  - drawer opens;
  - a render-blocking fixture yields a **Possible problem**;
  - delayed scripts are Expected;
  - cross-origin message;
  - asymmetry condition after hovering one half;
  - PSI hides.
- [ ] §D: host widths 320–1920, both palettes, reduced motion.

## P26D — Frame error capture (Q8)

Deps: P26.0 Q8, P26C.3a. Parallel: P26F.1. Size: m. Difficulty: high. **Goal:** errors from each half reach the drawer. **Done when:** spike decision recorded, capture tested on every exit path.

- [ ] **Spike first (transport):** the top isolated world adds a `message` listener on each same-origin `frame.contentWindow` per load. The MAIN script posts fire-and-forget batches with a namespace + per-open nonce; validated at the boundary. Record the result; if it fails, the alternative is bounded counts in a DOM attribute read at settle.
- [ ] Registration while an overlay is open: `scripting.registerContentScripts`, MAIN world, `allFrames`, `matches` = site origin, `runAt: document_start`, `persistAcrossSessions: false`.
  - **Id per tab + open** (two tabs on one site must not collide or unregister each other).
  - Registered and **awaited before the halves navigate**.
  - In-frame gate: `frameElement?.dataset.fdtSbs === <nonce>` (not `window.name`, which pages overwrite).
  - Reuses the undefined-reference shapes and counts uncaught errors without keeping messages.
  - "No capture" is distinct from "no errors".
- [ ] Unregister on close, invalidation, and a boot sweep.
- [ ] Firefox MV2: verify `world: 'MAIN'` registration support (unknown version) in P26.1; else the errors row reads "Not measured in Firefox".
- [ ] Tests: non-SBS frame inert; ordering; per-open ids; every unregister path; hostile messages.

## P26F — Measure

### P26F.1 — Run machine

Deps: P25A.3. Size: m. Difficulty: medium. **Goal:** a pure, honest measuring protocol. **Done when:** the full table is tested.

- [ ] `lib/side-by-side/measure-run.ts` states: `idle → warm-up → running{ side, k } → settling → done | partial | failed | aborted`.
  - Order: warm-up A, warm-up B (discarded), then `A B B A A B B A A B`.
  - Discard + retry once (≤ 2 per side) on: hidden, input reached a half, redirect to another origin, 20 s cap without `load`. Overlay closed → aborted.
  - Injected clock.
- [ ] Tests: every transition and discard reason.

### P26F.2 — Overlay wiring

Deps: P26F.1, P26C.1. Size: m. Difficulty: high. **Goal:** loads one half at a time, untouched by input. **Done when:** e2e green.

- [ ] Measure runs only in **Side by side** (both halves visible; stacked hides one).
  - Both halves `inert`; sync paused.
  - A new `navigateHalf(side, url)` (never `reloadFrame`, which reloads `about:blank`): the idle half → `about:blank` with "Measuring the other side"; the measured half → its URL.
  - Navigation type recorded.
  - At the end, restore both URLs (one unmeasured load each) and the sync state.
- [ ] e2e:
  - only one half loads at a time (frame `timeOrigin`s);
  - `inert` blocks pointer and keys into the frames;
  - close aborts and restores.

### P26F.3 — Results

Deps: P26F.2, P26C.3b. Size: s. Difficulty: medium. **Goal:** medians with honest verdicts. **Done when:** rendering + copy tested.

- [ ] Median, range and n per side; verdicts only from range separation **and** `beyondNoise`.
- [ ] Confirm line before starting: "Loads each side 7 times, one at a time (up to 9 if a run is disturbed). About 1–2 minutes; each load counts as a page view."
- [ ] Tests: each verdict; partial; copy.

### P26F.4 — Calibration

Deps: P26F.2. Size: s. Difficulty: medium. **Goal:** measured floors. **Done when:** `noise.ts` updated with a receipt.

- [ ] Identical-URL **control pair** (both halves the cached URL), 3 docker pages, 3 Measure runs each.
  - abs/rel floors = p95 of the control pair's median differences;
  - accept when control pairs read **Same** ≥ 95 %;
  - record the run duration.

## P26E — Find changes (3.1.0)

Verified constraints carried into every phase (audit 2026-12-10):

- Capture only works on pixel-aligned halves → **Side by side view only**, both halves at the same absolute `y`.
- Own UI must never appear in the capture.
- Naive crops misregister by 1 device px → register crops.
- `activeTab` needs a real gesture.
- pixelmatch's anti-aliasing check reaches 2 px → bands overlap ≥ 2 rows.

### P26E.1 — Capture service, `activeTab`, toolbar route

Deps: P26.0. Parallel: P26E.2. Size: s. Difficulty: medium. **Goal:** a safe capture of the visible tab, and a one-click path when the grant is missing. **Done when:** service + toolbar route tested; permission docs written.

- [ ] Add `activeTab` (both builds): why-comment in `wxt.config.ts`, a justification row in `store/listing.md`.
  - The usual open paths already grant it: the toolbar click that opens the palette, and the context menu. The in-page chord, the DevTools panel, PSI auto-open and the reload restore do not.
- [ ] Background message `captureCompareView({ nonce })` (validated contract in `lib/messaging/`):
  - checks before **and** after capture that the sender tab is active in its window and the page is visible;
  - `format: 'png'`;
  - one retry after 600 ms on the quota error;
  - typed errors `no-permission | not-visible | quota | failed`, classified from the browsers' messages: Chrome "Either the '<all_urls>' or 'activeTab' permission is required.", Firefox "Missing activeTab permission". Both strings are pinned in tests, with unknown messages → `failed`.
- [ ] **Toolbar route:** when a capture failed with `no-permission`, the background records "capture pending" for that tab in **`storage.session`** (the service worker / event page may sleep before the click), keyed by tab id with the overlay's open nonce.
  - `handleToolbarClick` (`entrypoints/background/toolbar-click.ts`, today a single path) gains one first branch: a pending entry for the clicked tab → ask that tab's overlay to run Find changes. The click itself grants `activeTab`.
  - If the overlay doesn't answer (closed, page changed), clear the entry and fall through to the existing palette path.
  - The entry is cleared on success, overlay close (a message from the overlay), tab removal, a top-level navigation (`tabs.onUpdated` with a new `url`) and background start (stale entries swept).
  - MV2/MV3 namespaces per the existing branch.
- [ ] Captures never leave the device, are never logged or stored, so no data-collection change.
- [ ] Tests:
  - fake `tabs`;
  - every error;
  - a single quota retry;
  - the pending entry set/cleared on success, overlay close, navigation, tab removal and start;
  - an unanswered overlay falls back to the palette;
  - the palette path unchanged without an entry.

### P26E.2 — Pure pixel diff engine

Deps: P26.0. Parallel: P26E.1. Size: m. Difficulty: medium. **Goal:** two half images → registered, de-noised, clustered areas. **Done when:** fixture-image tests + band hang guard pass.

- [ ] Add `pixelmatch` 8.0.0 (exact pin; imported only by `lib/visual-diff/`, lint-guarded like the other single-owner packages).
  - `THIRD_PARTY_NOTICES` picks it up from the module graph; confirm its licence file is found.
- [ ] `lib/visual-diff/`:
  - **crop geometry:** half rects → bitmap px via the measured scale `bitmap.width / innerWidth`, scrollbar gutters cut (`clientWidth`);
  - **registration:** search ±2 device px for the minimum-difference offset;
  - **banded diff:** a `pixelmatch` wrapper with ≥ 2 overlap rows, counting core rows only, yielding between bands;
  - **noise:** a mask from two captures ~600 ms apart (pixels moving within one half are ignored, via `ignoreMask`);
  - **clustering:** grid → merged, capped (≤ 50), sorted areas.
- [ ] Runs in the background: the Chromium SW uses `createImageBitmap` + `OffscreenCanvas` (verified ~11–18 ms decode for 2560×1600); the Firefox MV2 background page uses the same APIs.
- [ ] Tests:
  - fixture images: identical, 1-px misregistered identical, shifted band, inserted block, anti-aliased edge, animated region masked;
  - a band-timing hang guard through `vitest.shared.ts`.
- [ ] Budgets: Chromium + Firefox background rows (pixelmatch ≈ 5.8 KB), raised per the budget rule.

### P26E.3 — Capture pipeline in the page

Deps: P26E.1, P26E.2, P26B.1, P26B.2 (Prepare, when it survived its e2e; else the step is skipped and P26E.5 treats delayed widgets as "not run"), P26C.3a. Size: m. Difficulty: high. **Goal:** clean, aligned captures whose areas match what stays on screen. **Done when:** e2e (capture mocked at the background seam) proves alignment, own-UI hiding and the stale rules.

- [ ] **Unavailable** with a reason when either half is cross-origin: the top frame can't scroll it, so the halves can't be aligned ("Find changes needs both halves on this site's origin").
- [ ] Find changes lives in the runtime script host (P26C.3a). Flow:
  1. if stacked, switch to Side by side ("Find changes compares in Side by side");
  2. optional Prepare (Q7, unticked by default);
  3. set both halves to the same absolute `y` (clamped), through a **programmatic-scroll token** so it never marks results stale;
  4. `VISUAL` settle (after the scroll, so images it revealed have loaded);
  5. hide all own UI (outlines, drawer, extras, hints) with `visibility: hidden` (layout kept, so `reserveBottom` and the fits don't change);
  6. wait two frames;
  7. capture twice (~600 ms apart, within the 2/s quota);
  8. show the UI again;
  9. diff in the background;
  10. show the areas **at the aligned positions**. The halves stay where they were captured; no position restore.
  - A later user scroll, resize, mode change or frame reload makes the result Outdated (P26E.4).
- [ ] Equal integer half sizes during capture (round the fit, kept while the areas show).
- [ ] e2e:
  - aligned `y` equal on both halves;
  - visibility hidden during the capture call (layout box unchanged);
  - no Outdated from the alignment scroll; Outdated after a user scroll;
  - stacked → switched;
  - cross-origin → unavailable;
  - quota retry;
  - not-visible error.

### P26E.4 — Areas UI

Deps: P26E.3. Size: s. Difficulty: medium. **Goal:** areas read clearly and never lie. **Done when:** states + stale rules tested; §D receipted.

- [ ] Numbered outlines on **both** halves (token borders, never color alone: number + shape).
  - "7 areas differ" + ‹ n of N › (**highlights**, never scrolls: every area is in the captured view).
  - Expected areas (P26E.5) drawn dashed and left off the count ("+3 expected").
  - **Ignore this area** is session-local.
  - "Clear".
- [ ] Stale rules: scroll, resize, mode change, frame reload → outlines cleared instantly (M-3), "Outdated · Find again".
- [ ] Tests: every Find changes state; stale triggers; ignore; keyboard reachability of the stepper (native buttons).
- [ ] §D: host widths 320–1920, both palettes, reduced motion.

### P26E.5 — Explain an area

Deps: P26E.4. Size: m. Difficulty: medium–high. **Goal:** say what differs, not just where. **Done when:** each heuristic tested on fake documents.

- [ ] `elementFromPoint` at the area's center + corners in both halves (frame-local coordinates via the fit scale), ≤ 5 look-ups per area, ≤ 50 areas. Heuristics, first match:
  - missing/hidden (display/visibility/opacity);
  - LazyLoad placeholder or image not loaded (`data-lazy-src`, `naturalWidth`) → expected;
  - YouTube preview (`rll-youtube-player`) → expected;
  - delayed-script widget not yet run → expected (when Prepare was off);
  - size/position change;
  - font family differs;
  - background image missing.
  - Words come from `lib/wp-rocket` constants + P25's table. A cross-origin half: "different origin, no details".
- [ ] Tests per heuristic; expected areas never counted.

### P26E.6 — Calibration

Deps: P26E.3. Size: s. Difficulty: medium. **Goal:** no false areas on identical pages. **Done when:** the control receipt is recorded here.

- [ ] Identical-URL **control pair** (both halves the cached URL) × presentation (auto, desktop, phone) on the docker site. Areas must be 0 after registration and the noise mask. Record residual pixels.
- [ ] Owner: one HiDPI-screen run (P26.1).

## P26.1 — Acceptance + Firefox handover

Deps: the built phases. Size: m. Difficulty: medium. **Goal:** proof on real browsers. **Done when:** Chromium e2e matrix green; Firefox checklist results recorded and every failure fixed or hidden with a reason.

- [ ] Chromium e2e matrix: modes × presentation (auto/desktop/phone) × same/cross-origin; drawer; Find changes (mocked capture + one real-capture smoke if the harness allows it); Measure on one page.
- [ ] Firefox: automated `*.ff.ts` specs in the [P27 Firefox tier](./27-phase-27-firefox-browser-tests.md) (incl. the Difference blend pixels and `captureVisibleTab` after a toolbar click). Then an **owner checklist** with steps + expected results:
  1. view modes incl. Difference colors;
  2. Quick look drawer (frame access + observers through Xray);
  3. errors only on Cached (MAIN registration);
  4. Measure;
  5. Find changes from a toolbar-opened Side by Side and the "click the toolbar" route.

  Results go into [Firefox parity](./17-firefox-runtime-parity.md).

- [ ] Owner manual (Chromium): real toolbar-granted capture; HiDPI screen; a real site with Delay JS + RUCSS + LazyLoad.
- [ ] Budgets, §D, README/master rows; condense into a completed record.

## Order and parallelism

- `P26.0 → A.1 → A.2 → A.3 → A.4 → A.5` (can be built first; needs nothing from P25).
- `P25A.4 → B.1 (∥ A) → B.2`.
- `P25B + B.1 → C.0 → C.1 → C.3a → C.3b` (+ `P25D → C.2`, + `P25G.2a`).
- `D after C.3a (∥ F.1)`.
- `F.1 (after P25A.3) → F.2 (+ C.1) → F.3 (+ C.3b) → F.4`.
- `E.1 ∥ E.2 → E.3 (+ B.1, C.3a) → E.4 → E.5 ; E.6 after E.3`.
- Then P26.1.
- P26 does **not** wait for P25's panel UI or the navigation work: it needs P25A, P25B, P25D and P25G.2a only.

## Risks

| Risk                                               | Mitigation                                                                                                      |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Proportional sync breaks overlays                  | Absolute mapping forced in stacked modes; tests for both mappings                                               |
| Blend traps (stacking context, transparent canvas) | Blend on the outermost box + opaque backing; pixel-sample e2e                                                   |
| Delay JS asymmetry from hovering                   | Inert stacked halves; asymmetry condition + Re-run in Quick look; inert during Measure                          |
| Reading a rewritten DOM                            | C.0 spike captures the served document at its own `DOMContentLoaded`; a late capture reads Not read             |
| Misleading timings                                 | Quick look = Rough only; verdicts only from Measure's rule; context line                                        |
| Engine shipped twice / budgets                     | Reader stays in `isolated.js`; drawer UI in the runtime script; rows measured, raised per rule                  |
| Drawer covers the halves                           | `reserveBottom` shrinks the frames area; layering re-raised                                                     |
| MAIN registration footprint                        | Per-open id, attribute gate, awaited before navigation, swept                                                   |
| Bar clutter                                        | Fold rule (Settings menu < 720 px, icon buttons, select < 480 px), extras only in their mode                    |
| Firefox gaps                                       | Correct per-browser code + feature checks; per-row "Not measured in Firefox"; owner checklist before 3.1.0      |
| Capture misreads (alignment, own UI, DPR)          | Side by side only, same absolute `y`, hide class, crop registration ±2 px, noise mask, control-pair calibration |
| Missing `activeTab` grant                          | Clear state + toolbar route that grants and runs in one click                                                   |
