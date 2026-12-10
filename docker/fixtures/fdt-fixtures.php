<?php
/**
 * Plugin Name: Debug fixture scenarios
 * Description: Query-flag-driven problem injection for the front-end debugging site.
 *              Designed to never require admin-UI state: every scenario is a URL flag on
 *              any page, so runs reproduce identically after every reset.
 * Version:     1.3.0
 *
 * This must-use plugin injects the deterministic problems the debugging tool exists to
 * catch. It acts only on request data at render time: no options, no database writes, no
 * scheduled tasks — nothing to configure or reset between runs. The scenarios it serves
 * (one URL flag each, combinable on the same page):
 *
 *   ?fdt-error=reference    immediate `ReferenceError: X is not defined` at load
 *   ?fdt-error=reading      immediate `TypeError: Cannot read properties of undefined (reading 'X')` at load
 *   ?fdt-error=notfunction  immediate `TypeError: X is not a function` at load
 *   ?fdt-error=minified     immediate `ReferenceError: a is not defined` at load — the
 *                           single-letter name shape minified code produces, the word
 *                           the undefined-references card qualifies with its
 *                           minified-code note
 *   ?fdt-delay=1            three scripts handed to WP Rocket's Delay JS queue (the
 *                           delayed-execution reproduction, enqueue order = delay
 *                           execution order): one throws exactly when the delay queue
 *                           runs it, one completes benignly and tags its script element
 *                           `data-fdt-delay="executed"`, and one defines the thrown
 *                           name only LAST — it loaded too late for the call that
 *                           needed it, so the debugging tool's definition search
 *                           legitimately answers it (the found-verdict replay)
 *   ?fdt-wpr-versionless=1  WP Rocket's generator meta issued WITHOUT its version
 *                           stamp (the plugin's own
 *                           `rocket_display_meta_generator_content_version` filter
 *                           answered false for the request): other footprints are
 *                           untouched, so the page detects as present-but-versionless
 *   ?fdt-meta-off=1         WP Rocket's generator meta NOT issued at all (the plugin's
 *                           own `rocket_disable_meta_generator` filter answered true for
 *                           the request): an optimized, cached page whose features can
 *                           only be read from their markup — the tag-absent arm, distinct
 *                           from both the digits-free meta above and the `nowprocket`
 *                           bypass (which also skips optimization)
 *   ?fdt-white-label=1      WP Rocket's white-label build state for the request (the
 *                           plugin's own `WP_ROCKET_WHITE_LABEL_FOOTPRINT` constant): the
 *                           cache footer becomes `Cached for great performance` and no
 *                           generator meta is issued — the white-label tag-absent arm
 *   ?fdt-decoy=1            inert look-alike markup of five features this site cannot
 *                           (or does not) run — Remove Unused CSS and Load CSS
 *                           asynchronously (license-gated here), Preload Links,
 *                           Self-host Google Fonts and the CSS-background lazyload
 *                           container: while the meta is issued it must decide those
 *                           rows alone, and with `fdt-meta-off=1` the same markup is the
 *                           only evidence left
 *   ?fdt-no-store=1         WP Rocket processes the page but stores no cache file (the
 *                           plugin's own `do_rocket_generate_caching_files` filter answered
 *                           false, as managed hosts do): every response is a live render
 *                           with the unstamped footer. With `nowprocket` it is the
 *                           genuinely uncached bypass arm — without it, any `nowprocket`
 *                           URL carrying a cached query flag is stored and served stamped
 *
 * Two request-truth fixtures the side-by-side device-simulation rounds read (they echo
 * the request's own facts — per-request state, nothing stored, nothing to reset):
 *
 *   GET /wp-json/fdt/v1/ua-echo   a text endpoint echoing the request's `User-Agent`
 *                                 header (the marker line names the fixture). The site's
 *                                 compiled cache config rejects every `wp-json` request
 *                                 outright, so the echo is uncached by the plugin's own
 *                                 rule and reads the UA of exactly the request it served —
 *                                 the assert surface for what the network really carried.
 *   ?fdt-mobile-cache=1           forces WP Rocket's `do_caching_mobile_files` option on
 *                                 for the request (option-level filter). The flag is not
 *                                 in the site's `cache_query_strings`, so WP Rocket skips
 *                                 such a request entirely (no generator meta, no
 *                                 `wpr_mobile`/`wpr_desktop` marker, no cache footer);
 *                                 mobile-copy rounds use the plain URL with a phone UA.
 *
 * Two Priority-Elements knobs drive the beacon-matrix rounds (the beacon's `status` map
 * is what they move — same per-request pattern as the mobile-cache flag, nothing stored):
 *
 *   ?fdt-fonts-on=1               forces the opt-in `auto_preload_fonts` option on for the
 *                                 request, so the Preload-fonts factory runs with the site
 *                                 baseline (fonts off) untouched.
 *   ?fdt-oci-off=1                returns false from the `rocket_above_the_fold_optimization`
 *                                 filter for the request — the filter/helper disable path
 *                                 the plugin documents — so Optimize-critical-images never
 *                                 runs while its siblings behave normally.
 *
 * The `fdt-error` scripts stay out of WP Rocket's Delay/Defer handling via this plugin's
 * own exclusion filters below, so those errors fire at load time with no interaction; the
 * `fdt-delay` scripts stay in the delay queue so Delay JS exercises them. Unknown flag
 * values and flags on non-front-end requests are ignored outright: this is a front-end
 * render-time fixture and must never alter any other surface.
 */

declare( strict_types = 1 );

// Scenario flag names. The fixture assets live next to this plugin (the whole
// wp-content/mu-plugins tree in the compose stack comes from the fixture folder), so the
// URLs are built from this file's own location.
const FIXTURE_FLAG_ERROR = 'fdt-error';
const FIXTURE_FLAG_DELAY = 'fdt-delay';
const FIXTURE_FLAG_MOBILE_CACHE = 'fdt-mobile-cache';
const FIXTURE_FLAG_FONTS_ON = 'fdt-fonts-on';
const FIXTURE_FLAG_OCI_OFF = 'fdt-oci-off';
const FIXTURE_FLAG_VERSIONLESS = 'fdt-wpr-versionless';
const FIXTURE_FLAG_META_OFF = 'fdt-meta-off';
const FIXTURE_FLAG_DECOY = 'fdt-decoy';
const FIXTURE_FLAG_WHITE_LABEL = 'fdt-white-label';
const FIXTURE_FLAG_NO_STORE = 'fdt-no-store';

// The id stem every decoy script carries: the Delay JS exclusion list matches it over the
// script markup, so the decoys stay plain inline text the detection reads verbatim.
const FIXTURE_DECOY_STEM = 'fdt-decoy';

// The decoy markup, verbatim (one literal each, so the repo's text-contract test can run
// the detection engine over exactly these bytes). Every element is inert: an empty
// used-CSS style, two comment-only inline scripts, a hosted-font link whose unknown `rel`
// is never fetched (its href has no stylesheet extension, so WP Rocket's Minify CSS skips
// it too), and an empty hidden lazyload-background container.
const FIXTURE_HEAD_DECOYS = '<style id="wpr-usedcss"></style>'
	. '<script id="fdt-decoy-async-css">/* wprRemoveCPCSS */</script>'
	. '<script id="fdt-decoy-preload-links">/* RocketPreloadLinksConfig RocketPreloadLinksConfig */</script>'
	. '<link rel="fdt-decoy" data-wpr-hosted-gf-parameters="family=Decoy" href="/wp-content/cache/fonts/1/google-fonts/decoy">';
const FIXTURE_BODY_DECOYS = '<div id="wpr-lazyload-bg-container" hidden></div>';

// The fixed external-origin hint the beacon-page fixture carries: the Preconnect factory
// needs at least one non-site hostname on the page (link/script/iframe elements only) for
// its collecting phase to produce domains, and the host must stay unreachable so the hint
// is provably inert (never fetched, never breaks the page). `.invalid` is reserved for
// exactly this and never resolves.
const FIXTURE_EXTERNAL_ORIGIN = 'http://ExampleInvalidHost.invalid:8493';

// The request-truth endpoint: its namespace/route pair plus the marker string the body
// opens with (the round pins that marker to prove the served text is this fixture's).
const FIXTURE_REST_NAMESPACE = 'fdt/v1';
const FIXTURE_REST_ECHO_ROUTE = 'ua-echo';
const FIXTURE_UA_ECHO_MARKER = 'fdt-ua-echo';

/**
 * Map the `fdt-error` flag value to the asset that produces that exact error class.
 *
 * The asset stems double as the Delay/Defer exclusion patterns (matched as regexes over
 * the script markup by WP Rocket, without the `.js` suffix so the match also holds if the
 * minification pipeline renames the file to a `-<hash>` variant).
 *
 * @return array<string, string> Flag value => asset filename stem.
 */
function fixture_error_assets(): array {
	return [
		'reference'   => 'fdt-error-reference',
		'reading'     => 'fdt-error-reading',
		'notfunction' => 'fdt-error-notfunction',
		'minified'    => 'fdt-error-minified',
	];
}

/**
 * The assets handed to WP Rocket's Delay JS queue by `?fdt-delay=1`.
 *
 * The order is the delay-execution order, and the found-replay contract rides
 * it: when the queue runs, the reference throw happens while the name it calls
 * has no definition anywhere on the page; the benign marker runs next; the
 * definer runs LAST, adding a real definition of the thrown name only after
 * the failure — so the definition search answers fdt-delayed-definer.js and
 * the undefined-references card offers "Copy as exclusion" for its path
 * (executed-too-late is the story the search tells, and it tells it honestly).
 *
 * @return string[] Asset filename stems, in enqueue (delay-execution) order.
 */
function fixture_delay_assets(): array {
	return [
		'fdt-delayed-reference', // throws the ReferenceError exactly when Delay JS runs it
		'fdt-delayed-lifecycle', // completes benignly: sets fdtDelayExecutedAt marker
		'fdt-delayed-definer',   // defines the thrown name last: the found-verdict replay
	];
}

/**
 * Enqueue the scenario scripts the current URL's flags select, footer-only.
 *
 * Footer placement is deliberate: the not-a-function fixture dereferences
 * `document.body`, so scripts always run where the body element exists; the other
 * fixtures need no DOM but inherit the same deterministic ordering. Flag values outside
 * the known vocabulary enqueue nothing — a typo'd flag must keep the page clean rather
 * than fail half-open.
 */
function fixture_enqueue_scenario_scripts(): void {
	$base_url = untrailingslashit( plugin_dir_url( __FILE__ ) ) . '/assets';

	// phpcs:ignore WordPress.Security.NonceVerification -- flag chooses a bundled fixture asset only
	$flag = isset( $_GET[ FIXTURE_FLAG_ERROR ] ) && is_string( $_GET[ FIXTURE_FLAG_ERROR ] )
		? sanitize_key( wp_unslash( $_GET[ FIXTURE_FLAG_ERROR ] ) )
		: '';
	if ( array_key_exists( $flag, fixture_error_assets() ) ) {
		$stem = fixture_error_assets()[ $flag ];
		wp_enqueue_script( $stem, $base_url . '/' . $stem . '.js', [], null, true );
	}

	// phpcs:ignore WordPress.Security.NonceVerification -- flag chooses a bundled fixture asset only
	if ( isset( $_GET[ FIXTURE_FLAG_DELAY ] ) && '1' === $_GET[ FIXTURE_FLAG_DELAY ] ) {
		foreach ( fixture_delay_assets() as $stem ) {
			wp_enqueue_script( $stem, $base_url . '/' . $stem . '.js', [], null, true );
		}
	}
}
add_action( 'wp_enqueue_scripts', 'fixture_enqueue_scenario_scripts' );

/**
 * Keep the immediate-error fixtures out of WP Rocket's Delay JS queue.
 *
 * The exclusion patterns are regex stems (matched over the full script markup by
 * WP Rocket), so both the plain asset URL and any minified/renamed variant that keeps the
 * stem still match. The `?fdt-delay=1` scripts are deliberately absent from this list:
 * the error produced exactly when the delay queue runs them IS their fixture. The decoy
 * stem rides the same list: a delayed decoy would be rewritten into the delay queue's
 * markup and stop being the verbatim look-alike it exists to be.
 *
 * @param string[] $excluded Patterns WP Rocket will not delay.
 * @return string[] The list plus this fixture's immediate-error and decoy stems.
 */
function fixture_exclude_immediate_errors_from_delay( array $excluded ): array {
	return array_merge( $excluded, array_values( fixture_error_assets() ), [ FIXTURE_DECOY_STEM ] );
}
add_filter( 'rocket_delay_js_exclusions', 'fixture_exclude_immediate_errors_from_delay' );

/**
 * Keep the immediate-error fixtures out of WP Rocket's Defer JS handling too.
 *
 * Without this they could pick up `data-rocket-defer` + deferred execution, which still
 * fires at load — but keeping them plain makes their failure time exact and independent
 * of the Defer/Delay pipeline mix this site runs as its baseline.
 *
 * @param string[] $excluded Patterns WP Rocket will not defer.
 * @return string[] The list plus this fixture's immediate-error stems.
 */
function fixture_exclude_immediate_errors_from_defer( array $excluded ): array {
	return array_merge( $excluded, array_values( fixture_error_assets() ) );
}
add_filter( 'rocket_exclude_defer_js', 'fixture_exclude_immediate_errors_from_defer' );

/**
 * The uncached request-truth endpoint: text-form echo of the request's `User-Agent`.
 *
 * Registered under this plugin's own REST namespace. WP Rocket's compiled cache config
 * rejects every `wp-json` request (`cache_reject_uri`), which keeps the echo live per
 * request — never buffered, never cached, and always reporting the UA of exactly the
 * request that fetched it, whatever session rules rewrote that header. The response is
 * deliberately plain text, not JSON: iframe document bodies for text/plain are the raw
 * bytes with no viewer markup, so a reader gets one stable assertion surface
 * (`body.textContent`). The handler also pins `no-store` + `Expires: 0` because the
 * site's expires-by-type fallback would otherwise give this one MIME type a 30-day HTTP
 * cache lifetime (see the serve filter below).
 *
 * The endpoint is read-only and carries nothing sensitive: it answers with the UA the
 * caller sent and a fixture marker, so an open permission callback is fine here.
 *
 * @return void Registers only; serving happens in the response filters below.
 */
function fixture_register_ua_echo_endpoint(): void {
	register_rest_route(
		FIXTURE_REST_NAMESPACE,
		FIXTURE_REST_ECHO_ROUTE,
		[
			'methods'             => 'GET',
			'permission_callback' => '__return_true',
			'callback'            => 'fixture_ua_echo_response',
		]
	);
}
add_action( 'rest_api_init', 'fixture_register_ua_echo_endpoint' );

/**
 * Serve the echo route's body as plain text, not JSON.
 *
 * WP core hardcodes every REST response `Content-Type: application/json` before the
 * response goes out, and labels it `nosniff`, so the body cannot be re-typed from the
 * response object: the one core-sanctioned override is this filter — returning true here
 * means "already served", and the server skips its own serialization entirely. Text is
 * the deliberate choice over JSON: an iframe document body for text/plain is the raw
 * bytes with no viewer markup, giving the wire rounds one stable assertion surface.
 *
 * The branch clears only this fixture's route and method — every other REST request must
 * fall through untouched (double-serving an intercepted one is refused for the same
 * reason).
 *
 * @param bool            $served  Whether the request was already served elsewhere.
 * @param mixed           $result  The response object under construction (unused here).
 * @param WP_REST_Request $request The request being served.
 * @return bool True when the echo text was served directly, false to keep core's flow.
 */
function fixture_serve_ua_echo_text( bool $served, $result, WP_REST_Request $request ): bool {
	$route = '/' . FIXTURE_REST_NAMESPACE . '/' . FIXTURE_REST_ECHO_ROUTE;
	if ( $served || $route !== $request->get_route() || 'GET' !== $request->get_method() ) {
		return false;
	}

	// The response must never be reused from an HTTP cache: the tab's requests can flip
	// UA under a session rule mid-run, and the httpd's expires defaults (an explicit
	// 30-day `ExpiresDefault` with no text/plain rule) would otherwise hand a stale
	// literal back. Declaring both here makes the fixture's "live per request" property
	// hold at the HTTP layer too.
	header( 'Cache-Control: no-store' );
	header( 'Expires: 0' );
	header( 'Content-Type: text/plain; charset=utf-8' );
	echo fixture_ua_echo_response(); // phpcs:ignore WordPress.Security.EscapeOutput -- deliberate verbatim echo; text/plain is not parsed as markup.
	return true;
}
add_filter( 'rest_pre_serve_request', 'fixture_serve_ua_echo_text', 10, 3 );

/**
 * Build the echo text for one request: the marker, a stable explanation line, then the
 * request's `User-Agent` header exactly as received (missing header → an explicit
 * absent marker, never silently empty).
 *
 * @return string The text body served for the request.
 */
function fixture_ua_echo_response(): string {
	// phpcs:ignore WordPress.Security.ValidatedSanitizedInput -- a deliberate verbatim echo: this endpoint's job is reporting the request's own header untouched.
	$user_agent = (string) ( $_SERVER['HTTP_USER_AGENT'] ?? '' );

	// Both the unset and the stripped-empty header read a request with no UA:
	// the echo is never silently empty, whatever the client did.
	if ( '' === $user_agent ) {
		$user_agent = '(no User-Agent header)';
	}

	$lines = [
		FIXTURE_UA_ECHO_MARKER,
		'User-Agent carried by this request:',
		(string) $user_agent,
	];

	return implode( "\n", $lines );
}

/**
 * Force WP Rocket's separate-mobile-files option on for one request.
 *
 * `?fdt-mobile-cache=1` turns `do_caching_mobile_files` on via the option-read filter —
 * the hook the plugin's own mobile-subscription integrations use, so the runtime reads
 * (`Meta.php`'s marker emission) see the forced value for exactly this request. The
 * state is per-request by construction: the flag rides the URL, nothing is written to
 * the database, and the next request without it reads the stored value again — the
 * self-resetting fixture property.
 *
 * Note the boundary this fixture reaches: WP Rocket's compiled per-host buffer config
 * ($rocket_do_caching_mobile_files, written from the stored options at config time) is
 * outside the option-read filter's reach — it keeps the site's boot-seeded state. This
 * site seeds the option on at every boot, so the flag is a no-op against the current
 * baseline; it exists so a round can still force the state after any config shift, and
 * so the fixture list owns the knob instead of the baseline.
 *
 * @return int|null 1 when the flag is present, null (pass-through) otherwise.
 */
function fixture_force_separate_mobile_cache() {
	// phpcs:ignore WordPress.Security.NonceVerification -- flag chooses per-request state only, like every fixture flag here.
	if ( ! isset( $_GET[ FIXTURE_FLAG_MOBILE_CACHE ] ) || '1' !== $_GET[ FIXTURE_FLAG_MOBILE_CACHE ] ) {
		return null;
	}

	return 1;
}
add_filter( 'pre_get_rocket_option_do_caching_mobile_files', 'fixture_force_separate_mobile_cache' );

/**
 * Force the opt-in `auto_preload_fonts` option on for one request.
 *
 * `?fdt-fonts-on=1` passes 1 through the option-read filter the Preload-fonts context
 * gates on — the same filter shape the plugin's own integrations hook — so the beacon's
 * `status.preload_fonts` moves from "omitted" (the site's default, off) to `true` while
 * the stored option stays exactly what it is. Nothing is written: the flag rides the URL
 * and the next request reads the stored value again (the self-resetting fixture property).
 *
 * @return int|null 1 when the flag asks for it, null (pass-through) otherwise.
 */
function fixture_force_auto_preload_fonts() {
	// phpcs:ignore WordPress.Security.NonceVerification -- flag chooses per-request state only, like every fixture flag here.
	if ( ! isset( $_GET[ FIXTURE_FLAG_FONTS_ON ] ) || '1' !== $_GET[ FIXTURE_FLAG_FONTS_ON ] ) {
		return null;
	}

	return 1;
}
add_filter( 'pre_get_rocket_option_auto_preload_fonts', 'fixture_force_auto_preload_fonts' );

/**
 * Return false from the critical-images (Optimize critical images) gate for one request.
 *
 * `?fdt-oci-off=1` answers the `rocket_above_the_fold_optimization` filter — the exact
 * filter/helper disable path the plugin documents for this feature — so the Optimize-
 * critical-images factory, its beacon status key, and its applied markup all turn off
 * while every sibling feature keeps its normal behavior. When the flag is absent the
 * passed-in decision is returned untouched: an absent flag must be a no-op, not a
 * typed-coercion hazard.
 *
 * @param bool $allow The decision the filter chain would otherwise produce.
 * @return bool The forced decision (false) or the passed-through one.
 */
function fixture_disable_critical_images_optimization( bool $allow ): bool {
	// phpcs:ignore WordPress.Security.NonceVerification -- flag chooses per-request state only, like every fixture flag here.
	if ( ! isset( $_GET[ FIXTURE_FLAG_OCI_OFF ] ) || '1' !== $_GET[ FIXTURE_FLAG_OCI_OFF ] ) {
		return $allow;
	}

	return false;
}
add_filter( 'rocket_above_the_fold_optimization', 'fixture_disable_critical_images_optimization' );

/**
 * Let a request's cached copy carry WP Rocket's generator meta WITHOUT the
 * version stamp.
 *
 * `?fdt-wpr-versionless=1` answers the plugin's own
 * `rocket_display_meta_generator_content_version` filter with false — the
 * filter deciding whether the meta's ``content`` gains the leading version
 * substring. The meta itself (its `data-wpr-features` list) and every other
 * footprint stay untouched, so the served page reads as present-but-versionless:
 * exactly what the detection tool must report honestly when the generator meta
 * carries no version. Read from the request (nothing stored): the flag is
 * per-request state like every other fixture flag here. An absent flag must
 * pass the plugin's decision through untouched, not coerce it.
 *
 * @param bool $display_version The decision the filter chain would otherwise produce.
 * @return bool False when the flag asks for the stamp-free meta, else the passed value.
 */
function fixture_hide_wpr_version_stamp( bool $display_version ): bool {
	// phpcs:ignore WordPress.Security.NonceVerification -- flag chooses per-request state only, like every fixture flag here.
	if ( ! isset( $_GET[ FIXTURE_FLAG_VERSIONLESS ] ) || '1' !== $_GET[ FIXTURE_FLAG_VERSIONLESS ] ) {
		return $display_version;
	}

	return false;
}
add_filter( 'rocket_display_meta_generator_content_version', 'fixture_hide_wpr_version_stamp' );

/**
 * Print the fixed external-origin hint the Preconnect factory collects.
 *
 * The host in {@see FIXTURE_EXTERNAL_ORIGIN} is deliberately unresolvable (the reserved
 * `.invalid` suffix), so the hint never fetches anything — it exists so the collections
 * phase has at least one external hostname to report on every page, with zero network
 * behavior attached. `rel="novelty"` is unseen by the plugin's own exclusion vocabulary
 * (it matches on `rel="preconnect"`/`rel="dns-prefetch"`/`rel="icon"`/`rel="profile"`)
 * and no browser action attaches to an unknown rel, so the element is fully inert.
 *
 * @return void
 */
function fixture_print_external_origin_hint(): void {
	echo '<link rel="novelty" href="' . esc_url( FIXTURE_EXTERNAL_ORIGIN . '/wp-includes/empty.txt' ) . '">';
}
add_action( 'wp_head', 'fixture_print_external_origin_hint', 5 );


/**
 * Suppress WP Rocket's generator meta for one request.
 *
 * `?fdt-meta-off=1` answers the plugin's own `rocket_disable_meta_generator` filter with
 * true, so the plugin neither appends its per-feature comments nor issues the
 * `data-wpr-features` meta, while every optimization still runs and the page still
 * caches with its signature. That is the tag-absent arm: the feature rows can only be
 * decided by their markup. Read from the request (nothing stored); an absent flag
 * passes the plugin's decision through untouched.
 *
 * @param bool $disable The decision the filter chain would otherwise produce.
 * @return bool True when the flag asks for the meta-free render, else the passed value.
 */
function fixture_disable_wpr_meta_generator( bool $disable ): bool {
	// phpcs:ignore WordPress.Security.NonceVerification -- flag chooses per-request state only, like every fixture flag here.
	if ( ! isset( $_GET[ FIXTURE_FLAG_META_OFF ] ) || '1' !== $_GET[ FIXTURE_FLAG_META_OFF ] ) {
		return $disable;
	}

	return true;
}
add_filter( 'rocket_disable_meta_generator', 'fixture_disable_wpr_meta_generator' );

/**
 * Whether the current request asks for the decoy footprints.
 *
 * @return bool True for `?fdt-decoy=1` exactly.
 */
function fixture_decoy_requested(): bool {
	// phpcs:ignore WordPress.Security.NonceVerification -- flag chooses per-request state only, like every fixture flag here.
	return isset( $_GET[ FIXTURE_FLAG_DECOY ] ) && '1' === $_GET[ FIXTURE_FLAG_DECOY ];
}

/**
 * Print the head decoys: inert look-alikes of four feature footprints.
 *
 * Each element of {@see FIXTURE_HEAD_DECOYS} matches exactly the markup one feature's
 * footprint check reads, and none of them does anything. Remove Unused CSS and Load CSS
 * asynchronously cannot run on this site at all (the synthetic licence masks them), so
 * this is the explicit fixture for their rows rather than a toggle that would silently do
 * nothing.
 *
 * @return void
 */
function fixture_print_head_decoys(): void {
	if ( fixture_decoy_requested() ) {
		echo FIXTURE_HEAD_DECOYS; // phpcs:ignore WordPress.Security.EscapeOutput -- fixed fixture literal, no request data.
	}
}
add_action( 'wp_head', 'fixture_print_head_decoys', 5 );

/**
 * Print the body decoy: the CSS-background lazyload container, empty and hidden.
 *
 * @return void
 */
function fixture_print_body_decoys(): void {
	if ( fixture_decoy_requested() ) {
		echo FIXTURE_BODY_DECOYS; // phpcs:ignore WordPress.Security.EscapeOutput -- fixed fixture literal, no request data.
	}
}
add_action( 'wp_footer', 'fixture_print_body_decoys', 5 );

/**
 * Put the request in WP Rocket's white-label build state.
 *
 * `?fdt-white-label=1` defines the plugin's own `WP_ROCKET_WHITE_LABEL_FOOTPRINT`
 * constant for this request only. Both readers run at buffer time, after must-use
 * plugins load: the cache footer switches to `Cached for great performance` (with the
 * debug stamp on the stored copy) and the generator meta is withheld. Cached copies keep
 * that shape, since they are stored per flagged URL. A constant cannot be undefined, so
 * the define is skipped when anything else already defined it.
 *
 * @return void
 */
function fixture_apply_white_label(): void {
	// phpcs:ignore WordPress.Security.NonceVerification -- flag chooses per-request state only, like every fixture flag here.
	if ( ! isset( $_GET[ FIXTURE_FLAG_WHITE_LABEL ] ) || '1' !== $_GET[ FIXTURE_FLAG_WHITE_LABEL ] ) {
		return;
	}
	if ( ! defined( 'WP_ROCKET_WHITE_LABEL_FOOTPRINT' ) ) {
		define( 'WP_ROCKET_WHITE_LABEL_FOOTPRINT', true );
	}
}
fixture_apply_white_label();

/**
 * Keep WP Rocket from storing a cache file for one request.
 *
 * `?fdt-no-store=1` answers the plugin's own `do_rocket_generate_caching_files` filter
 * with false (at `PHP_INT_MAX`, the priority managed-host integrations use, so nothing
 * later re-enables it): the buffer is still optimized and the unstamped footer appended,
 * but no file is written, so the drop-in can never serve a stored copy of the URL. An
 * absent flag passes the plugin's decision through untouched.
 *
 * @param bool $generate The decision the filter chain would otherwise produce.
 * @return bool False when the flag asks for the no-store render, else the passed value.
 */
function fixture_skip_cache_file( bool $generate ): bool {
	// phpcs:ignore WordPress.Security.NonceVerification -- flag chooses per-request state only, like every fixture flag here.
	if ( ! isset( $_GET[ FIXTURE_FLAG_NO_STORE ] ) || '1' !== $_GET[ FIXTURE_FLAG_NO_STORE ] ) {
		return $generate;
	}

	return false;
}
add_filter( 'do_rocket_generate_caching_files', 'fixture_skip_cache_file', PHP_INT_MAX );
