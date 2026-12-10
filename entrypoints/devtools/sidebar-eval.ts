/**
 * The Elements sidebar's object view of the user's current selection.
 *
 * The value comes from `browser.devtools.inspectedWindow.eval`, which runs
 * the expression string inside the inspected page's MAIN world (where `$0`
 * is the user's selection) and hands one JSON-able object back. That
 * boundary forces the page-side logic to exist twice: the builders here are
 * the authored source, and the string they produce is the runtime copy
 * devtools executes. The string embeds only our own constants — `JSON.stringify`
 * of the exclusion list and of every attribute-name literal — page data
 * never flows into it, so nothing untrusted can change what the eval runs.
 * What the eval returns is still inspected-page data: it is only ever passed
 * to `setObject`, never interpreted by our code beyond the shape check below.
 */

import type { Browser } from 'wxt/browser';
import { isRecord } from '../../utils/is-record';
import {
  DATA_LAZY_SRC,
  DATA_LAZY_SRCSET,
  DELAY_JS_SRC,
  DELAY_JS_TYPE_OLD,
  FDT_EXCLUDED_RESOURCE,
  LAZYLOAD_EXCLUSIONS_LIST,
  LAZY_RENDER_ATTRIBUTE,
  WPR_DEFER_ATTRIBUTE
} from '../../lib/wp-rocket/constants';

/**
 * Lazyload's load-state marker written back onto the `<img>` itself by the
 * lazyload runtime (`loaded`, `loading`, …) — single-use here, so it stays
 * local to the pane instead of entering the detection-engine vocabulary.
 */
const LAZYLOAD_STATUS_ATTRIBUTE = 'data-ll-status';

/**
 * Build the eval expression the pane keeps re-running against `$0`.
 *
 * IMG selections (parity shape, in display order): `{ lazyloadDetected }`,
 * then either `imageLoaded` (stamped) or `excludedReasonsFound` (matched
 * against the exclusion list by substring on the serialized HTML), then
 * `src`. Unsupported selections answer `{ please: 'Select an img element' }`.
 * Any other element reports its WP Rocket attribute inventory (see
 * {@link buildAttributeInventoryExpression}) instead of a dead end.
 *
 * @param exclusions The exclusion substrings embedded as the JSON runtime
 *   copy — always the real {@link LAZYLOAD_EXCLUSIONS_LIST} in production;
 *   a parameter so tests can pin the embedding with small fixtures.
 * @returns The self-contained IIFE string; it reads `$0` and nothing else.
 */
export function buildLazyloadSidebarExpression(exclusions: readonly string[]): string {
  // Every interpolated constant is embedded through `JSON.stringify` — the
  // same quoting discipline as the array above: a standalone, correctly
  // escaped double-quoted literal for any future rename (all names are
  // quote-free today and pinned by the constants tests).
  return `
(() => {
  const EXCLUSIONS = ${JSON.stringify(exclusions)};
  const el = $0;
  const isElement = el?.nodeType === 1;
  if (isElement && el.tagName === 'IMG') {
    const objectToShow = {};
    objectToShow.lazyloadDetected =
      el.hasAttribute(${JSON.stringify(DATA_LAZY_SRC)}) ||
      el.hasAttribute(${JSON.stringify(DATA_LAZY_SRCSET)});
    if (objectToShow.lazyloadDetected) {
      objectToShow.imageLoaded =
        el.getAttribute(${JSON.stringify(LAZYLOAD_STATUS_ATTRIBUTE)}) === 'loaded';
    } else {
      objectToShow.excludedReasonsFound = EXCLUSIONS.filter((exclusion) =>
        el.outerHTML.includes(exclusion)
      );
    }
    objectToShow.src = el.getAttribute('src');
    return objectToShow;
  }
  if (isElement) {
    const rocketAttributes = [];
    if (el.hasAttribute(${JSON.stringify(DELAY_JS_SRC)})) rocketAttributes.push(${JSON.stringify(DELAY_JS_SRC)});
    if (el.hasAttribute(${JSON.stringify(WPR_DEFER_ATTRIBUTE)}))
      rocketAttributes.push(${JSON.stringify(WPR_DEFER_ATTRIBUTE)});
    const typeValue = el.getAttribute('type');
    if (typeValue !== null && typeValue.includes(${JSON.stringify(DELAY_JS_TYPE_OLD)})) {
      rocketAttributes.push('type=' + typeValue);
    }
    if (el.hasAttribute(${JSON.stringify(LAZY_RENDER_ATTRIBUTE)}))
      rocketAttributes.push(${JSON.stringify(LAZY_RENDER_ATTRIBUTE)});
    if (el.hasAttribute(${JSON.stringify(FDT_EXCLUDED_RESOURCE)}))
      rocketAttributes.push(${JSON.stringify(FDT_EXCLUDED_RESOURCE)});
    if (el.hasAttribute(${JSON.stringify(DATA_LAZY_SRC)})) rocketAttributes.push(${JSON.stringify(DATA_LAZY_SRC)});
    if (el.hasAttribute(${JSON.stringify(DATA_LAZY_SRCSET)}))
      rocketAttributes.push(${JSON.stringify(DATA_LAZY_SRCSET)});
    if (rocketAttributes.length > 0) return { rocketAttributes };
  }
  return { please: 'Select an img element' };
})()`;
}

/**
 * The shipped expression, built once from the real exclusion list — the
 * embedded array is the one unavoidable runtime copy (devtools serializes
 * the string, it cannot close over our module scope).
 */
export const LAZYLOAD_SIDEBAR_EXPRESSION = buildLazyloadSidebarExpression(LAZYLOAD_EXCLUSIONS_LIST);

/** The eval callback's failure argument shape (`undefined` on success). */
type EvalExceptionInfo = Browser.devtools.inspectedWindow.EvaluationExceptionInfo;

/**
 * What one eval outcome contributes to the pane: the object to display
 * always, plus the failure description when the eval itself failed (log
 * context for the wiring; the same text is shown inside the pane's
 * `{ evalError }` object).
 */
export interface SidebarEvalOutcome {
  /** The argument for `setObject` — the eval's object, or an error object. */
  object: Record<string, unknown>;
  /** Why the eval failed; `undefined` on a successful object result. */
  failure?: string;
  /**
   * The failure is the browser declining the eval for the page's current
   * state ({@link isPageStateRefusal}) — expected, not a defect of ours, so
   * it is logged quietly. Absent for every other failure.
   */
  expected?: true;
}

/**
 * DevTools' failure text with its `%s` placeholders filled from `details`, in
 * order (the description is a template, e.g. "Operation failed: %s").
 *
 * @param description The template.
 * @param details The values, in placeholder order (absent: none).
 * @returns The readable text: a missing or `undefined` value reads "no
 *   details" (Chromium passes `undefined` when the protocol answered nothing).
 */
export function fillDescription(description: string, details: readonly unknown[] = []): string {
  let next = 0;
  return description.replace(/%s/g, () => {
    const value = details[next++];
    if (value === undefined) return NO_DETAILS;
    return typeof value === 'string' ? value : JSON.stringify(value);
  });
}

/** The text for a placeholder the browser gave no value for. */
const NO_DETAILS = 'no details';

/**
 * The browser-side refusals that mean "this page cannot be evaluated now",
 * never "the expression is wrong" — each read from the browsers' own sources:
 * Chromium (DevTools `ExtensionServer.evaluate`): `E_FAILED` "Permission
 * denied" (a page the extension may not inspect) or "<url> has no execution
 * context", and `E_NOTFOUND` `<top>` (the main frame not available yet);
 * Chromium's `E_PROTOCOLERROR` "uniqueContextId not found" (the page's
 * context gone mid-navigation — captured in a real DevTools); Firefox (its
 * inspected-window actor): `E_PROTOCOLERROR` for an origin the extension may
 * not inspect or no target window. Every other code or cause — Chromium's
 * `E_PROTOCOLERROR` carries any evaluation error — stays a real failure.
 *
 * @param code The failure code.
 * @param details Its placeholder values.
 * @returns True for a page-state refusal.
 */
export function isPageStateRefusal(code: string, details: readonly unknown[] = []): boolean {
  const first = typeof details[0] === 'string' ? details[0] : '';
  switch (code) {
    case 'E_FAILED':
      return first === 'Permission denied' || first.endsWith(' has no execution context');
    case 'E_NOTFOUND':
      return first === '<top>';
    case 'E_PROTOCOLERROR':
      return (
        first === 'uniqueContextId not found' ||
        first === 'This extension is not allowed on the current inspected window origin' ||
        first.startsWith('The target window is not defined')
      );
    default:
      return false;
  }
}

/** Error-object text for an eval that produced no object at all. */
const NO_OBJECT_FAILURE = 'Eval did not return an object';

/**
 * Map the eval callback's arguments to the pane's next object, guaranteeing
 * the pane always receives a displayable object (a failed eval must not
 * blank it with `undefined`).
 *
 * The callback contract (both browsers): on failure the result is
 * `undefined` and the exception argument is set — either a browser-side
 * failure (`isError`, `code`, `description` with `details`) or an in-page
 * exception (`isException`, the thrown value as a string). Firefox can also
 * fail the call itself: the callback then runs with no arguments and
 * `runtime.lastError` set (`callFailure`). Each becomes one `{ evalError }`
 * object; so does a result that is not an object at all. A record-shaped
 * result passes through unchanged, keeping the display shape the expression
 * itself defines.
 *
 * @param result The eval callback's result argument.
 * @param exceptionInfo The eval callback's exception argument (absent on
 *   success).
 * @param callFailure The call's `runtime.lastError` message (null: none).
 * @returns The object to display plus the failure text, if any.
 */
export function sidebarEvalOutcome(
  result: unknown,
  exceptionInfo: EvalExceptionInfo | undefined,
  callFailure: string | null = null
): SidebarEvalOutcome {
  if (callFailure !== null) return { object: { evalError: callFailure }, failure: callFailure };
  if (exceptionInfo !== undefined) {
    // Exactly one of the two variants is set per the union; reading both
    // optional shapes covers either at runtime without narrowing gymnastics.
    if (exceptionInfo.isError === true) {
      const description = exceptionInfo.description
        ? `: ${fillDescription(exceptionInfo.description, exceptionInfo.details)}`
        : '';
      const failure = `${exceptionInfo.code}${description}`;
      return isPageStateRefusal(exceptionInfo.code, exceptionInfo.details)
        ? { object: { evalError: failure }, failure, expected: true }
        : { object: { evalError: failure }, failure };
    }
    const failure = exceptionInfo.value;
    return { object: { evalError: failure }, failure };
  }
  if (!isRecord(result)) {
    return { object: { evalError: NO_OBJECT_FAILURE }, failure: NO_OBJECT_FAILURE };
  }
  return { object: result };
}

/** The log slice {@link logEvalOutcome} writes to. */
export interface EvalOutcomeLog {
  debug(message: string, ...details: unknown[]): void;
  error(message: string, ...details: unknown[]): void;
}

/**
 * Log one outcome: a page-state refusal quietly (debug — the pane shows why
 * and is re-evaluated shortly, `./sidebar-refresh`), any other failure as an
 * error with its full cause, a success not at all.
 *
 * @param outcome The outcome.
 * @param log Where to write.
 */
export function logEvalOutcome(outcome: SidebarEvalOutcome, log: EvalOutcomeLog): void {
  if (outcome.failure === undefined) return;
  if (outcome.expected === true) {
    log.debug('Lazyload sidebar eval declined for this page', outcome.failure);
  } else {
    log.error('Lazyload sidebar eval failed', outcome.failure);
  }
}

/**
 * The outcome for an eval this module could not even read (a throwing start
 * or callback — logged where it happened).
 *
 * @param failure What went wrong.
 * @returns The outcome the pane shows.
 */
export function failedOutcome(failure: string): SidebarEvalOutcome {
  return { object: { evalError: failure }, failure };
}
