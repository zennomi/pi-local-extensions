import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  describeStatus,
  ensureKeeper,
  isHarnessEnabled,
  keeperScriptPath,
  readKeeperStatus,
  registerBrowserKeeper,
  type KeeperStatus,
} from "../../extensions/browser-keeper/index.js";

const status = (over: Partial<KeeperStatus> = {}): KeeperStatus => ({
  pid: 1,
  startedAt: "2026-01-01T00:00:00.000Z",
  daemonRegistered: true,
  edgeUp: true,
  chromeOk: true,
  lastOkAt: null,
  lastError: null,
  drops: 0,
  autoAllow: "ok",
  ...over,
});

const HARNESS = [{ name: "browser-status", sourceInfo: { path: "/x/pi-browser-harness/src/index.ts" } }];

function fakePi(commands = HARNESS) {
  const handlers: Record<string, (e: { reason: string }, ctx: unknown) => Promise<void>> = {};
  const registered: string[] = [];
  const pi = {
    getCommands: () => commands,
    on: (name: string, h: (e: { reason: string }, ctx: unknown) => Promise<void>) => { handlers[name] = h; },
    registerCommand: (name: string) => { registered.push(name); },
  } as unknown as ExtensionAPI;
  return { pi, handlers, registered };
}

describe("browser-keeper extension", () => {
  it("detects the harness by its browser-status command", () => {
    expect(isHarnessEnabled(fakePi().pi)).toBe(true);
    expect(isHarnessEnabled(fakePi([]).pi)).toBe(false);
  });

  it("does not spawn when a keeper already answers", async () => {
    const spawnKeeper = vi.fn();
    const r = await ensureKeeper({ readStatus: async () => status(), spawnKeeper, sleep: async () => undefined });
    expect(r.started).toBe(false);
    expect(spawnKeeper).not.toHaveBeenCalled();
  });

  it("spawns a keeper and waits for its status", async () => {
    let calls = 0;
    const spawnKeeper = vi.fn();
    const r = await ensureKeeper({
      readStatus: async () => (++calls >= 3 ? status() : null),
      spawnKeeper,
      sleep: async () => undefined,
    });
    expect(spawnKeeper).toHaveBeenCalledOnce();
    expect(r).toMatchObject({ started: true, status: { pid: 1 } });
  });

  it("describes problems as warnings", () => {
    expect(describeStatus(status()).level).toBe("info");
    expect(describeStatus(null).level).toBe("warning");
    expect(describeStatus(status({ edgeUp: false })).text).toContain("edge://inspect");
    expect(describeStatus(status({ autoAllow: "not-trusted" })).text).toContain("Accessibility");
  });

  it("notifies once at interactive startup and ensures the keeper on every session start", async () => {
    const readStatus = vi.fn(async () => status());
    const { pi, handlers, registered } = fakePi();
    registerBrowserKeeper(pi, { readStatus, spawnKeeper: vi.fn(), sleep: async () => undefined });
    const notify = vi.fn();
    const ctx = { hasUI: true, ui: { notify } };
    await handlers["session_start"]!({ reason: "startup" }, ctx);
    await handlers["session_start"]!({ reason: "new" }, ctx);
    await handlers["session_start"]!({ reason: "startup" }, ctx);
    expect(readStatus).toHaveBeenCalledTimes(3);
    expect(notify).toHaveBeenCalledOnce();
    expect(registered).toContain("browser-keeper");
  });

  it("does nothing without the harness", async () => {
    const readStatus = vi.fn(async () => status());
    const { pi, handlers } = fakePi([]);
    registerBrowserKeeper(pi, { readStatus });
    await handlers["session_start"]!({ reason: "startup" }, { hasUI: true, ui: { notify: vi.fn() } });
    expect(readStatus).not.toHaveBeenCalled();
  });
});

// keeper.mjs against a fake daemon (unix socket) and a fake browser port (plain TCP listener).
describe("keeper.mjs", () => {
  let dir = "";
  let keeper: ChildProcess | undefined;
  const servers: Server[] = [];

  afterEach(() => {
    keeper?.kill("SIGKILL");
    keeper = undefined;
    for (const s of servers.splice(0)) s.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const listen = (server: Server, arg: string | number): Promise<void> =>
    new Promise((r) => { servers.push(server); server.listen(arg as never, () => r()); });

  const waitFor = async <T>(fn: () => Promise<T | null | undefined | false>, ms = 8_000): Promise<T> => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > end) throw new Error("timed out");
      await new Promise((r) => setTimeout(r, 100));
    }
  };

  it("registers, pings, and re-pings right after the daemon reports a drop", async () => {
    dir = mkdtempSync(join(tmpdir(), "keeper-"));
    const daemonSock = join(dir, "d.sock");
    const keeperSock = join(dir, "k.sock");

    const browser = createServer((c) => c.destroy());
    await listen(browser, 0);
    const port = (browser.address() as { port: number }).port;
    const portFile = join(dir, "DevToolsActivePort");
    writeFileSync(portFile, `${port}\n/devtools/browser/x\n`);

    const methods: string[] = [];
    let client: Socket | undefined;
    const daemon = createServer((c) => {
      client = c;
      let buf = "";
      c.on("data", (d) => {
        buf += d.toString();
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const msg = JSON.parse(buf.slice(0, i));
          buf = buf.slice(i + 1);
          if (msg.action === "register") c.write(JSON.stringify({ type: "control", action: "registered", clientId: msg.clientId }) + "\n");
          if (msg.type === "request") {
            methods.push(msg.method);
            c.write(JSON.stringify({ type: "response", id: msg.id, result: { product: "Fake/1" } }) + "\n");
          }
        }
      });
    });
    await listen(daemon, daemonSock);

    keeper = spawn(process.execPath, [keeperScriptPath()], {
      env: {
        ...process.env,
        HOME: dir,
        PI_BROWSER_DAEMON_SOCKET: daemonSock,
        PI_BROWSER_KEEPER_SOCKET: keeperSock,
        PI_KEEPER_PORT_FILES: portFile,
      },
      stdio: "ignore",
    });

    const s = await waitFor(async () => {
      const st = await readKeeperStatus(keeperSock);
      return st?.chromeOk ? st : null;
    });
    expect(s).toMatchObject({ daemonRegistered: true, edgeUp: true, chromeOk: true, autoAllow: "not-installed" });
    expect(methods).toEqual(["Browser.getVersion"]);

    client!.write(JSON.stringify({ type: "control", action: "shutdown", reason: "chrome_disconnected" }) + "\n");
    await waitFor(async () => methods.length >= 2);
    const after = await readKeeperStatus(keeperSock);
    expect(after?.drops).toBe(1);

    // A second keeper sees the lock and exits instead of competing.
    const second = spawn(process.execPath, [keeperScriptPath()], {
      env: { ...process.env, HOME: dir, PI_BROWSER_DAEMON_SOCKET: daemonSock, PI_BROWSER_KEEPER_SOCKET: keeperSock, PI_KEEPER_PORT_FILES: portFile },
      stdio: "ignore",
    });
    const code = await new Promise<number | null>((r) => second.on("exit", r));
    expect(code).toBe(0);

    expect(readFileSync(join(dir, "Library/Logs/pi-browser/keeper.log"), "utf8")).toContain("chrome_disconnected");
  }, 20_000);
});
