# browser-keeper

Keeps [`pi-browser-harness`](https://www.npmjs.com/package/pi-browser-harness)'s single DevTools connection
to your everyday Edge profile alive, so a long agent run is never stopped by **"Allow remote debugging?"**.

## Why the prompt kept coming back

- Edge/Chrome started with remote debugging from `edge://inspect/#remote-debugging` asks for approval for
  **every new DevTools WebSocket**; approval is never remembered. `--remote-debugging-port` is not an option for
  the personal profile: since Chromium 136 it is ignored for the default user-data dir.
- The harness keeps one WebSocket in a daemon, but the daemon **exits after 30 min without a connected pi
  client** (`DAEMON_IDLE_TIMEOUT_MS`). The next `browser_setup` spawns a new daemon, which needs a new Allow.
- The WebSocket can also drop around sleep/wake or an Edge restart; the next tool call re-dials, which needs a new Allow.

## What it does

- `index.ts` (pi extension): on every `session_start` with the harness loaded, makes sure `keeper.mjs` is
  running (detached, like the harness daemon), shows one status notice at startup, adds `/browser-keeper`.
  It never opens a DevTools connection itself.
- `keeper.mjs` (long-lived, one per machine, lock + status on `/tmp/pi-browser-keeper.sock`):
  - holds a permanent registered client on `/tmp/pi-browser-daemon.sock`, so the daemon never idles out;
  - respawns the daemon if it dies (output in `~/Library/Logs/pi-browser/daemon.log`);
  - pings the browser through the daemon every 20 s and re-dials at once after a drop, only while Edge's
    DevTools endpoint is up (a dial against a closed browser would put the daemon into cooldown);
  - kicks the `com.pi.edge-autoallow` launchd job while a dial is pending.
- `edge-autoallow.swift` (launchd job, on demand): finds Edge's "Allow remote debugging?" sheet through the
  Accessibility API and presses **Allow** only if every process connected to Edge's DevTools port is the harness
  daemon (`~/.pi/agent/npm/node_modules/pi-browser-harness/src/daemon/main.ts`). Any other client (another tool,
  a script, malware) is refused and logged, leaving the dialog to you.

Started from pi rather than launchd on purpose: a launchd job may not read
`~/Library/Application Support/Microsoft Edge/DevToolsActivePort`, which the daemon needs; a process spawned from
pi inherits the terminal's privacy grants. The auto-allow helper is a launchd job so that Accessibility is granted
to that one small binary, not to Node or the terminal.

## Install

```bash
./install-autoallow.sh   # builds ~/.pi/agent/browser-keeper/edge-autoallow, registers com.pi.edge-autoallow
```

Then, once: System Settings › Privacy & Security › Accessibility › enable `edge-autoallow`, and re-run the
script to verify. Enable the extension in `~/.pi/agent/settings.json` (`+extensions/browser-keeper/index.ts`).
Without the helper everything else still works; only an unavoidable re-dial (Edge restart, drop on sleep) needs a click.

## Operate

- `/browser-keeper` — status (connection, drops recovered, auto-allow state).
- Logs: `~/Library/Logs/pi-browser/keeper.log`, `daemon.log`, `autoallow.log`.
- Stop: `pkill -f browser-keeper/keeper.mjs` (the next pi session starts it again).
  Remove the helper: `./install-autoallow.sh --uninstall`.
