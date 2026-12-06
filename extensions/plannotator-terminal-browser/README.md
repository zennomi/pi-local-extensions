# plannotator-terminal-browser

Opens every [Plannotator](https://github.com/backnotprop/plannotator) web UI (plan review, code
review, annotate, archive) in [terminal-browser](https://terminal-browser.com/) inside
[Rex](https://www.superlogical.com/rex/docs/what-is-rex), instead of the system browser.

- Pi's pane (`REX_BLOCK`) is **≥ 160 columns** → a new pane splits to its **right**.
- Narrower (or its width can't be read) → a new pane splits **below** it.
- The review ends (approve, feedback, close) → that pane closes.
- Reopening the same review URL focuses its pane instead of opening another one.

It never opens a new Rex tab: `rex window new` makes the tab active on the server, but the Rex app
keeps showing its current tab, so the review would load where nobody sees it. A split in the Pi
pane's own window is always on screen.

Replaces the old `plannotator-herdr` bridge (Herdr + `plannotator-tui`).

## How it works

`index.ts` sets `PLANNOTATOR_BROWSER` to `launcher.mjs` in interactive Pi sessions running inside a
Rex pane with `terminal-browser` on `PATH`. Plannotator then runs `launcher.mjs <url>`, which:

1. reads the Pi pane width with `rex block call -b $REX_BLOCK size`;
2. runs `rex split -b $REX_BLOCK --split=right|below -- terminal-browser open <url>`;
3. records the new block in `$TMPDIR/pi-plannotator-tb-<uid>/<hash(url)>.json`.

On `plannotator:session-closed` the extension runs `rex block close` for the recorded block. Any
launcher failure falls back to the browser Plannotator would otherwise use (the previous
`PLANNOTATOR_BROWSER`, then `BROWSER`, then `open`/`xdg-open`) and is logged to `launcher.log` in the
same directory. The previous `PLANNOTATOR_BROWSER` is restored on shutdown/reload.

Outside Rex, in print/RPC mode, or without terminal-browser, nothing changes.

## Command

`/plannotator-tb [status|open|on|off]`

- `status` (default): whether routing is active, and the open review URL.
- `open`: reopen (or focus) the current review in terminal-browser.
- `on` / `off`: enable/disable for this session (resets on `/reload`).

## Environment

| Variable | Default | Purpose |
|---|---|---|
| `PI_PLANNOTATOR_TB_NARROW_COLS` | `160` | Pane width below which the pane splits below instead of right |
| `PI_PLANNOTATOR_TB_DIR` | `$TMPDIR/pi-plannotator-tb-<uid>` | Pane records and `launcher.log` |

## Manual test

```bash
node extensions/plannotator-terminal-browser/launcher.mjs https://example.com
PI_PLANNOTATOR_TB_NARROW_COLS=999 node extensions/plannotator-terminal-browser/launcher.mjs https://example.org
```
