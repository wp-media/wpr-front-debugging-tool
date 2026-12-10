/**
 * The Elements sidebar pane ("WPR LazyLoad"): a live object view of the
 * user's current `$0` selection, evaluated in the inspected page. The
 * expression it evaluates and the eval-callback mapping live in
 * `./sidebar-eval`; this module only registers the surface and keeps every
 * step failure-aware so a broken eval degrades to a logged error object
 * inside the pane, never a blank pane.
 */

import { SHORT_LABEL_LAZYLOAD } from '../../lib/detection/labels';
import { createLogger } from '../../lib/logger';
import {
  LAZYLOAD_SIDEBAR_EXPRESSION,
  failedOutcome,
  logEvalOutcome,
  sidebarEvalOutcome,
  type SidebarEvalOutcome
} from './sidebar-eval';
import { createSidebarRefresh } from './sidebar-refresh';
import { readLastError } from '../../utils/last-error';

const log = createLogger('devtools');

/** The pane's title in the Elements sidebar (user-facing, parity string). */
const PANE_TITLE = `WPR ${SHORT_LABEL_LAZYLOAD}`;
/** The label the pane shows above the displayed object tree (parity string). */
const ROOT_TITLE = 'Object: ';

/**
 * Create the pane and populate it by evaluating the selection — once right
 * away, then on every selection change. Failed evals (`isException`/`isError`
 * from the eval callback, a call failure in `runtime.lastError`, or a
 * non-object result) show the `{ evalError }` object instead of leaving the
 * pane stale or `undefined` — the pane view of "no dead ends" — and log with
 * their cause: an error, or debug for a page-state refusal (a page the
 * browser will not let the extension evaluate right now), which is retried
 * briefly (`./sidebar-refresh`) so a refusal caught mid-navigation does not
 * stay on the pane.
 *
 * Registration, not display: the pane update simply re-runs the same static,
 * constants-only expression (no page data is ever interpolated into it).
 */
export function registerLazyloadSidebar(): void {
  // Callback form (not the promise form, which Chrome only added later than
  // the manifest's Chrome floor) — so any creation failure must be read from
  // `runtime.lastError` inside the callback, never left unread.
  browser.devtools.panels.elements.createSidebarPane(PANE_TITLE, (pane) => {
    const creationFailure = readLastError(browser.runtime);
    if (creationFailure !== null) {
      log.error('Lazyload sidebar pane creation failed', {
        title: PANE_TITLE,
        message: creationFailure
      });
      return;
    }

    /**
     * Evaluate the selection once. Never rejects: a synchronous start failure
     * or a throwing callback becomes an outcome the pane shows and the log
     * names, so no listener or host page is ever touched by it.
     *
     * @returns The outcome.
     */
    const evaluate = (): Promise<SidebarEvalOutcome> =>
      new Promise<SidebarEvalOutcome>((resolve) => {
        try {
          browser.devtools.inspectedWindow.eval(
            LAZYLOAD_SIDEBAR_EXPRESSION,
            (result, exceptionInfo) => {
              try {
                // Read first, always: a call the browser failed (Firefox)
                // sets it and runs this callback with no arguments.
                const callFailure = readLastError(browser.runtime);
                resolve(sidebarEvalOutcome(result, exceptionInfo, callFailure));
              } catch (cause) {
                log.error('Lazyload sidebar eval callback failed', cause);
                resolve(failedOutcome('The eval answer could not be read'));
              }
            }
          );
        } catch (cause) {
          log.error('Lazyload sidebar eval could not start', cause);
          resolve(failedOutcome('The eval could not start'));
        }
      });

    /**
     * Log one outcome and show it in the pane.
     *
     * @param outcome The outcome.
     */
    const show = (outcome: SidebarEvalOutcome): void => {
      // Never throws into the refresh driver (its retries must keep going).
      try {
        logEvalOutcome(outcome, log);
        // Callback form, same Chrome-floor reasoning as above.
        pane.setObject(outcome.object, ROOT_TITLE, () => {
          const setFailure = readLastError(browser.runtime);
          if (setFailure !== null) {
            log.error('Setting the lazyload sidebar object failed', { message: setFailure });
          }
        });
      } catch (cause) {
        log.error('Showing the lazyload sidebar outcome failed', cause);
      }
    };

    const sidebar = createSidebarRefresh({
      evaluate,
      show,
      schedule: (callback, ms) => {
        const timer = setTimeout(callback, ms);
        return () => {
          clearTimeout(timer);
        };
      }
    });
    browser.devtools.panels.elements.onSelectionChanged.addListener(sidebar.refresh);
    // One initial eval on creation (parity): the pane is populated before the
    // user's first selection change, including for the pre-opened selection.
    sidebar.refresh();
  });
}
