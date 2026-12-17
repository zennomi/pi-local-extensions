import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildRexArgs,
  chooseLayout,
  closeForUrl,
  detectDisplayScale,
  fallbackCommand,
  launcherPath,
  narrowCols,
  openInRex,
  parseCreated,
  parseDisplayScale,
  parseSize,
  readRecord,
  writeRecord,
  type Run,
  type RunResult,
} from "../../extensions/plannotator-terminal-browser/launcher.mjs";

const URL_A = "http://localhost:19432/";
const WIDE_PANE = '{"columns":141,"rows":51,"cell_width_px":19,"cell_height_px":39}';
const TALL_PANE = '{"columns":180,"rows":100,"cell_width_px":10,"cell_height_px":20}';
const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });
const fail = (stderr = "boom"): RunResult => ({ code: 1, stdout: "", stderr });

const dirs: string[] = [];
function tempEnv(over: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const dir = mkdtempSync(join(tmpdir(), "pi-tb-test-"));
  dirs.push(dir);
  return { REX_BLOCK: "block:pi", PI_PLANNOTATOR_TB_DIR: dir, PATH: "", ...over };
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Fake `rex` keyed by subcommand; `osascript` (display scale lookup) is keyed by its name. */
function fakeRex(responses: Record<string, RunResult>) {
  const calls: string[][] = [];
  const run = vi.fn<Run>(async (command, args) => {
    if (command === "osascript") return responses.osascript ?? fail("no osascript");
    calls.push(args);
    const key = args[0] === "block" ? `block ${args[1]}` : args[0];
    return responses[key] ?? fail(`unexpected ${args.join(" ")}`);
  });
  return { run, calls };
}

describe("layout", () => {
  it("splits right only when the pane is wider than tall in pixels", () => {
    const wide = parseSize(WIDE_PANE);
    expect(wide).toEqual({ columns: 141, widthPx: 2679, heightPx: 1989 });
    expect(chooseLayout(wide)).toBe("right");
    expect(chooseLayout(parseSize('{"columns":100,"rows":50,"cell_width_px":10,"cell_height_px":20}'))).toBe("below");
    expect(chooseLayout(parseSize(TALL_PANE))).toBe("below");
  });

  it("splits below when Rex cannot provide valid dimensions", () => {
    for (const output of [
      "nope",
      '{"columns":200,"rows":50}',
      '{"columns":200,"cell_width_px":10,"cell_height_px":20}',
      '{"columns":200,"rows":50,"cell_width_px":10,"cell_height_px":0}',
      '{"columns":200,"rows":-1,"cell_width_px":10,"cell_height_px":20}',
      '{"columns":"200","rows":50,"cell_width_px":10,"cell_height_px":20}',
    ]) {
      expect(chooseLayout(parseSize(output))).toBe("below");
    }
  });

  it("only overrides the aspect ratio with an explicit positive column threshold", () => {
    expect(narrowCols({})).toBeUndefined();
    expect(narrowCols({ PI_PLANNOTATOR_TB_NARROW_COLS: "junk" })).toBeUndefined();
    expect(narrowCols({ PI_PLANNOTATOR_TB_NARROW_COLS: "0" })).toBeUndefined();
    const threshold = narrowCols({ PI_PLANNOTATOR_TB_NARROW_COLS: "200" });
    expect(threshold).toBe(200);
    expect(chooseLayout(parseSize('{"columns":200}'), threshold)).toBe("right");
    expect(chooseLayout({ columns: 199, widthPx: 1990, heightPx: 800 }, threshold)).toBe("below");
    expect(chooseLayout(undefined, threshold)).toBe("below");
  });

  it("parses the created block", () => {
    expect(parseCreated('{"anchor_id":"a","block_ids":["block:x"]}')).toEqual({ blockId: "block:x" });
    expect(parseCreated('{"block_ids":[]}')).toBeUndefined();
  });
});

describe("rex argv", () => {
  it("splits right of the Pi pane", () => {
    expect(buildRexArgs("right", "block:pi", "/bin/tb", URL_A)).toEqual([
      "split", "-b", "block:pi", "--split=right", "--label", "Plannotator", "--json",
      "--", "/bin/tb", "open", URL_A,
    ]);
  });

  it("splits below the Pi pane, never in a new tab the Rex app would not show", () => {
    expect(buildRexArgs("below", "block:pi", "/bin/tb", URL_A)).toEqual([
      "split", "-b", "block:pi", "--split=below", "--label", "Plannotator", "--json",
      "--", "/bin/tb", "open", URL_A,
    ]);
  });
});

describe("display scale", () => {
  it("passes the scale to terminal-browser only when known", () => {
    expect(buildRexArgs("right", "block:pi", "/bin/tb", URL_A, 1)).toEqual([
      "split", "-b", "block:pi", "--split=right", "--label", "Plannotator", "--json",
      "--env", "PIXEL_DISPLAY_SCALE=1", "--", "/bin/tb", "open", URL_A,
    ]);
    expect(buildRexArgs("right", "block:pi", "/bin/tb", URL_A, undefined)).not.toContain("--env");
  });

  it("parses only a plausible positive scale", () => {
    expect(parseDisplayScale("2\n")).toBe(2);
    expect(parseDisplayScale("1.5")).toBe(1.5);
    for (const output of ["", "\n", "0", "-1", "abc", "100"]) expect(parseDisplayScale(output)).toBeUndefined();
  });

  it("asks macOS for the Rex window's display", async () => {
    const run = vi.fn<Run>(async () => ok("1\n"));
    expect(await detectDisplayScale({ env: {}, run, platform: "darwin" })).toBe(1);
    const [command, args] = run.mock.calls[0];
    expect(command).toBe("osascript");
    expect(args.slice(0, 3)).toEqual(["-l", "JavaScript", "-e"]);
    expect(args.at(-1)).toBe("Rex");
  });

  it("leaves terminal-browser's guess alone off macOS, with an explicit scale, or on failure", async () => {
    const run = vi.fn<Run>(async () => ok("2"));
    expect(await detectDisplayScale({ env: {}, run, platform: "linux" })).toBeUndefined();
    expect(await detectDisplayScale({ env: { PIXEL_DISPLAY_SCALE: "2" }, run, platform: "darwin" })).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
    expect(await detectDisplayScale({ env: {}, run: async () => fail(), platform: "darwin" })).toBeUndefined();
    // Single-scale setups or no Rex window on screen: the script prints nothing.
    expect(await detectDisplayScale({ env: {}, run: async () => ok(""), platform: "darwin" })).toBeUndefined();
  });
});

describe("registry", () => {
  it("keeps one record per URL", async () => {
    const dir = tempEnv().PI_PLANNOTATOR_TB_DIR;
    const record = { url: URL_A, layout: "right" as const, blockId: "block:tb", anchor: "block:pi", createdAt: "x" };
    await writeRecord(record, dir);
    expect(await readRecord(URL_A, dir)).toEqual(record);
    expect(await readRecord("http://localhost:19433/", dir)).toBeUndefined();
  });
});

describe("fallback", () => {
  it("runs a previous browser path directly", () => {
    expect(fallbackCommand(URL_A, { previous: "/usr/local/bin/my-browser", platform: "darwin" })).toEqual({
      command: "/usr/local/bin/my-browser",
      args: [URL_A],
    });
  });

  it("opens a previous app name with open -a on macOS", () => {
    expect(fallbackCommand(URL_A, { previous: "Safari", platform: "darwin" })).toEqual({
      command: "open",
      args: ["-a", "Safari", URL_A],
    });
  });

  it("uses the system opener when nothing was set, and never itself", () => {
    expect(fallbackCommand(URL_A, { platform: "darwin" })).toEqual({ command: "open", args: [URL_A] });
    expect(fallbackCommand(URL_A, { previous: "", platform: "linux" })).toEqual({ command: "xdg-open", args: [URL_A] });
    expect(fallbackCommand(URL_A, { previous: launcherPath(), platform: "darwin" })).toEqual({
      command: "open",
      args: [URL_A],
    });
  });

  it("honors BROWSER and an explicit none", () => {
    expect(fallbackCommand(URL_A, { browser: "firefox", platform: "linux" })).toEqual({
      command: "firefox",
      args: [URL_A],
    });
    expect(fallbackCommand(URL_A, { browser: "true", platform: "darwin" })).toEqual({ command: "open", args: [URL_A] });
    expect(fallbackCommand(URL_A, { previous: "none", platform: "darwin" })).toBeUndefined();
  });
});

describe("openInRex", () => {
  it.each([
    { pane: "wide", size: ok(WIDE_PANE), layout: "right" },
    { pane: "tall", size: ok(TALL_PANE), layout: "below" },
    { pane: "unknown", size: fail(), layout: "below" },
  ])("splits $layout and records the block ($pane pane)", async ({ size, layout }) => {
    const env = tempEnv();
    const { run, calls } = fakeRex({
      "block call": size,
      split: ok('{"anchor_id":"block:pi","block_ids":["block:tb"]}'),
    });
    const result = await openInRex(URL_A, { env, run, terminalBrowser: "/bin/tb", rex: "rex" });
    expect(result.action).toBe("opened");
    expect(calls[0]).toEqual(["block", "call", "-b", "block:pi", "size"]);
    expect(calls[1].slice(0, 4)).toEqual(["split", "-b", "block:pi", `--split=${layout}`]);
    expect(await readRecord(URL_A, env.PI_PLANNOTATOR_TB_DIR)).toMatchObject({
      url: URL_A,
      layout,
      blockId: "block:tb",
      anchor: "block:pi",
    });
  });

  it("opens terminal-browser at the scale of the display showing Rex", async () => {
    const env = tempEnv();
    const { run, calls } = fakeRex({
      osascript: ok("1\n"),
      "block call": ok(WIDE_PANE),
      split: ok('{"block_ids":["block:tb"]}'),
    });
    await openInRex(URL_A, { env, run, terminalBrowser: "/bin/tb", rex: "rex", platform: "darwin" });
    expect(calls[1]).toEqual(buildRexArgs("right", "block:pi", "/bin/tb", URL_A, 1));
  });

  it("still opens when the display scale is unknown", async () => {
    const env = tempEnv();
    const { run, calls } = fakeRex({ "block call": ok(WIDE_PANE), split: ok('{"block_ids":["block:tb"]}') });
    await openInRex(URL_A, { env, run, terminalBrowser: "/bin/tb", rex: "rex", platform: "darwin" });
    expect(calls[1]).toEqual(buildRexArgs("right", "block:pi", "/bin/tb", URL_A));
  });

  it("focuses a still-open pane instead of opening another", async () => {
    const env = tempEnv();
    await writeRecord(
      { url: URL_A, layout: "right", blockId: "block:old", anchor: "block:pi", createdAt: "x" },
      env.PI_PLANNOTATOR_TB_DIR,
    );
    const { run, calls } = fakeRex({ "block inspect": ok("{}"), "block focus": ok() });
    const result = await openInRex(URL_A, { env, run, terminalBrowser: "/bin/tb", rex: "rex" });
    expect(result.action).toBe("focused");
    expect(calls.map((c) => c.slice(0, 2).join(" "))).toEqual(["block inspect", "block focus"]);
  });

  it("replaces a stale record whose pane is gone", async () => {
    const env = tempEnv();
    await writeRecord(
      { url: URL_A, layout: "right", blockId: "block:old", anchor: "block:pi", createdAt: "x" },
      env.PI_PLANNOTATOR_TB_DIR,
    );
    const { run } = fakeRex({
      "block inspect": fail("not found"),
      "block call": ok('{"columns":200}'),
      split: ok('{"block_ids":["block:new"]}'),
    });
    const result = await openInRex(URL_A, { env, run, terminalBrowser: "/bin/tb", rex: "rex" });
    expect(result).toMatchObject({ action: "opened", record: { blockId: "block:new" } });
  });

  it("fails without Rex, terminal-browser, or a created block", async () => {
    const { run } = fakeRex({ "block call": ok('{"columns":200}'), split: fail("no server") });
    await expect(openInRex(URL_A, { env: tempEnv({ REX_BLOCK: "" }), run, terminalBrowser: "/bin/tb" })).rejects.toThrow(
      /REX_BLOCK/,
    );
    await expect(openInRex(URL_A, { env: tempEnv(), run })).rejects.toThrow(/terminal-browser/);
    await expect(openInRex(URL_A, { env: tempEnv(), run, terminalBrowser: "/bin/tb", rex: "rex" })).rejects.toThrow(
      /no server/,
    );
  });
});

describe("closeForUrl", () => {
  it("closes the recorded block and forgets it", async () => {
    const env = tempEnv();
    await writeRecord(
      { url: URL_A, layout: "below", blockId: "block:tb", anchor: "block:pi", createdAt: "x" },
      env.PI_PLANNOTATOR_TB_DIR,
    );
    const { run, calls } = fakeRex({ "block close": ok() });
    expect(await closeForUrl(URL_A, { env, run, rex: "rex" })).toBe(true);
    expect(calls).toEqual([["block", "close", "block:tb"]]);
    expect(await readRecord(URL_A, env.PI_PLANNOTATOR_TB_DIR)).toBeUndefined();
  });

  it("does nothing for a URL it did not open, and ignores an already-closed pane", async () => {
    const env = tempEnv();
    const { run, calls } = fakeRex({ "block close": fail("gone") });
    expect(await closeForUrl(URL_A, { env, run, rex: "rex" })).toBe(false);
    expect(calls).toEqual([]);
    await writeRecord(
      { url: URL_A, layout: "right", blockId: "block:tb", anchor: "block:pi", createdAt: "x" },
      env.PI_PLANNOTATOR_TB_DIR,
    );
    expect(await closeForUrl(URL_A, { env, run, rex: "rex" })).toBe(true);
    expect(await readRecord(URL_A, env.PI_PLANNOTATOR_TB_DIR)).toBeUndefined();
  });
});
