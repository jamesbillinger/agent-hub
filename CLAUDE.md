# Agent Hub - Claude Instructions

## Releasing a New Version

The release workflow triggers on tag pushes matching `v*` (e.g., `v0.1.45`).

### Release Steps:
1. Bump version in `src-tauri/Cargo.toml`
2. Commit and push to main
3. Create and push a tag: `git tag v0.1.45 && git push origin v0.1.45`

That's it! The GitHub Actions workflow will build, sign, notarize, and create the release.

## Project Structure

- `src-tauri/` - Rust backend (Tauri app)
- `src/` - Frontend TypeScript/HTML (desktop UI)
- `mobile-web/` - React app for mobile web interface (Vite + TypeScript + Tailwind)
- `ios/` - Native iPhone app (SwiftUI), meant to replace the two below
- `mobile/` - Old Expo React Native app, unused
- `.github/workflows/release.yml` - Release workflow (triggers on `v*` tags)

## Web Server Ports

The Rust backend runs a web server for mobile web access:

- **Dev** (`cargo tauri dev`): Port **3857** (with fallback to 3858-3866 if busy)
- **Prod** (release build): Port **3847** (fixed, no fallback)

This allows running both dev and prod apps simultaneously without port conflicts.

## Mobile Web

The mobile web interface is a separate React app in `mobile-web/`. It connects to the desktop app's web server.

### Testing Mobile Web (Dev)

1. Start the dev app: `cargo tauri dev` (runs on port 3857)
2. The mobile-web dev server runs on port 5173 but isn't needed for testing
3. Open `http://localhost:3857` in a browser (or use the `agent-browser` skill)
4. You'll see a pairing screen - get the pairing code from the desktop app's console output
5. Enter the pairing code to authenticate

### Testing with agent-browser skill

Use the `agent-browser` skill to automate mobile web testing:
```
/agent-browser
Navigate to http://localhost:3857
```

The pairing code appears in the desktop app's terminal output when requested.

### Mobile Web Architecture

- `mobile-web/src/App.tsx` - Main app component, handles routing between session list and chat
- `mobile-web/src/stores/` - Zustand stores for state management
  - `authStore.ts` - Authentication state (persisted to localStorage as `agent-hub-auth`)
  - `sessionsStore.ts` - Session list and active session
- `mobile-web/src/components/` - React components

### Authentication Flow

1. Mobile web requests a pairing code via `/api/auth/request-pairing`
2. Desktop app shows the 6-digit code in its UI/logs
3. User enters code on mobile, which calls `/api/auth/pair`
4. On success, mobile receives an auth token stored in localStorage
5. Subsequent requests include the token in the Authorization header

The server is reachable from the internet, so:

- `/api/ws/mobile` signs in with its first message. A socket joins
  `MOBILE_CLIENTS` (and so receives broadcasts) only after that; one that fails
  or stays silent for 5s is closed. There is no "no devices paired" exception.
- Phones get `phone_session()`, never `SessionData`, which holds the launch
  command, env vars and Claude session id.
- Removing a device (Settings → Paired Devices) closes its open sockets via
  `token_removed`; a new socket route has to select on it too.
- PIN and pairing guesses go through `GuessLimiter`. All outside visitors share
  one address there, see REMOTE_ACCESS.md.

## MCP Integration

The `agent-hub` MCP server allows Claude Code to interact with the Agent Hub app.

### Which App is MCP Connected To?

**The MCP always connects to the DEV app (port 3857)**, not prod.

This is configured in `.mcp.json` which runs `mcp-bridge.cjs`. The bridge connects to `AGENT_HUB_PORT` which defaults to 3857.

To verify which app you're connected to:
```bash
# Check what's on port 3857 (dev)
curl -s http://localhost:3857/api/auth/check

# Check what's on port 3847 (prod)
curl -s http://localhost:3847/api/auth/check
```

**IMPORTANT:** Don't rely on the window title to determine which app you're connected to. In single-session view it is "<session name> · <subtitle> — Agent Hub" (or "… — Agent Hub (Dev)"), and in grid view or with no session just the app name. Use the port check above instead.

### MCP Tools

- `take_screenshot` - Capture the current app state (title, URL, body text)
- `execute_js` - Run JavaScript in the webview. The code is evaluated as an
  expression, so wrap multi-statement code in an IIFE: `(() => { ...; return x; })()`
- `click_element`, `type_text` - Interact with UI elements
- `list_elements` - List all interactive elements with selectors
- `get_ui_state` - Get detailed UI state including buttons, inputs, links
- `select_window` - Point the tools above at a window: `main` (default) or a
  pop-out session window's `session-<session id>`

Without the bridge, the same thing over HTTP (the local token lives in
`~/Library/Application Support/agent-hub-dev/local-token`):
```bash
curl -s http://localhost:3857/api/mcp/execute -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"window":"session-<id>","code":"document.title"}'
```
A request naming a window that isn't open gets a 404 listing the open labels.

### Testing Dev App via MCP

1. Make sure dev app is running: `npm run tauri dev`
2. Verify it's on port 3857: `lsof -i :3857`
3. Use MCP tools - they will interact with the dev app

## Pop-out Session Windows

A chat session can be opened in its own window (footer `⧉` button, or
"Open in New Window" in the session's context menu) so it can sit on another
monitor. Pop-outs are Tauri windows labelled `session-<session id>` that load
the same frontend; `src/main.ts` reads the window label at startup and, in a
pop-out, hides the sidebar and shows just that session.

- The Rust side is shared, and process events are broadcast to every window,
  so a pop-out only renders. The main window stays the owner of one-time side
  effects: notifications, persisting lifecycle notices, MCP and pairing.
- A pop-out never leaves its session: `switchToSession` ignores any other id
  there. Listeners run in every window, so one that switches sessions must
  return early when `isPopout`, or a scheduled job takes over every window.
- A message typed in one window is echoed to the others via the
  `hub-local-message` event and persisted where it was typed.
- Tauri JS listeners receive *targeted* emits too, so events meant for one
  window (`menu-event`, `mcp-execute`) carry a `window` label in the payload
  and the frontend filters on it.
- One process per session: `spawn_json_process` does nothing when the session
  already has a live one, and each window asks `list_running_sessions` at load.
  Without both, a window opened mid-run starts a second Claude on the same
  conversation and the first runs on, unreachable.
- Window geometry is saved in logical pixels (`logical: true` in
  `window_state.json`); displays can have different scales.
- Pop-out geometry is stored under `popouts` in `window_state.json` (owned by
  Rust; the main window's save never overwrites it) and reopened on launch.
  Closing a pop-out forgets it; quitting keeps it.

## The Keeper (sessions outlive the app)

Chat sessions are started by a small background process, the keeper: this same
binary run as `agent-hub --keeper <data dir>` (`src-tauri/src/keeper.rs`; the
app's side is `kept.rs`). It holds their pipes, so an update, a restart or a
crash of the app doesn't stop them. On launch `kept::adopt` picks them up,
before the web server or the window can start anything.

- Quit stops the sessions; Restart (app menu, or after an update) leaves them.
  Restart only through `restart_app`: the process plugin's `relaunch()` skips it.
- A running keeper is not replaced by an update, so a new app may talk to an
  older keeper. Only add to the protocol, and keep session logic out of it.
- Every output line is numbered and held until acknowledged. The last line
  handled is saved in `kept_runs` in the same transaction as the messages it
  produced; that is what keeps a restart from losing or repeating any. A
  message made from output must go through `append_session_message_from`.
- The newest copy of the app wins. The one it replaced lets its sessions go
  without saving (the rest is replayed to the new copy) and won't start any.
- What isn't in the output (turn in progress, queued messages) is kept in the
  run's note. The window gets it back through `json_session_state`.
- Off via "Keep sessions running while the app restarts" in Settings; sessions
  then run directly under the app, as they also do if no keeper can be started.
  Terminal (PTY) sessions always run under the app.
- In dev, Ctrl-C or a rebuild leaves the keeper and its sessions running, on the
  old code. To test a change to `keeper.rs`, quit the dev app from its menu first.

## Backend and Windows

The backend owns sessions; windows show them. With no window open everything
still works.

- `events.rs`: all backend events go through `publish(name, payload)`. It
  reaches every window and `client_api::on_event`, in the caller's thread: don't
  call it holding a lock that `on_event` takes.
- `lifecycle.rs`: `update_session` changes only the fields given and publishes
  `session-updated`; `close_session` publishes `session-closed`. It also records
  the conversation id and recovers from a failed start (retry, or start fresh
  when the conversation is gone). Don't put that logic back in the window.
- In `src/main.ts`, `saveSessionToDb` sends the difference from `storedSessions`,
  so a window with old values can't overwrite another's change.

## iPhone App

`ios/`, SwiftUI, no dependencies. `cd ios && xcodegen` makes the project (not
kept in git); the signing team goes in `ios/local.xcconfig`, also not in git
(`DEVELOPMENT_TEAM = ...`). Tests: `xcodebuild ... test` with a simulator.

- It talks to `/api/ws/client` (`src-tauri/src/client_api.rs`, messages listed at
  the top). Paired devices sign in as for the phone web. `session_card` lists
  what a device may know about a session; keep commands, env vars and the Claude
  session id out of it.
- `transcript.rs` decides what a conversation shows and folds steps together.
  Entry ids come from positions in the history. The desktop has its own copy of
  the rules (`messageAltitude`); change both.
- Messages wait in an outbox until the Mac confirms them. Their uuid keeps a
  repeated send from arriving twice.
- `ChatScroll.swift` is UIKit on purpose: SwiftUI's scroll view loses its place
  when a page arrives above while it is still moving.
- `Macs` holds one `Hub` (connection, sessions, outbox) per paired Mac; all stay
  connected while the app is open. A notification names only a session, so
  `Macs.find` looks for the Mac that has it.
- Notifications (`push.rs`) go from the Mac straight to Apple and need
  `AuthKey_<key id>.p8` in the app data folder. "Away" means nobody has touched
  the Mac for two minutes.

## Later Bar (minimized sessions)

A session can be set aside with the card or footer `–` button, ⌘⇧M, or its
context menu, with an optional day and note. It leaves the grid and the Active
group and sits in `#later-bar` along the bottom of the main window. Popup and
date logic are in `src/later.ts`; the bar and state changes are in `src/main.ts`.

- State is `sessions.later` (JSON `{at, due?, note?}`), written only by
  `set_session_later`; `save_session` leaves it alone.
- Minimizing never stops the process. Reaching the day only highlights the item.
- `switchToSession` in the main window takes a session off the bar, so code that
  switches without the user picking that session must skip ones with `later` set.
- Changes reach other windows through the `hub-session-later` event; a pop-out
  showing the session closes.

## PR Reviews

GitHub PRs in owned repos each get their own chat session; design and status in
`docs/pr-review-plan.md` (local only, git-ignored). Backend `src-tauri/src/pr_review.rs`,
window `src/pr-window.ts`, skill `~/.claude-work/skills/pr-review/SKILL.md`.

- The skill must be in the config dir the app launches Claude with: prod
  sets `claude_config_dir` to `~/.claude-work`, so a skill only in
  `~/.claude/skills` is invisible there and the session improvises without
  its rules. `~/.claude/skills/pr-review` is a symlink to the work copy.
- PR sessions (working dir under `/.pr-reviews/`) stay out of the main
  window's grid and Active group (`isPrReviewSession` in `src/main.ts`).
- Config is `pr-reviews.json` in the app data dir (owned repos, gh account per
  owner, clone roots), **not** AppSettings: the settings screen rebuilds
  AppSettings from its form on save and would wipe unknown fields.
- A PR session works in a detached worktree at `<clone root>/.pr-reviews/<repo>-<n>`
  and gets `GH_TOKEN` for the owner's account at spawn time only.
- The PR Reviews window (label `pr-reviews`, ⌘⇧P or the sidebar "PRs" button)
  runs this frontend as a pop-out (`isPopout` is true there) and moves `#main`
  into its layout to show the active tab's session.
- Every new window label must be listed in `src-tauri/capabilities/default.json`,
  or the window gets no IPC: `invoke`/`listen` hang and HTTP execute times out.
- James's own PRs in non-owned repos are *watched* by polling (search +
  notifications, `start_watcher` in `pr_review.rs`): a tab at once, a session
  only on activity. Intervals are in Settings → PR Reviews (`watch` in
  `pr-reviews.json`); off by default, turned on per machine (James runs the
  app on several Macs; only one should watch).
- The same notifications admit PRs outside the owned repos that request
  James's review by name (`admit_review_request`): the review starts at once,
  like an owned repo's PR (drafts too: a request by name means review it
  now, in owned repos as well), and later activity arrives by notification.
- Local API (local token): `GET /api/prs`, `POST /api/prs/sync|add|start|ignore|watch-check`.

## Chat History Storage

A session's history is its `terminal_buffers` row (complete, gzip + base64) plus
the `history_chunks` rows saved after it, in id order; `load_terminal_buffer`
joins them. `persist_session_messages` only ever appends a chunk with the new
messages. Don't go back to rewriting the whole history on save: histories reach
270 MB+, every window flushes every 30s, and macOS doesn't hand freed blocks
that size back, so memory climbs until the machine runs out.

## Session Subtitles (Haiku)

After each completed turn of a chat session the backend may write a one-line
subtitle ("Auctria Stripe setup") into `sessions.ai_title`, shown under the
name in the desktop sidebar, in a pop-out's window title, and on the mobile
session card. See `maybe_generate_session_title` in `src-tauri/src/lib.rs`.

- It runs `claude -p --model claude-haiku-4-5 --no-session-persistence
  --tools ""` with the last few readable exchanges on stdin, so it uses the
  same login as every other session and leaves no transcript file. Do not add
  `--bare`: that mode ignores keychain/OAuth auth and fails with "Not logged in".
- Throttled per session: first title after the first turn, then only after 3
  more user turns and at least 3 minutes. Off via the "Summarize sessions with
  Haiku" checkbox in Settings (`ai_titles_enabled`).
- Claude Code writes its own `ai-title` records only for interactive
  sessions; a session started with `-n <name>` gets a `custom-title` record
  instead, which is why the app generates its own.

## Remote Access & Teams Webhook

Details of this network are in `CLAUDE.local.md` and `REMOTE_ACCESS.md`. This
repo is public: keep hostnames, addresses and work details in those files, which
git ignores.

## Debugging

### Performance Debugging

Set these in the browser console:
- `window.PERF_DEBUG = true` - Log render performance metrics
- `window.INPUT_DEBUG = true` - Log input event timing
- `window.KEY_DEBUG = true` - Log keyboard event timing

### Common Issues

- **Settings shows "Loading..." for Web Interface URL**: The web server starts asynchronously. The frontend retries a few times to handle the race condition.
- **Mobile web back button doesn't work**: Check that the URL hash is being cleared when navigating back. The session restore effect should only run on mount, not on every activeSessionId change.
