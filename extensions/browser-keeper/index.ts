import { spawn } from "node:child_process";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Keeps pi-browser-harness's single browser connection alive across pi sessions.
 *
 * Edge/Chrome asks "Allow remote debugging?" for every new DevTools WebSocket, and the harness daemon exits
 * after 30 idle minutes. On every session start this extension makes sure keeper.mjs is running: a detached
 * process that holds a permanent client on the daemon (so it never idles out), respawns the daemon, re-dials
 * on a drop, and triggers the com.pi.edge-autoallow helper. It never opens a DevTools connection itself.
 */

export const KEEPER_SOCKET = "/tmp/pi-browser-keeper.sock";

export interface KeeperStatus {
  readonly pid: number;
  readonly startedAt: string;
  readonly daemonRegistered: boolean;
  readonly edgeUp: boolean | null;
  readonly chromeOk: boolean;
  readonly lastOkAt: string | null;
  readonly lastError: string | null;
  readonly drops: number;
  readonly autoAllow: "ok" | "not-trusted" | "not-installed";
}

export interface KeeperDeps {
  readonly socketPath?: string;
  readonly readStatus?: (socketPath: string) => Promise<KeeperStatus | null>;
  readonly spawnKeeper?: () => void;
  readonly sleep?: (ms: number) => Promise<void>;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function isHarnessEnabled(pi: ExtensionAPI): boolean {
  return pi.getCommands().some(
    (command) => command.name === "browser-status" && command.sourceInfo?.path?.includes("pi-browser-harness"),
  );
}

/** The keeper answers every connection with one JSON line; no answer means it is not running. */
export function readKeeperStatus(socketPath: string = KEEPER_SOCKET, timeoutMs = 1_500): Promise<KeeperStatus | null> {
  return new Promise((resolve) => {
    let data = "";
    let settled = false;
    const sock = connect(socketPath);
    const finish = (v: KeeperStatus | null): void => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(v);
    };
    sock.setTimeout(timeoutMs, () => finish(null));
    sock.on("error", () => finish(null));
    sock.on("data", (chunk: Buffer) => {
      data += chunk.toString("utf8");
      const nl = data.indexOf("\n");
      if (nl < 0) return;
      try {
        finish(JSON.parse(data.slice(0, nl)) as KeeperStatus);
      } catch {
        finish(null);
      }
    });
    sock.on("end", () => finish(null));
  });
}

export const keeperScriptPath = (): string => join(dirname(fileURLToPath(import.meta.url)), "keeper.mjs");

/** Node that runs the keeper: pi's own Node, or `node` from PATH when pi is a Bun-compiled binary. */
export const keeperNode = (
  versions: Readonly<Record<string, string | undefined>> = process.versions,
  execPath: string = process.execPath,
): string => process.env["PI_BROWSER_NODE"] ?? ("bun" in versions ? "node" : execPath);

// Detached from pi like the harness daemon, so it outlives this session; spawned from pi (not launchd) so it
// inherits the terminal's privacy grants and can read the browser's DevToolsActivePort file.
export function spawnKeeper(): void {
  const child = spawn(keeperNode(), [keeperScriptPath()], { detached: true, stdio: "ignore", env: { ...process.env } });
  child.on("error", () => undefined);
  child.unref();
}

/** Returns the keeper's status, starting it first when it is not running. */
export async function ensureKeeper(deps: KeeperDeps = {}): Promise<{ started: boolean; status: KeeperStatus | null }> {
  const socketPath = deps.socketPath ?? KEEPER_SOCKET;
  const read = deps.readStatus ?? ((p: string) => readKeeperStatus(p));
  const pause = deps.sleep ?? sleep;
  const existing = await read(socketPath);
  if (existing) return { started: false, status: existing };
  (deps.spawnKeeper ?? spawnKeeper)();
  for (let i = 0; i < 20; i++) {
    await pause(250);
    const s = await read(socketPath);
    if (s) return { started: true, status: s };
  }
  return { started: true, status: null };
}

export function describeStatus(s: KeeperStatus | null): { level: "info" | "warning"; text: string } {
  if (!s) return { level: "warning", text: "Browser keeper did not start; see ~/Library/Logs/pi-browser/keeper.log" };
  const allow =
    s.autoAllow === "ok"
      ? ""
      : s.autoAllow === "not-trusted"
        ? " Auto-allow lacks Accessibility permission: enable 'edge-autoallow' in System Settings > Privacy & Security > Accessibility."
        : " Auto-allow helper not installed: run extensions/browser-keeper/install-autoallow.sh.";
  if (s.edgeUp === false) {
    return {
      level: "warning",
      text: "Browser remote debugging is off: open edge://inspect/#remote-debugging and enable it." + allow,
    };
  }
  if (!s.daemonRegistered) return { level: "warning", text: "Browser keeper is starting the daemon…" + allow };
  return {
    level: allow ? "warning" : "info",
    text: (s.chromeOk ? "Browser keeper: Edge connection kept alive ✓" : "Browser keeper: connecting to Edge…") + allow,
  };
}

export function registerBrowserKeeper(pi: ExtensionAPI, deps: KeeperDeps = {}): void {
  let notified = false;

  pi.on("session_start", async (event, ctx) => {
    if (!isHarnessEnabled(pi)) return;
    try {
      const { status } = await ensureKeeper(deps);
      // One notice per pi process, at startup, and only with a UI.
      if (notified || event.reason !== "startup" || !ctx.hasUI) return;
      notified = true;
      const d = describeStatus(status);
      ctx.ui.notify(d.text, d.level);
    } catch (error) {
      if (ctx.hasUI) ctx.ui.notify(`Browser keeper failed: ${String(error)}`, "warning");
    }
  });

  pi.registerCommand("browser-keeper", {
    description: "Show the browser keeper status (persistent Edge connection)",
    handler: async (_args, ctx) => {
      const { started, status } = await ensureKeeper(deps);
      const d = describeStatus(status);
      const lines = [d.text];
      if (status) {
        lines.push(
          `keeper pid ${status.pid}${started ? " (just started)" : ""}, since ${status.startedAt}`,
          `drops recovered: ${status.drops}, last ok: ${status.lastOkAt ?? "never"}`,
        );
        if (status.lastError) lines.push(`last error: ${status.lastError}`);
      }
      lines.push("logs: ~/Library/Logs/pi-browser/{keeper,daemon,autoallow}.log");
      ctx.ui.notify(lines.join("\n"), d.level);
    },
  });
}

export default registerBrowserKeeper;
