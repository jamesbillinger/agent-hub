# Backend split: plan for step 1

Status (2026-12-30): phase 1 released in v0.1.164. Phase 2 done apart from
running the backend as its own program. Phase 3 done for the iPhone app, which
runs in the simulator (`ios/`).

Goal: Agent Hub's backend runs on its own, and any UI (today's Mac app, a Swift
iPhone app, another Mac) is a client of one API. Step 2 (Swift iPhone app) and
step 3 (whether the Mac UI moves to Swift) are separate decisions.

## What the code says

| Finding | Consequence |
|---|---|
| 24 of the last 30 releases changed the Rust side; only 6 were UI-only | A plain UI/backend split would still stop every session on most updates. Something smaller has to hold the Claude processes |
| The app holds each process's stdin/stdout pipes itself, stops them all on quit, and at startup kills any left over | This is why updating means stopping about 30 sessions |
| The desktop UI uses 69 Tauri commands and about 30 events; the phone uses a separate, smaller API | The two can only be merged if the desktop moves onto the network API |
| The main window owns real logic: retrying a failed resume, falling back to a fresh session, closing a session when its PR closes, notices in the transcript | With no window open, none of that happens. It has to move to the backend |
| `save_session` writes a session's name, folder, order and command from the UI's copy | Two UIs would overwrite each other with stale values |
| What is shown, hidden or collapsed is worked out separately in the desktop and phone code | It belongs in the backend, once |
| Rust already runs scheduling, webhooks, PR reviews, search, cache sweeps and history | These move as they are |

## Target

```
UI (Tauri now, Swift later) ──one API──▶ backend ──local socket──▶ keeper ──▶ claude processes
        any number, local or remote      restarts on update         rarely changes
```

- **Keeper:** a very small program that starts Claude processes and holds their
  pipes. It numbers each output line and keeps it until the backend confirms it
  is saved. It knows nothing about sessions, the database or the network, so it
  should almost never need an update.
- **Backend:** everything in Rust today except windows and menus.
- **UI:** windows, menus, notifications, opening files, the updater.

## Phases

Each phase ships by itself and leaves a working app.

### 0. Prove the risky parts (throwaway code)

macOS decides folder and keychain access by which app started a process. A
background program may be treated differently, and these repos live on an
external drive. With a signed build, check that a keeper started by the app:

1. can run `claude` signed in as usual, in a repo on the external drive and in
   one under the home folder, with no repeated permission prompts;
2. keeps running, with its permissions, after the updater replaces the app;
3. finds the same tools on PATH as sessions do now.

If 1 or 2 fails, stop and rethink before building anything else.

**Result (2026-12-30, macOS 27.2.1): passed**, with a signed test app and
throwaway keepers. The app started the keeper directly; no login item was used.

- After the app exited, macOS still treated the keeper and everything it started
  as part of the app, so the app's own permissions apply. A new app is asked once
  about the external drive.
- Claude was signed in with the normal shell setup and the work config folder,
  and could run commands in a repo on the external drive.
- One Claude session stayed up while the app bundle was replaced the way the
  updater does it, and still remembered the conversation. Commands started by the
  old keeper after the swap could read the drive without being asked again.
- Stopping the keeper stopped its Claude sessions.
- The keeper gets its environment from the app that starts it, as sessions do now.

Consequence: the app can start the keeper itself. Since Quit stops sessions,
nothing needs to start at login, and no background item is added.

Not covered: a notarized build delivered by the real updater, and a Mac with
company management software. Check both on the first phase 1 build.

### 1. Keeper: sessions survive updates

- Today's app starts chat sessions through the keeper instead of directly.
- On launch the app asks the keeper what is running and reconnects, replaying
  any output it missed. This replaces the "kill leftovers" step.
- Whether a turn is in progress, and which messages are still queued, is
  restored on reconnect.
- Secrets such as `GH_TOKEN` cross the local socket only. They are never written
  to disk or logged. The socket is readable by this user only.
- Quit stops all sessions, as now. Updating, or a new "Restart Agent Hub" menu
  item, leaves them running, and so does a crash.
- If the keeper itself needs an update, it waits until the user agrees, because
  that does stop sessions.
- Plain terminal sessions are left out and still stop with the app.

**Built on branch `keeper` 2026-12-30, released in v0.1.164.**
Passed: app killed 5 times mid-stream (no line lost, repeated or reordered),
a Claude tool call running across a kill, messages queued across a kill, a
process ending while the app was down, Restart, Quit, Quit and reopen at once,
keeper killed, setting off. Also a Developer ID signed build updated through the
real updater mid-command, and a second copy of the app taking the sessions over.
Still to check: the notarized release itself.

### 2. Backend out of the UI

- Move the Rust code into a library with no Tauri dependency. The roughly 45
  places that send events to the window go through one `publish` function.
  Done on branch `backend-split`: `events.rs`. What still uses the app handle is
  windows, menus and opening files.
- Move the logic the main window owns into the backend.
- Replace whole-record session saves with specific changes (rename, move,
  reorder).
- Done: sessions are changed, closed and recovered in the backend
  (`lifecycle.rs`); windows save only what they changed.
- **Put off:** run it as its own background program. With the keeper, sessions
  already outlive the app, so this gains nothing until there is another Mac UI
  (step 3) or phase 4. Until then it is only risk. If the UI and backend versions differ,
  the UI says so and offers to restart the backend.

### 3. One API

**Done differently for the iPhone app.** It got its own small API
(`client_api.rs`, `/api/ws/client`), which sends what to show rather than the
desktop's raw commands and events. The desktop keeps Tauri's `invoke` and
`listen`. The rest of this section applies if the Mac UI ever leaves Tauri.

- One authenticated WebSocket carries the existing command and event names. In
  the frontend, one small module replaces Tauri's `invoke` and `listen`, so most
  of `main.ts` does not change.
- About 15 commands stay local: windows, menus, opening and revealing files.
- Access levels: this Mac's own UI gets everything; a paired Mac gets full
  session control; a paired phone gets what it gets now. The "run JavaScript in
  the window" route stays local only.
- The backend sends each message with its show/collapse decision and sends
  history in pages, so a client never loads a whole long session.
- The existing phone API stays until the iPhone app replaces the web version.

### 4. A UI connected to another Mac

Choose which Mac a window shows. Files and images are fetched through the
backend, since the paths belong to the other machine.

## Testing

- Keeper: kill the app mid-reply, restart it, and confirm no line is lost or
  repeated. Repeat with a queued message, a running tool, and a process that
  exits while the app is down.
- Update for real from the previous release with sessions mid-turn.
- Two UIs on one session: messages, renames, reordering and closing agree.
- No UI open: scheduled jobs, PR reviews and webhooks still run and finish.
- Run each phase in the dev app first; it has separate data and its own port.
  The keeper needs its own dev instance too.

## Going back

Phases 1 and 2 keep the current way of starting processes behind a setting for
one release. Database changes only add, so the previous version can still open it.

## Left to do for the iPhone app

- An APNs key in the data folder, for notifications (`push.rs`).
- Signing and installing on a real phone; then a while of real use.
- Then remove `mobile-web/`, `mobile/`, `/api/ws/mobile` and the routes only
  they use.
