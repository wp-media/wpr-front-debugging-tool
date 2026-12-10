/**
 * A REAL DevTools panel, for what the suites' standalone panel tab cannot
 * show: DevTools-only events (`devtools.network.onNavigated`) and the runtime
 * delivery a docked panel actually gets. Chromium launches with
 * `--auto-open-devtools-for-tabs`, so the first tab opens with its DevTools
 * window (the channel's modern headless hosts it — verified); the DevTools
 * front end is then told to show this extension's panel, and the panel
 * frame is driven over its own debugger socket (`--remote-debugging-port=0`).
 *
 * Probe-recorded facts (Chromium 1255): the panel frame is an `iframe`
 * target whose URL ends in `/panel.html`; the front end's panel tab id
 * starts with the extension origin; `UI.InspectorView.instance()` is
 * reachable from the front end's `ui/legacy/legacy.js` module. Any attached
 * debugger (DevTools included) disables Chrome's prerendering
 * (`PrerenderingDisabledByDevTools`), so a prerender activation never
 * reaches a page whose DevTools is open.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, type BrowserContext, type Page } from '@playwright/test';
import {
  EXTENSION_LAUNCH_ARGS,
  EXTENSION_PATH,
  LAUNCH_TIMEOUT_MS,
  test as base
} from './extension';

/** How long the DevTools window and the panel frame get to appear. */
const APPEAR_TIMEOUT_MS = 20_000;

/** One target as the debugging endpoint's `/json/list` lists it. */
interface TargetInfo {
  readonly type: string;
  readonly url: string;
  readonly webSocketDebuggerUrl: string;
}

/** A browser with the inspected tab and its real DevTools panel. */
export interface RealDevtoolsPanel {
  readonly context: BrowserContext;
  /** The inspected tab (its DevTools window is open). */
  readonly page: Page;
  /**
   * Evaluate an expression in the panel frame.
   *
   * @param expression Source evaluated in the panel document (promises awaited).
   * @returns The value, returned by value.
   */
  evaluatePanel<T>(expression: string): Promise<T>;
  /** Close the browser and delete its profile. */
  close(): Promise<void>;
}

/** One target's CDP connection. */
interface TargetConnection {
  /**
   * Evaluate in the target (promises awaited, value returned by value).
   *
   * @param expression The source to evaluate.
   * @returns The value.
   * @throws {Error} On a page-side exception, a CDP error, a closed socket,
   *   or no reply within {@link REPLY_TIMEOUT_MS}.
   */
  evaluate<T>(expression: string): Promise<T>;
  /** Close the socket (pending evaluations reject). */
  close(): void;
}

/** How long one CDP evaluation may take: every helper call is bounded, so a
 * stalled target fails the test with a named cause and its `finally` still
 * closes the browser (an unbounded wait would hit the test timeout first and
 * leak the browser and its profile). */
const REPLY_TIMEOUT_MS = 10_000;

/** One CDP `Runtime.evaluate` reply, as far as this helper reads it. */
interface EvaluateReply {
  readonly result?: {
    readonly result?: { readonly value?: unknown };
    readonly exceptionDetails?: {
      readonly text?: string;
      readonly exception?: { readonly description?: string };
    };
  };
  readonly error?: unknown;
}

/**
 * Turn a reply into the value or a named failure.
 *
 * @param reply The CDP reply.
 * @param url The target's URL, for the message.
 * @returns The evaluated value.
 * @throws {Error} For a page-side exception or a CDP error.
 */
function evaluatedValue(reply: EvaluateReply, url: string): unknown {
  const details = reply.result?.exceptionDetails;
  if (reply.result === undefined || details !== undefined) {
    const cause =
      details?.exception?.description ?? details?.text ?? JSON.stringify(reply.error ?? null);
    throw new Error(`Evaluation failed in ${url}: ${cause}`);
  }
  return reply.result.result?.value;
}

/**
 * Connect to one target's debugger socket (Node's global `WebSocket`).
 *
 * @param target The listed target.
 * @returns The connection.
 * @throws {Error} When the socket cannot open.
 */
async function connect(target: TargetInfo): Promise<TargetConnection> {
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  const openTimer = setTimeout(() => {
    socket.close();
  }, REPLY_TIMEOUT_MS);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener(
      'open',
      () => {
        resolve();
      },
      { once: true }
    );
    socket.addEventListener(
      'error',
      () => {
        reject(new Error(`Could not connect to ${target.url}`));
      },
      { once: true }
    );
    // A socket closed before it opened (the open timer, or the target gone).
    socket.addEventListener(
      'close',
      () => {
        reject(new Error(`The debugger socket closed before it opened: ${target.url}`));
      },
      { once: true }
    );
  }).finally(() => {
    clearTimeout(openTimer);
  });
  let nextId = 0;
  let closedReason: string | null = null;
  const pending = new Map<
    number,
    { resolve: (reply: EvaluateReply) => void; reject: (cause: Error) => void }
  >();
  /**
   * Reject every pending evaluation and refuse later ones.
   *
   * @param reason Why the socket is unusable.
   */
  const failAll = (reason: string): void => {
    closedReason = reason;
    for (const { reject } of pending.values()) reject(new Error(`${reason}: ${target.url}`));
    pending.clear();
  };
  socket.addEventListener('message', (event: MessageEvent<string>) => {
    const message = JSON.parse(event.data) as EvaluateReply & { id?: unknown };
    if (typeof message.id !== 'number') return;
    pending.get(message.id)?.resolve(message);
    pending.delete(message.id);
  });
  socket.addEventListener('close', () => {
    failAll('The debugger socket closed');
  });
  socket.addEventListener('error', () => {
    failAll('The debugger socket failed');
  });
  return {
    evaluate: async <T>(expression: string): Promise<T> => {
      if (closedReason !== null) throw new Error(`${closedReason}: ${target.url}`);
      nextId += 1;
      const id = nextId;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const reply = await new Promise<EvaluateReply>((resolve, reject) => {
          pending.set(id, { resolve, reject });
          timer = setTimeout(() => {
            pending.delete(id);
            reject(
              new Error(
                `No CDP reply within ${String(REPLY_TIMEOUT_MS)} ms from ${target.url} for: ${expression.slice(0, 120)}`
              )
            );
          }, REPLY_TIMEOUT_MS);
          socket.send(
            JSON.stringify({
              id,
              method: 'Runtime.evaluate',
              params: { expression, awaitPromise: true, returnByValue: true }
            })
          );
        });
        return evaluatedValue(reply, target.url) as T;
      } finally {
        clearTimeout(timer);
      }
    },
    close: () => {
      socket.close();
    }
  };
}

/**
 * Wait for one target to be listed by the debugging endpoint.
 *
 * @param port The browser's remote-debugging port.
 * @param match The target predicate.
 * @param what Names the target in the timeout message.
 * @returns The target.
 * @throws {Error} When no listed target matches within {@link APPEAR_TIMEOUT_MS}.
 */
async function waitForTarget(
  port: number,
  match: (target: TargetInfo) => boolean,
  what: string
): Promise<TargetInfo> {
  const deadline = Date.now() + APPEAR_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${String(port)}/json/list`, {
        signal: AbortSignal.timeout(2_000)
      });
      const found = ((await response.json()) as TargetInfo[]).find(match);
      if (found !== undefined) return found;
    } catch {
      // The endpoint is not answering yet (or one list timed out): poll again.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${what} never appeared within ${String(APPEAR_TIMEOUT_MS)} ms`);
}

/**
 * The port Chromium picked for `--remote-debugging-port=0`, from the
 * profile's `DevToolsActivePort` file (its first line).
 *
 * @param profileDir The browser profile.
 * @returns The port.
 * @throws {Error} When the file never appears within {@link APPEAR_TIMEOUT_MS}.
 */
async function activeDebuggingPort(profileDir: string): Promise<number> {
  const deadline = Date.now() + APPEAR_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const port = Number(
        readFileSync(path.join(profileDir, 'DevToolsActivePort'), 'utf8').split('\n')[0]
      );
      if (Number.isInteger(port) && port > 0) return port;
    } catch {
      // Not written yet: Chromium writes it once the endpoint listens.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Chromium never wrote DevToolsActivePort');
}

/**
 * Show this extension's panel in the DevTools window. The front end builds
 * its inspector view and registers extension panels after it loads (asked
 * too early, `InspectorView.instance()` throws), so the ask is retried until
 * it succeeds or the appear timeout passes.
 *
 * @param frontEnd The DevTools front end's connection.
 * @throws {Error} The last failure, once the timeout passes.
 */
async function showExtensionPanel(frontEnd: TargetConnection): Promise<void> {
  const deadline = Date.now() + APPEAR_TIMEOUT_MS;
  for (;;) {
    try {
      await frontEnd.evaluate(`(async () => {
        const UI = await import('./ui/legacy/legacy.js');
        if (!UI.InspectorView.InspectorView.maybeGetInspectorViewInstance()) throw new Error('inspector view not built yet');
        const view = UI.InspectorView.InspectorView.instance();
        const id = view.tabbedPane.tabIds().find((tab) => tab.startsWith('chrome-extension://'));
        if (id === undefined) throw new Error('no extension panel tab in DevTools yet');
        await view.showPanel(id);
      })()`);
      return;
    } catch (cause) {
      if (Date.now() > deadline) throw cause;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

/**
 * Launch Chromium with the extension, load `url` in the first tab, and open
 * this extension's panel in that tab's real DevTools window.
 *
 * @param url The inspected page's first URL.
 * @returns The handles (suites open it through {@link test}'s fixture, which closes it).
 * @throws {Error} When the DevTools window or the panel frame never appears.
 */
export async function openRealDevtoolsPanel(url: string): Promise<RealDevtoolsPanel> {
  const profileDir = mkdtempSync(path.join(tmpdir(), 'wpr-fdt-e2e-devtools-'));
  let context: BrowserContext;
  try {
    context = await chromium.launchPersistentContext(profileDir, {
      channel: 'chromium',
      headless: process.env.E2E_HEADED !== '1',
      viewport: { width: 1280, height: 800 },
      timeout: LAUNCH_TIMEOUT_MS,
      // Back/forward must be able to restore from the cache, as in a real
      // browser (Playwright disables the cache by default).
      ignoreDefaultArgs: ['--disable-back-forward-cache'],
      args: [
        ...EXTENSION_LAUNCH_ARGS,
        '--auto-open-devtools-for-tabs',
        // Port 0: Chromium picks a free one and writes it to DevToolsActivePort.
        '--remote-debugging-port=0'
      ]
    });
  } catch (cause) {
    rmSync(profileDir, { recursive: true, force: true });
    throw new Error(`Launching Chromium with the unpacked extension failed (${EXTENSION_PATH})`, {
      cause
    });
  }
  /** Close the browser, then delete its profile (even when the close fails). */
  const close = async (): Promise<void> => {
    try {
      await context.close();
    } finally {
      rmSync(profileDir, { recursive: true, force: true });
    }
  };
  const connections: TargetConnection[] = [];
  /** Close every debugger socket, then the browser. */
  const closeAll = async (): Promise<void> => {
    for (const connection of connections) connection.close();
    await close();
  };
  try {
    // The one tab `--auto-open-devtools-for-tabs` opened with its DevTools
    // window (a second tab would bring a second front end and panel frame).
    const page = context.pages()[0];
    if (page === undefined) throw new Error('Chromium opened no first tab');
    await page.goto(url, { waitUntil: 'load' });
    const port = await activeDebuggingPort(profileDir);
    const frontEnd = await connect(
      await waitForTarget(
        port,
        (target) => target.url.startsWith('devtools://'),
        'The DevTools front end'
      )
    );
    connections.push(frontEnd);
    await showExtensionPanel(frontEnd);
    const panel = await connect(
      await waitForTarget(
        port,
        (target) => target.url.endsWith('/panel.html'),
        'The extension panel frame'
      )
    );
    connections.push(panel);
    return {
      context,
      page,
      evaluatePanel: (expression) => panel.evaluate(expression),
      close: closeAll
    };
  } catch (cause) {
    await closeAll();
    throw cause;
  }
}

/** The fixture {@link test} adds. */
export interface RealDevtoolsFixtures {
  /**
   * Open a real DevTools panel inspecting `url` ({@link openRealDevtoolsPanel}).
   * Every one opened is closed in the fixture's teardown — which Playwright
   * runs even after a test timeout, when a test body's `finally` never does.
   */
  readonly openDevtools: (url: string) => Promise<RealDevtoolsPanel>;
}

/** The suites' `test`, plus {@link RealDevtoolsFixtures.openDevtools}. */
export const test = base.extend<RealDevtoolsFixtures>({
  openDevtools: async ({}, use) => {
    const opened: RealDevtoolsPanel[] = [];
    await use(async (url) => {
      const devtools = await openRealDevtoolsPanel(url);
      opened.push(devtools);
      return devtools;
    });
    for (const devtools of opened) await devtools.close();
  }
});
