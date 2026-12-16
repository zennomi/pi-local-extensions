import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerPlannotatorTerminalBrowser } from "../../extensions/plannotator-terminal-browser/index.js";
import {
  launcherPath,
  readRecord,
  writeRecord,
  type Run,
} from "../../extensions/plannotator-terminal-browser/launcher.mjs";

type Handler = (event: unknown, ctx: unknown) => unknown;
type CommandHandler = (args: string, ctx: unknown) => Promise<void>;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(over: NodeJS.ProcessEnv = {}, opts: { terminalBrowser?: string | undefined } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pi-tb-ext-"));
  dirs.push(dir);
  const env: NodeJS.ProcessEnv = { REX_BLOCK: "block:pi", PI_PLANNOTATOR_TB_DIR: dir, ...over };
  const handlers: Record<string, Handler> = {};
  const events: Record<string, (value: unknown) => void> = {};
  let command: CommandHandler | undefined;
  const pi = {
    on: (name: string, h: Handler) => { handlers[name] = h; },
    events: { on: (name: string, h: (value: unknown) => void) => { events[name] = h; } },
    registerCommand: (_name: string, options: { handler: CommandHandler }) => { command = options.handler; },
    exec: vi.fn(async () => ({ code: 0, stdout: "", stderr: "", killed: false })),
  } as unknown as ExtensionAPI;
  const run = vi.fn<Run>(async () => ({ code: 0, stdout: "", stderr: "" }));
  const terminalBrowser = "terminalBrowser" in opts ? opts.terminalBrowser : "/bin/tb";
  registerPlannotatorTerminalBrowser(pi, { env, run, findTerminalBrowser: () => terminalBrowser });
  const notify = vi.fn();
  const ctx = (mode = "tui") => ({
    mode,
    cwd: "/",
    ui: { notify },
    sessionManager: { getSessionId: () => "session-1" },
  });
  return { env, dir, handlers, events, run, notify, ctx, pi, command: () => command! };
}

describe("plannotator-terminal-browser extension", () => {
  it("routes PLANNOTATOR_BROWSER to the launcher in a Rex TUI session and restores it on shutdown", () => {
    const t = setup({ PLANNOTATOR_BROWSER: "Safari" });
    t.handlers.session_start({}, t.ctx());
    expect(t.env.PLANNOTATOR_BROWSER).toBe(launcherPath());
    expect(t.env.PI_PLANNOTATOR_TB_PREVIOUS_BROWSER).toBe("Safari");
    t.handlers.session_shutdown({}, t.ctx());
    expect(t.env.PLANNOTATOR_BROWSER).toBe("Safari");
    expect(t.env.PI_PLANNOTATOR_TB_PREVIOUS_BROWSER).toBeUndefined();
  });

  it("does not record an inherited launcher as the previous browser", () => {
    const t = setup({ PLANNOTATOR_BROWSER: launcherPath(), PI_PLANNOTATOR_TB_PREVIOUS_BROWSER: "" });
    t.handlers.session_start({}, t.ctx());
    expect(t.env.PLANNOTATOR_BROWSER).toBe(launcherPath());
    expect(t.env.PI_PLANNOTATOR_TB_PREVIOUS_BROWSER).toBe("");
    t.handlers.session_shutdown({}, t.ctx());
    expect(t.env.PLANNOTATOR_BROWSER).toBeUndefined();
  });

  it("leaves Plannotator alone outside Rex, outside the TUI, or without terminal-browser", () => {
    for (const [env, mode, tb] of [
      [{ REX_BLOCK: "" }, "tui", "/bin/tb"],
      [{}, "rpc", "/bin/tb"],
      [{}, "tui", undefined],
    ] as const) {
      const t = setup({ ...env, PLANNOTATOR_BROWSER: "Safari" }, { terminalBrowser: tb });
      t.handlers.session_start({}, t.ctx(mode));
      expect(t.env.PLANNOTATOR_BROWSER).toBe("Safari");
    }
    // An inherited launcher is unwrapped so the child does not route to Rex it cannot use.
    const child = setup({ REX_BLOCK: "", PLANNOTATOR_BROWSER: launcherPath(), PI_PLANNOTATOR_TB_PREVIOUS_BROWSER: "Safari" });
    child.handlers.session_start({}, child.ctx());
    expect(child.env.PLANNOTATOR_BROWSER).toBe("Safari");
    expect(child.env.PI_PLANNOTATOR_TB_PREVIOUS_BROWSER).toBeUndefined();
  });

  it("does not clobber a later change on shutdown", () => {
    const t = setup();
    t.handlers.session_start({}, t.ctx());
    t.env.PLANNOTATOR_BROWSER = "Firefox";
    t.handlers.session_shutdown({}, t.ctx());
    expect(t.env.PLANNOTATOR_BROWSER).toBe("Firefox");
  });

  it("closes the review's pane when the session closes", async () => {
    const t = setup();
    t.handlers.session_start({}, t.ctx());
    const url = "http://localhost:19432/";
    await writeRecord({ url, layout: "right", blockId: "block:tb", anchor: "block:pi", createdAt: "x" }, t.dir);
    t.events["plannotator:session-opened"]({ url, piSessionId: "session-1", action: "plan-review" });
    t.events["plannotator:session-closed"]({ url, outcome: "approved" });
    await vi.waitFor(async () => expect(await readRecord(url, t.dir)).toBeUndefined());
    expect(t.run).toHaveBeenCalledWith(expect.any(String), ["block", "close", "block:tb"], expect.anything());
  });

  it("reports the active split rule in /plannotator-tb status", async () => {
    const t = setup();
    t.handlers.session_start({}, t.ctx());
    await t.command()("status", t.ctx());
    expect(t.notify).toHaveBeenLastCalledWith(expect.stringContaining("wider than it is tall"), "info");
    t.env.PI_PLANNOTATOR_TB_NARROW_COLS = "180";
    await t.command()("status", t.ctx());
    expect(t.notify).toHaveBeenLastCalledWith(expect.stringContaining("≥ 180 columns"), "info");
  });

  it("toggles with /plannotator-tb on|off and reopens the last review", async () => {
    const t = setup();
    t.handlers.session_start({}, t.ctx());
    await t.command()("off", t.ctx());
    expect(t.env.PLANNOTATOR_BROWSER).toBeUndefined();
    await t.command()("status", t.ctx());
    expect(t.notify).toHaveBeenLastCalledWith(expect.stringContaining("original browser"), "info");
    await t.command()("on", t.ctx());
    expect(t.env.PLANNOTATOR_BROWSER).toBe(launcherPath());

    await t.command()("open", t.ctx());
    expect(t.notify).toHaveBeenLastCalledWith(expect.stringContaining("No open"), "warning");
    t.events["plannotator:session-opened"]({ url: "http://localhost:1/", piSessionId: "session-1" });
    await t.command()("open", t.ctx());
    expect(t.pi.exec).toHaveBeenCalledWith(process.execPath, [launcherPath(), "http://localhost:1/"], expect.anything());
  });
});
