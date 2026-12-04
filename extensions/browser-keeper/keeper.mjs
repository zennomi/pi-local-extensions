#!/usr/bin/env node
// pi-browser-keeper — keeps pi-browser-harness's daemon and its single Edge CDP WebSocket alive.
//
// Why: Edge/Chrome with remote debugging enabled from edge://inspect asks "Allow remote debugging?" for EVERY
// new DevTools WebSocket. The harness daemon exits after 30 min without clients, and its WebSocket can drop on
// sleep/wake or an Edge restart; each re-dial is a new prompt in the middle of an agent run.
//
// What it does (no patch to node_modules, survives `pi update`):
//   1. Holds a permanent registered client on the daemon socket, so the daemon's idle timer never fires.
//   2. Respawns the daemon (stdout/stderr -> ~/Library/Logs/pi-browser/daemon.log) if it dies.
//   3. Pings the browser through the daemon every PING_MS. On a drop it re-dials at once and kickstarts the
//      com.pi.edge-autoallow launchd job, which presses "Allow" only for the daemon's own connection.
//   4. Serves a one-line JSON status on /tmp/pi-browser-keeper.sock, which doubles as the singleton lock.
//
// Started detached by the browser-keeper pi extension, so it inherits the terminal's macOS privacy grants
// (a launchd job may not read ~/Library/Application Support/Microsoft Edge/DevToolsActivePort).
// Node >= 22, builtins only.

import { createConnection, createServer } from "node:net";
import { spawn, execFile } from "node:child_process";
import {
  appendFileSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";

const HOME = homedir();
const DAEMON_SOCKET = process.env.PI_BROWSER_DAEMON_SOCKET ?? "/tmp/pi-browser-daemon.sock";
const KEEPER_SOCKET = process.env.PI_BROWSER_KEEPER_SOCKET ?? "/tmp/pi-browser-keeper.sock";
const LOG_DIR = join(HOME, "Library/Logs/pi-browser");
const KEEPER_LOG = join(LOG_DIR, "keeper.log");
const DAEMON_LOG = join(LOG_DIR, "daemon.log");
const AUTOALLOW_LOG = join(LOG_DIR, "autoallow.log");
const HARNESS_DIR = process.env.PI_BROWSER_HARNESS_DIR ?? join(HOME, ".pi/agent/npm/node_modules/pi-browser-harness");
const PORT_FILES = (process.env.PI_KEEPER_PORT_FILES ?? join(HOME, "Library/Application Support/Microsoft Edge/DevToolsActivePort"))
  .split(":").filter(Boolean);
const FALLBACK_PORT = Number(process.env.PI_KEEPER_PORT ?? 9222);
const AUTOALLOW_LABEL = process.env.PI_KEEPER_AUTOALLOW_LABEL ?? "com.pi.edge-autoallow";
const AUTOALLOW_PLIST = join(HOME, "Library/LaunchAgents", `${AUTOALLOW_LABEL}.plist`);
const AUTOALLOW_TARGET = `gui/${userInfo().uid}/${AUTOALLOW_LABEL}`;
const CLIENT_ID = "pi-browser-keeper";

const PING_MS = 20_000;            // steady-state liveness ping
const RETRY_MS = 5_000;            // ping interval while not connected
const DAEMON_REQUEST_TIMEOUT_MS = 20_000; // sent with each request; the daemon answers within its own 10s connect wait
const PING_TIMEOUT_MS = 25_000;    // keeper-side cap, above DAEMON_REQUEST_TIMEOUT_MS
const AUTOALLOW_AFTER_MS = 2_500;  // a ping still pending this long means the daemon is dialing
const AUTOALLOW_KICK_GAP_MS = 5_000;
// The helper scans for at most 300 s (`--timeout 300` in install-autoallow.sh's plist); past that it has exited.
const AUTOALLOW_MAX_RUN_MS = 6 * 60_000;
const DAEMON_SPAWN_MIN_GAP_MS = 15_000;
const FORCED_DIAL_MIN_MS = 30_000;
const FORCED_DIAL_MAX_MS = 5 * 60_000;
const LOG_MAX_BYTES = 2 * 1024 * 1024;

mkdirSync(LOG_DIR, { recursive: true });

// ---------- logging ----------
const rotate = (path) => {
  try { if (statSync(path).size > LOG_MAX_BYTES) renameSync(path, `${path}.1`); } catch { /* missing */ }
};
const log = (msg) => {
  rotate(KEEPER_LOG);
  const line = `${new Date().toISOString()} [${process.pid}] ${msg}\n`;
  try { appendFileSync(KEEPER_LOG, line); } catch { process.stderr.write(line); }
};

// ---------- state (served on the status socket) ----------
const state = {
  pid: process.pid,
  startedAt: new Date().toISOString(),
  daemonRegistered: false,
  edgeUp: null,
  chromeOk: false,
  lastOkAt: null,
  lastError: null,
  drops: 0,
};

const autoAllowStatus = () => {
  if (!existsSync(AUTOALLOW_PLIST)) return "not-installed";
  try {
    // The most recent run decides: it either started scanning or reported the missing permission.
    const lines = readFileSync(AUTOALLOW_LOG, "utf8").trimEnd().split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].includes("NOT TRUSTED")) return "not-trusted";
      if (lines[i].includes("scan start")) return "ok";
    }
  } catch { /* no log yet */ }
  return "ok";
};

// ---------- singleton + status server ----------
/** True when something accepts a connection on `target` (a unix socket path or `{ host, port }`). */
const canConnect = (target) => new Promise((resolve) => {
  const s = createConnection(target);
  const done = (v) => { s.destroy(); resolve(v); };
  s.setTimeout(1000, () => done(false));
  s.once("connect", () => done(true));
  s.once("error", () => done(false));
});

const claimStatusSocket = async () => {
  const listen = () => new Promise((resolve) => {
    const server = createServer((c) => {
      c.on("error", () => undefined);
      c.end(JSON.stringify({ ...state, autoAllow: autoAllowStatus() }) + "\n");
    });
    server.once("error", (e) => resolve({ ok: false, code: e.code }));
    server.listen(KEEPER_SOCKET, () => resolve({ ok: true }));
  });
  let r = await listen();
  if (r.ok) return true;
  if (r.code !== "EADDRINUSE") { log(`cannot listen on ${KEEPER_SOCKET}: ${r.code}`); return false; }
  if (await canConnect(KEEPER_SOCKET)) return false; // another keeper is alive
  try { if (lstatSync(KEEPER_SOCKET).isSocket()) unlinkSync(KEEPER_SOCKET); } catch { /* raced */ }
  r = await listen();
  return r.ok;
};

// ---------- daemon spawn ----------
const findTsxCli = () => {
  for (let dir = HARNESS_DIR; ; dir = dirname(dir)) {
    const c = join(dir, "node_modules", "tsx", "dist", "cli.mjs");
    if (existsSync(c)) return c;
    if (dirname(dir) === dir) return null;
  }
};

let lastSpawnAt = 0;
const spawnDaemon = () => {
  if (Date.now() - lastSpawnAt < DAEMON_SPAWN_MIN_GAP_MS) return;
  lastSpawnAt = Date.now();
  const main = join(HARNESS_DIR, "src/daemon/main.ts");
  const tsx = findTsxCli();
  if (!existsSync(main) || !tsx) {
    log(`ERROR cannot spawn daemon: main=${existsSync(main)} tsx=${tsx}`);
    return;
  }
  rotate(DAEMON_LOG);
  appendFileSync(DAEMON_LOG, `${new Date().toISOString()} [keeper] spawning daemon\n`);
  const fd = openSync(DAEMON_LOG, "a");
  // Same command the harness uses (src/daemon/spawn.ts), but with output kept for diagnosis.
  const child = spawn(process.execPath, [tsx, main], { detached: true, stdio: ["ignore", fd, fd], env: { ...process.env } });
  child.on("error", (e) => log(`ERROR daemon spawn: ${e.message}`));
  child.unref();
  log(`daemon not running -> spawned pid=${child.pid}`);
};

// ---------- browser reachability (never dial a closed browser: a failed dial puts the daemon in cooldown) ----------
const readPort = () => {
  for (const f of PORT_FILES) {
    try {
      const port = Number(readFileSync(f, "utf8").split("\n")[0].trim());
      if (Number.isInteger(port) && port > 0) return port;
    } catch { /* next */ }
  }
  return null;
};

const tcpOpen = (port) => canConnect({ host: "127.0.0.1", port });

// The port file is the browser's own record; if it is gone the browser closed or debugging is off.
const browserReachable = async () => {
  const port = readPort();
  if (port === null) return PORT_FILES.every((f) => !existsSync(f)) ? false : tcpOpen(FALLBACK_PORT);
  return tcpOpen(port);
};

// ---------- auto-allow trigger ----------
let lastKick = 0;
const kickAutoAllow = (why) => {
  if (!existsSync(AUTOALLOW_PLIST)) return;
  if (Date.now() - lastKick < AUTOALLOW_KICK_GAP_MS) return;
  lastKick = Date.now();
  // Without -k: starts the job if idle, no-op while it is already scanning.
  execFile("/bin/launchctl", ["kickstart", AUTOALLOW_TARGET], (e) => {
    if (e) log(`WARN kickstart ${AUTOALLOW_TARGET} failed (${why}): ${e.message.trim()}`);
    else log(`auto-allow kicked (${why})`);
  });
};

// Once the connection is back, stop a helper still scanning (it only matters while a dial is pending).
const stopAutoAllow = () => {
  if (lastKick === 0 || Date.now() - lastKick > AUTOALLOW_MAX_RUN_MS) return;
  lastKick = 0;
  execFile("/bin/launchctl", ["kill", "SIGTERM", AUTOALLOW_TARGET], () => undefined);
};

// ---------- daemon IPC client ----------
let sock = null;
let buf = "";
let nextId = 1;
const pending = new Map();

const send = (obj) => { try { sock?.write(JSON.stringify(obj) + "\n"); } catch { /* close handler cleans up */ } };

const request = (method) => new Promise((resolve) => {
  if (!sock || !state.daemonRegistered) { resolve({ ok: false, error: "keeper not registered with daemon" }); return; }
  const id = nextId++;
  const timer = setTimeout(() => { pending.delete(id); resolve({ ok: false, error: `keeper timeout ${PING_TIMEOUT_MS}ms` }); }, PING_TIMEOUT_MS);
  pending.set(id, (msg) => {
    clearTimeout(timer);
    resolve(msg.error ? { ok: false, error: msg.error.message } : { ok: true, result: msg.result });
  });
  send({ type: "request", id, method, params: {}, timeoutMs: DAEMON_REQUEST_TIMEOUT_MS });
});

const onLine = (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === "control") {
    if (msg.action === "registered" && msg.clientId === CLIENT_ID) {
      state.daemonRegistered = true;
      log("registered with daemon");
      schedulePing(0);
    } else if (msg.action === "shutdown") {
      if (String(msg.reason).includes("already connected")) {
        log("daemon reports another keeper client; retrying later");
        sock?.destroy();
      } else {
        state.drops++;
        log(`daemon says: ${msg.reason} -> re-dialing now`);
        state.chromeOk = false;
        kickAutoAllow(String(msg.reason));
        schedulePing(500);
      }
    }
    return;
  }
  if (msg.type === "response") {
    const cb = pending.get(msg.id);
    if (cb) { pending.delete(msg.id); cb(msg); }
  }
};

let reconnectTimer = null;
const connectDaemon = () => {
  reconnectTimer = null;
  const s = createConnection(DAEMON_SOCKET);
  sock = s;
  s.on("connect", () => { buf = ""; send({ type: "control", action: "register", clientId: CLIENT_ID }); });
  s.on("data", (d) => {
    buf += d.toString("utf8");
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.trim()) onLine(line);
    }
  });
  s.on("error", (e) => {
    if (e.code === "ENOENT" || e.code === "ECONNREFUSED") spawnDaemon();
    else log(`daemon socket error: ${e.message}`);
  });
  s.on("close", () => {
    if (sock !== s) return;
    if (state.daemonRegistered) log("lost daemon socket");
    sock = null;
    state.daemonRegistered = false;
    state.chromeOk = false;
    for (const [, cb] of pending) cb({ error: { message: "daemon socket closed" } });
    pending.clear();
    if (!reconnectTimer) reconnectTimer = setTimeout(connectDaemon, 1_000);
  });
};

// ---------- liveness loop ----------
let pingTimer = null;
let pinging = false;
let failures = 0;
let lastForcedDial = 0;

const schedulePing = (ms) => {
  if (pingTimer) clearTimeout(pingTimer);
  pingTimer = setTimeout(ping, ms);
};

const ping = async () => {
  pingTimer = null;
  if (pinging) return;
  pinging = true;
  let next = PING_MS;
  try {
    if (!state.daemonRegistered) return;
    const up = await browserReachable();
    if (up !== state.edgeUp) {
      log(up ? "browser DevTools endpoint is up" : "browser DevTools endpoint is down (browser closed or remote debugging off)");
      state.edgeUp = up;
    }
    if (!up) { state.chromeOk = false; failures = 0; next = RETRY_MS; return; }

    const slow = setTimeout(() => kickAutoAllow("ping pending, daemon is dialing"), AUTOALLOW_AFTER_MS);
    let r = await request("Browser.getVersion");
    clearTimeout(slow);

    // After a failed dial the daemon waits out a cooldown; while the browser is up, force a dial (backed off).
    if (!r.ok && /next automatic attempt|cooldown/i.test(r.error)) {
      const backoff = Math.min(FORCED_DIAL_MIN_MS * 2 ** Math.max(0, failures - 1), FORCED_DIAL_MAX_MS);
      if (Date.now() - lastForcedDial >= backoff) {
        lastForcedDial = Date.now();
        log(`daemon cooling down (${r.error}); forcing a dial`);
        kickAutoAllow("forced dial");
        r = await request("Daemon.reconnect");
        if (r.ok) r = await request("Browser.getVersion");
      }
    }

    if (r.ok) {
      if (!state.chromeOk) log(`browser connection OK (${r.result?.product ?? "?"})`);
      state.chromeOk = true;
      state.lastOkAt = new Date().toISOString();
      state.lastError = null;
      failures = 0;
      stopAutoAllow();
    } else {
      if (state.chromeOk || failures === 0) log(`browser connection NOT ok: ${r.error}`);
      state.chromeOk = false;
      state.lastError = r.error;
      failures++;
      kickAutoAllow("ping failed");
      next = RETRY_MS;
    }
  } catch (e) {
    log(`ping error: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    pinging = false;
    schedulePing(next);
  }
};

process.on("SIGTERM", () => { log("SIGTERM, exiting (the daemon keeps running)"); process.exit(0); });
process.on("SIGINT", () => { log("SIGINT, exiting (the daemon keeps running)"); process.exit(0); });
process.on("SIGHUP", () => undefined);
process.on("uncaughtException", (e) => { log(`uncaughtException: ${e?.stack ?? e}`); });
process.on("unhandledRejection", (e) => { log(`unhandledRejection: ${e?.stack ?? e}`); });

if (!(await claimStatusSocket())) {
  process.exit(0); // another keeper owns the lock
}
log(`keeper start node=${process.version} harness=${HARNESS_DIR}`);
connectDaemon();
