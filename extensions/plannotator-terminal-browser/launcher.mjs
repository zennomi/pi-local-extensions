#!/usr/bin/env node
// Plannotator browser launcher: opens a Plannotator web UI in terminal-browser inside Rex.
//
// Plannotator runs `PLANNOTATOR_BROWSER <url>` (detached, with Pi's environment). This script
// opens `terminal-browser open <url>` to the right of the Pi pane (REX_BLOCK) when it is wider
// than tall, or below it otherwise. An explicit PI_PLANNOTATOR_TB_NARROW_COLS overrides this rule.
// It always splits inside the Pi pane's window: a new Rex window (tab) is created and made active
// on the server, but Rex apps keep showing their current tab, so the review would stay invisible.
// The opened block is recorded per URL so the Pi extension can close it when the review ends.
// On macOS with mixed display scales it also passes the scale of the display showing Rex: on its
// own, terminal-browser takes the scale of the display under the mouse cursor, so the page is
// zoomed 2x on a non-Retina display whenever the cursor happens to be on the Retina one.
// Any failure falls back to the browser Plannotator would have used without this launcher.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, realpathSync } from "node:fs";
import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

export const PANE_LABEL = "Plannotator";
export const PREVIOUS_BROWSER_ENV = "PI_PLANNOTATOR_TB_PREVIOUS_BROWSER";
export const NARROW_COLS_ENV = "PI_PLANNOTATOR_TB_NARROW_COLS";
export const REGISTRY_DIR_ENV = "PI_PLANNOTATOR_TB_DIR";
const DISPLAY_SCALE_ENV = "PIXEL_DISPLAY_SCALE";
const MAX_DISPLAY_SCALE = 8;
const REX_APP_OWNER = "Rex";
const COMMAND_TIMEOUT_MS = 5000;

/**
 * JXA: backing scale factor of the display holding most of the frontmost Rex app window, or ""
 * when all displays share one scale (terminal-browser's own guess is then right) or no Rex window
 * is on screen. terminal-browser cannot find that window itself: it looks among its process
 * ancestors, but Rex Server (not the Rex app) spawns it.
 */
const DISPLAY_SCALE_SCRIPT = `
ObjC.import("AppKit");
ObjC.import("CoreGraphics");

function overlap(startA, lengthA, startB, lengthB) {
  const end = Math.min(startA + lengthA, startB + lengthB);
  return Math.max(0, end - Math.max(startA, startB));
}

function run(argv) {
  const screens = $.NSScreen.screens.js.map((s) => ({ frame: s.frame, scale: Number(s.backingScaleFactor) }));
  if (new Set(screens.map((s) => s.scale)).size < 2) return "";
  const windows = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(
    $.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, 0))) || [];
  const win = windows.find((w) => w.kCGWindowLayer === 0 && w.kCGWindowOwnerName === argv[0]);
  if (!win) return "";
  const bounds = win.kCGWindowBounds;
  // NSScreen frames start bottom-left of the primary display, window bounds top-left.
  const primaryHeight = screens[0].frame.size.height;
  let bestScale = "";
  let bestArea = 0;
  for (const { frame, scale } of screens) {
    const top = primaryHeight - frame.origin.y - frame.size.height;
    const width = overlap(bounds.X, bounds.Width, frame.origin.x, frame.size.width);
    const height = overlap(bounds.Y, bounds.Height, top, frame.size.height);
    const area = width * height;
    if (area > bestArea) {
      bestScale = String(scale);
      bestArea = area;
    }
  }
  return bestScale;
}
`;

// Same "open nothing" values as Plannotator's browser-intent.ts.
const BROWSER_NONE_VALUES = new Set(["none", "false", "0", "off", "no", "true", "1", ":"]);
const BROWSER_ENV_NOOP_VALUES = new Set(["true", "false", "none", ":", "0", "1"]);

export function launcherPath() {
  return fileURLToPath(import.meta.url);
}

function realpathOrSelf(path) {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** True when `value` (a PLANNOTATOR_BROWSER setting) points at this launcher. */
export function isLauncher(value) {
  if (!value || !value.trim()) return false;
  return realpathOrSelf(value.trim()) === realpathOrSelf(launcherPath());
}

/** Absolute path of an executable on PATH, or undefined. */
export function findOnPath(command, env = process.env) {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, command);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // keep looking
    }
  }
  return undefined;
}

export function findTerminalBrowser(env = process.env) {
  return findOnPath("terminal-browser", env);
}

function isColumnCount(value) {
  return Number.isSafeInteger(value) && value > 0;
}

export function narrowCols(env = process.env) {
  const value = Number(env[NARROW_COLS_ENV]);
  return isColumnCount(value) ? value : undefined;
}

export function chooseLayout(size, narrow) {
  if (!size) return "below";
  if (narrow !== undefined) return size.columns >= narrow ? "right" : "below";
  if (!size.widthPx || !size.heightPx) return "below";
  return size.widthPx > size.heightPx ? "right" : "below";
}

/** `layout` doubles as the `rex split --split=` direction. */
export function buildRexArgs(layout, anchor, terminalBrowser, url, displayScale) {
  const scaleEnv = displayScale === undefined ? [] : ["--env", `${DISPLAY_SCALE_ENV}=${displayScale}`];
  return [
    "split", "-b", anchor, `--split=${layout}`, "--label", PANE_LABEL, "--json", ...scaleEnv,
    "--", terminalBrowser, "open", url,
  ];
}

export function parseDisplayScale(stdout) {
  const value = Number(stdout);
  return value > 0 && value <= MAX_DISPLAY_SCALE ? value : undefined;
}

/** Scale of the display showing Rex, when terminal-browser would otherwise guess it. Never throws. */
export async function detectDisplayScale({ env = process.env, run = runCommand, platform = process.platform } = {}) {
  // An explicit setting wins; elsewhere terminal-browser's guess is all there is.
  if (platform !== "darwin" || env[DISPLAY_SCALE_ENV]) return undefined;
  const result = await run("osascript", ["-l", "JavaScript", "-e", DISPLAY_SCALE_SCRIPT, REX_APP_OWNER], { env });
  return result.code === 0 ? parseDisplayScale(result.stdout) : undefined;
}

/** Compare pixels, not character counts: terminal cells are usually taller than wide. */
export function parseSize(stdout) {
  try {
    const { columns, rows, cell_width_px, cell_height_px } = JSON.parse(stdout);
    if (!isColumnCount(columns)) return undefined;
    // A column count alone is still usable with an explicit threshold.
    if (![rows, cell_width_px, cell_height_px].every((n) => Number.isFinite(n) && n > 0)) return { columns };
    return { columns, widthPx: columns * cell_width_px, heightPx: rows * cell_height_px };
  } catch {
    return undefined;
  }
}

/** The new block from `rex split --json` output. */
export function parseCreated(stdout) {
  try {
    const blockId = JSON.parse(stdout)?.block_ids?.[0];
    return typeof blockId === "string" && blockId ? { blockId } : undefined;
  } catch {
    return undefined;
  }
}

export function registryDir(env = process.env, uid = process.getuid?.() ?? "user") {
  return env[REGISTRY_DIR_ENV] || join(tmpdir(), `pi-plannotator-tb-${uid}`);
}

function registryPath(url, dir = registryDir()) {
  return join(dir, `${createHash("sha256").update(url).digest("hex").slice(0, 16)}.json`);
}

export async function readRecord(url, dir = registryDir()) {
  try {
    const record = JSON.parse(await readFile(registryPath(url, dir), "utf8"));
    return record && record.url === url && typeof record.blockId === "string" ? record : undefined;
  } catch {
    return undefined;
  }
}

export async function writeRecord(record, dir = registryDir()) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(registryPath(record.url, dir), `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

export async function removeRecord(url, dir = registryDir()) {
  await rm(registryPath(url, dir), { force: true });
}

/**
 * What Plannotator would have launched without this launcher (mirrors openBrowser in
 * @plannotator/pi-extension/server/network.ts). Undefined means "open nothing".
 */
export function fallbackCommand(url, { previous, browser, platform = process.platform } = {}) {
  const prev = previous?.trim();
  if (prev && !isLauncher(prev)) {
    if (BROWSER_NONE_VALUES.has(prev.toLowerCase())) return undefined;
    if (platform === "darwin" && !(prev.includes("/") && !prev.endsWith(".app"))) {
      return { command: "open", args: ["-a", prev, url] };
    }
    return { command: prev, args: [url] };
  }
  const shared = browser?.trim();
  if (shared && !BROWSER_ENV_NOOP_VALUES.has(shared.toLowerCase()) && !isLauncher(shared)) {
    return { command: shared, args: [url] };
  }
  if (platform === "darwin") return { command: "open", args: [url] };
  if (platform === "win32") return { command: "cmd.exe", args: ["/c", "start", "", url] };
  return { command: "xdg-open", args: [url] };
}

/** Run a command; never rejects. */
export function runCommand(command, args, { env = process.env, timeout = COMMAND_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    execFile(command, args, { env, timeout, encoding: "utf8" }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
      resolve({ code, stdout: stdout ?? "", stderr: stderr || (error ? error.message : "") });
    });
  });
}

function rexBinary(env) {
  return findOnPath("rex", env) ?? "rex";
}

/**
 * Open `url` in terminal-browser inside Rex. Reuses (focuses) a still-open pane for the same URL.
 * Throws when Rex cannot create the pane.
 */
export async function openInRex(url, { env = process.env, run = runCommand, terminalBrowser, rex, platform } = {}) {
  const anchor = env.REX_BLOCK;
  if (!anchor) throw new Error("REX_BLOCK is not set");
  const tb = terminalBrowser ?? findTerminalBrowser(env);
  if (!tb) throw new Error("terminal-browser is not on PATH");
  const rexBin = rex ?? rexBinary(env);
  const dir = registryDir(env);
  const opts = { env };

  const existing = await readRecord(url, dir);
  if (existing) {
    const alive = await run(rexBin, ["block", "inspect", existing.blockId], opts);
    if (alive.code === 0 && (await run(rexBin, ["block", "focus", existing.blockId], opts)).code === 0) {
      return { action: "focused", record: existing };
    }
    await removeRecord(url, dir);
  }

  const [size, displayScale] = await Promise.all([
    run(rexBin, ["block", "call", "-b", anchor, "size"], opts),
    detectDisplayScale({ env, run, platform }).catch(() => undefined),
  ]);
  const layout = chooseLayout(size.code === 0 ? parseSize(size.stdout) : undefined, narrowCols(env));
  const created = await run(rexBin, buildRexArgs(layout, anchor, tb, url, displayScale), opts);
  if (created.code !== 0) throw new Error(`rex split --split=${layout} failed: ${created.stderr.trim()}`);
  const ids = parseCreated(created.stdout);
  if (!ids) throw new Error(`unexpected rex output: ${created.stdout.trim()}`);
  const record = { url, layout, ...ids, anchor, createdAt: new Date().toISOString() };
  await writeRecord(record, dir);
  return { action: "opened", record };
}

/** Close the pane opened for `url`, if any. Never throws. Returns true when a record existed. */
export async function closeForUrl(url, { env = process.env, run = runCommand, rex } = {}) {
  const dir = registryDir(env);
  const record = await readRecord(url, dir);
  if (!record) return false;
  // Close only the block: never the window, which also holds the Pi pane (or, for records from
  // older versions that opened a tab, possibly panes the user added). Rex drops an empty tab.
  await run(rex ?? rexBinary(env), ["block", "close", record.blockId], { env });
  await removeRecord(url, dir).catch(() => undefined);
  return true;
}

async function log(message, env = process.env) {
  const dir = registryDir(env);
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await appendFile(join(dir, "launcher.log"), `${new Date().toISOString()} ${message}\n`, { mode: 0o600 });
  } catch {
    // logging is best effort
  }
}

function spawnFallback(url, env) {
  const target = fallbackCommand(url, { previous: env[PREVIOUS_BROWSER_ENV], browser: env.BROWSER });
  if (!target) return Promise.resolve(true);
  return new Promise((resolve) => {
    const child = spawn(target.command, target.args, { detached: true, stdio: "ignore", env });
    child.once("spawn", () => {
      child.unref();
      resolve(true);
    });
    child.once("error", (error) => {
      void log(`fallback ${target.command} failed: ${error.message}`, env);
      resolve(false);
    });
  });
}

export async function main(argv = process.argv, env = process.env) {
  const url = argv[2];
  if (!url) {
    process.stderr.write("usage: launcher.mjs <url>\n");
    return 2;
  }
  try {
    await openInRex(url, { env });
    return 0;
  } catch (error) {
    await log(`terminal-browser unavailable for ${url}: ${error instanceof Error ? error.message : String(error)}`, env);
    return (await spawnFallback(url, env)) ? 0 : 1;
  }
}

const invokedDirectly = (() => {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(launcherPath());
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  main().then((code) => process.exit(code));
}
