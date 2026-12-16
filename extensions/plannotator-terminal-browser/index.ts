import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  closeForUrl,
  findTerminalBrowser as findTerminalBrowserOnPath,
  isLauncher,
  launcherPath,
  narrowCols,
  PREVIOUS_BROWSER_ENV,
  runCommand,
  type Run,
} from "./launcher.mjs";

/**
 * Routes every Plannotator web UI (plan review, code review, annotate, ...) to terminal-browser in Rex:
 * a pane to the right when Pi's pane is wider than tall, or below otherwise. The pane closes when the
 * review ends. Only interactive Pi sessions inside Rex are affected.
 */

type LastReview = { sessionId: string; lastUrl?: string };
const cacheKey = Symbol.for("pi-local-extensions.plannotator-terminal-browser.last-review");
const globalCache = globalThis as typeof globalThis & { [cacheKey]?: LastReview };

export interface Deps {
  env?: NodeJS.ProcessEnv;
  run?: Run;
  /** Locates terminal-browser; defaults to a PATH lookup. */
  findTerminalBrowser?: (env: NodeJS.ProcessEnv) => string | undefined;
}

export function ineligibleReason(
  mode: string,
  env: NodeJS.ProcessEnv,
  findTerminalBrowser: (env: NodeJS.ProcessEnv) => string | undefined,
): string | undefined {
  if (mode !== "tui") return "terminal-browser review needs interactive Pi";
  if (!env.REX_BLOCK) return "terminal-browser review needs Pi running inside a Rex pane (REX_BLOCK unset)";
  if (!findTerminalBrowser(env)) return "terminal-browser is not on PATH";
  return undefined;
}

export function registerPlannotatorTerminalBrowser(pi: ExtensionAPI, deps: Deps = {}): void {
  const env = deps.env ?? process.env;
  const run = deps.run ?? runCommand;
  const findTerminalBrowser = deps.findTerminalBrowser ?? findTerminalBrowserOnPath;
  const launcher = launcherPath();

  let ctx: ExtensionContext | undefined;
  let active = false;
  let previous: string | undefined;
  let previousFallback: string | undefined;

  /** A child Pi inherits our launcher in its env but not ownership of it: unwrap before deciding. */
  function normalizeInherited(): void {
    if (active || !isLauncher(env.PLANNOTATOR_BROWSER)) return;
    const inherited = env[PREVIOUS_BROWSER_ENV];
    if (inherited && !isLauncher(inherited)) env.PLANNOTATOR_BROWSER = inherited;
    else delete env.PLANNOTATOR_BROWSER;
    delete env[PREVIOUS_BROWSER_ENV];
  }

  function enable(current: ExtensionContext, explicit: boolean): void {
    if (active) return;
    normalizeInherited();
    const reason = ineligibleReason(current.mode, env, findTerminalBrowser);
    if (reason) {
      if (explicit) current.ui.notify(`${reason}; Plannotator keeps its browser setting.`, "warning");
      return;
    }
    previous = env.PLANNOTATOR_BROWSER;
    previousFallback = env[PREVIOUS_BROWSER_ENV];
    env[PREVIOUS_BROWSER_ENV] = previous ?? "";
    env.PLANNOTATOR_BROWSER = launcher;
    active = true;
  }

  function disable(): void {
    if (!active) return;
    // Restore only a setting we still own; never clobber a later change by someone else.
    if (isLauncher(env.PLANNOTATOR_BROWSER)) {
      if (previous === undefined) delete env.PLANNOTATOR_BROWSER;
      else env.PLANNOTATOR_BROWSER = previous;
    }
    if (previousFallback === undefined) delete env[PREVIOUS_BROWSER_ENV];
    else env[PREVIOUS_BROWSER_ENV] = previousFallback;
    active = false;
  }

  pi.on("session_start", (_event, current) => {
    normalizeInherited();
    ctx = current;
    const sessionId = current.sessionManager.getSessionId();
    if (globalCache[cacheKey]?.sessionId !== sessionId) globalCache[cacheKey] = { sessionId };
    enable(current, false);
  });

  pi.on("session_shutdown", () => {
    disable();
    ctx = undefined;
  });

  pi.events.on("plannotator:session-opened", (value) => {
    const event = value as { url?: unknown; piSessionId?: unknown };
    if (!ctx || typeof event.url !== "string") return;
    const sessionId = ctx.sessionManager.getSessionId();
    if (typeof event.piSessionId === "string" && event.piSessionId !== sessionId) return;
    globalCache[cacheKey] = { sessionId, lastUrl: event.url };
  });

  pi.events.on("plannotator:session-closed", (value) => {
    const event = value as { url?: unknown };
    if (typeof event.url !== "string") return;
    const state = globalCache[cacheKey];
    if (state?.lastUrl === event.url) delete state.lastUrl;
    // The pane may already be gone (closed by hand): closeForUrl never throws.
    void closeForUrl(event.url, { env, run }).catch(() => undefined);
  });

  pi.registerCommand("plannotator-tb", {
    description: "Plannotator in terminal-browser (Rex): status | open | on | off (on/off apply until reload)",
    handler: async (args, current) => {
      const command = args.trim() || "status";
      if (command === "on") {
        enable(current, true);
        if (!active) return;
      } else if (command === "off") {
        disable();
      } else if (command === "open") {
        const state = globalCache[cacheKey];
        if (!state?.lastUrl || state.sessionId !== current.sessionManager.getSessionId()) {
          current.ui.notify("No open Plannotator review recorded in this session.", "warning");
          return;
        }
        enable(current, true);
        if (!active) return;
        const result = await pi.exec(process.execPath, [launcher, state.lastUrl], { cwd: current.cwd, timeout: 20000 });
        if (result.code !== 0) current.ui.notify(`Could not reopen ${state.lastUrl}`, "error");
        return;
      } else if (command !== "status") {
        current.ui.notify("Usage: /plannotator-tb [status|open|on|off]", "warning");
        return;
      }
      const last = globalCache[cacheKey]?.lastUrl;
      const narrow = narrowCols(env);
      const rule = narrow === undefined ? "is wider than it is tall" : `has ≥ ${narrow} columns`;
      current.ui.notify(
        active
          ? `Plannotator → terminal-browser: split right when this pane ${rule}, otherwise below.${last ? ` Open review: ${last}` : ""}`
          : "Plannotator uses its original browser setting. /plannotator-tb on to enable.",
        "info",
      );
    },
  });
}

export default function plannotatorTerminalBrowser(pi: ExtensionAPI): void {
  registerPlannotatorTerminalBrowser(pi);
}
