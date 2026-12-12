# PR Reviews in Agent Hub — Plan

Status: 2026-12-10. Released in 0.1.141. Webhook registered on `solutions-associatesupport-web` only (hook 723249152; GitHub's ping returned 200 through agent.billinger.me). The other 34 owned repos are next, once a real PR has come through. Prod synced: 31 open PRs added as not started.

## What it does

Pull requests in our owned repos show up in Agent Hub on their own. Each PR gets
its own Claude session, which reviews it in a local checkout and keeps working on
it as the PR changes. A dedicated **PR Reviews** window, which can sit on a second
monitor, has one tab per open PR. A tab shows the PR (description, conversation,
diff) next to its chat. James talks to the session like any other; it posts,
approves and replies on GitHub as its skill allows. The PR's tab closes when the
PR is merged or closed.

## Decisions so far

| Topic | Decision |
|---|---|
| Trigger | GitHub repo **webhook** → `https://agent.billinger.me/api/webhook/github`. No startup catch-up (the app is never restarted). A **Sync** button pulls in currently open PRs, for testing and for anything missed. |
| Which PRs | Every PR in an owned repo. Other people's: once **ready for review**. James's own: from **draft** on (he always asks for a self-review). PRs from other repos can be added by hand. |
| Sessions | **One session per PR**, on the **default model**. Every later event (push, comment, review, close) becomes a message in that same session. |
| Posting | No Post button and no gate. The session posts, approves and replies through `gh` itself, as the skill and James's existing review guidelines say. |
| Noise | A tab can be **Ignored**: the PR is hidden and its events are dropped. An author ignore list covers `dependabot[bot]` and `renovate[bot]`. |
| Diff/PR view | Use a library, don't build one (see Diff view). |
| Layout | Claude's call (below). |

## Architecture

```
GitHub ──webhook──▶ haproxy ──▶ :3847 /api/webhook/github
                                   │ verify HMAC, dedupe delivery id
                                   ▼
                           pr_reviews table ──▶ worktree (git) + claude-json session
                                   │                       ▲
                                   │ emit pr-updated       │ event text written as a user message
                                   ▼                       │
                         PR Reviews window (tabs) ─────────┘
```

### 1. Webhook endpoint — `POST /api/webhook/github`

- Auth: `X-Hub-Signature-256` HMAC-SHA256 over the raw body, compared in
  constant time against the `github_webhook_secret` app setting. **Fail closed**
  when the secret is unset; the Teams handler had to be fixed for the same gap.
- Dedupe on `X-GitHub-Delivery`. Keep the last ~1000 ids in a table.
- Answer 200 straight away and do the work on a spawned task (GitHub's timeout is 10s).
- Events handled:

| Event | Actions | What happens |
|---|---|---|
| `pull_request` | `opened`, `reopened` | Admit if eligible (below) → create the PR record, worktree and session; first message `/pr-review` |
| | `ready_for_review` | Admit other people's PRs here |
| | `synchronize` | Update the worktree to the new head → message "New push: N commits, `old..new`" |
| | `edited`, `review_requested`, `converted_to_draft` | Refresh the PR data; a short message only if relevant |
| | `closed` | Final message, stop the session, remove the worktree, close the tab |
| `pull_request_review` | `submitted` | Message: reviewer, state, body |
| `pull_request_review_comment` | `created` | Message: author, `file:line`, body, thread id |
| `issue_comment` | `created` (on PRs only) | Message: author, body |

- Ignore events written by our own account when the session caused them
  (comments and reviews it just posted), so it doesn't respond to itself. Match on
  author + `performed_via_github_app`, or on a body marker the skill adds.
- **Debounce:** events for the same PR within ~20s go into one message. When the
  session is mid-turn, use the existing message queue (da579c1) instead of
  interrupting it.

### 2. Eligibility

```
repo in owned_repos OR PR was added by hand
AND author not in ignored_authors
AND PR not ignored
AND (author == work account  → any state, including draft
     else                    → not a draft)
```

`owned_repos` is a list in Settings. It is seeded from
`solutions-data-creator/projects/newrelic-monitoring/owned-services.md`. That file
lists NewRelic app names, not repos, so the seed is a one-off hand-mapped list
(e.g. `legalshield/solutions-associatesupport-web`), not live parsing.

### 3. Data — `pr_reviews` table

`repo, number, session_id, worktree_path, head_sha, last_reviewed_sha, author,
is_own, is_draft, title, state (active | ignored | closed), added_manually,
created_at, updated_at`. Primary key `(repo, number)`.

PR details (description, timeline, files, diff) are **not** stored. A backend
command fetches them through `gh api graphql` / `gh pr diff` and caches them in
memory. Each event clears the cache and emits `pr-updated {repo, number}`.

### 4. Worktree and session

- **Clone:** `~/dev/pplsi/<repo>`. If it doesn't exist yet: `gh repo clone`.
- **Worktree:** `git fetch origin pull/<n>/head` →
  `git worktree add --detach ~/dev/pplsi/.pr-reviews/<repo>-<n> <sha>`.
  - It is detached and only read, so it can never push to the PR branch by accident.
  - Exception: if the skill later lets self-review sessions apply fixes to James's
    own PRs, those use a real branch worktree.
- **On push:** `fetch` + `checkout --detach <new sha>`, done between turns.
- **Session:**
  - Type: `claude-json`.
  - Working dir: the worktree.
  - Name: `<repo-short>#<n> <title>`.
  - Folder: "PR Reviews".
  - Command: the **default model**, i.e. `default_model`, not `webhook_model`.
- **Account:** `GH_TOKEN` is set **at spawn time** from
  `gh auth token --user <account>`, using an owner → account map
  (`legalshield` → `jamesbillinger-pplsi`, else the personal account). It is never
  saved in `sessions.env_vars`.
- **On close or merge:**
  - Stop the session and move it to recently closed.
  - Remove the worktree.
  - The `pr_reviews` row stays with `state = closed`, so a reopen can find the same
    session.

### 5. Manual paths

- **Sync** (button in the window header): `gh pr list --state open` on each owned
  repo → admit whatever is eligible and not already tracked. This is the test path
  before the webhook exists.
- **Add PR** (URL box in the header): admits any PR, from any repo, as
  `added_manually`.
- **Ignore / Close tab:** sets `state = ignored`, stops the session, removes the
  worktree. A "Show ignored" toggle can bring a PR back.
- **Re-review:** sends "Review the current head again in full" to the session.

## The PR Reviews window

- **Window:** label `pr-reviews`, built like the session pop-outs. It loads the
  same `index.html`, and `main.ts` picks the view from the label. Its geometry is
  saved in `window_state.json`. Opened from a sidebar button, a menu item and a
  shortcut. It also opens itself when a PR is admitted, if it isn't open already.
- **Header:**
  - Sync button.
  - Add-PR input.
  - Show-ignored toggle.
  - A count of PRs that need James.
- **Tab strip:**
  - One tab per active PR, labelled `support-web #2193` with the title as tooltip.
  - Status dot: working (Claude mid-turn) / **needs you** (Claude's turn ended
    with a question) / idle / CI failing.
  - Tabs are sorted with *needs you* first.
  - Right-click: Ignore, Re-review, Open on GitHub, Open session in main window.
- **Tab body**, a split with a draggable divider whose position is remembered:
  - **Left: the PR.** A header with title, author, `base ← head`, draft/ready, CI
    checks and labels. Then sub-tabs:
    - **Overview:** the description as markdown (with `marked`, already a dependency).
    - **Conversation:** the timeline of comments, reviews and review threads, with
      resolved state.
    - **Files:** a file tree and the diff, with existing review comments shown
      inline on their lines.
  - **Right: the chat** for this PR's session, the same chat component used
    elsewhere. It can be collapsed to give the diff full width.
- **Data refresh:** on `pr-updated`, and every 60s while a tab is visible, for CI
  status.

Mobile: the sessions already show up on mobile as normal sessions. A mobile PR
view is out of scope for v1.

## Diff view

The desktop frontend is vanilla TypeScript, not React, which rules out
react-diff-view and react-diff-viewer.

1. **`@pierre/diffs`** (diffs.com) is the first choice. It renders diffs with
   Shiki highlighting, split or unified, and appears to have a non-React API and
   line annotations, which we'd use for inline comments. **Spike first**: check
   that the vanilla API, line annotations and bundle size hold up.
2. **`diff2html`** is the fallback. It is mature, renders GitHub-style diffs, and
   handles split/unified and a file list. It has no comment widgets, so inline
   comments would be rows we insert after render.

Either way, the input is `gh pr diff <n>` (a unified diff) plus review threads
from GraphQL, anchored by `path` and `line`.

## The skill — `pr-review`

It lives in `~/.claude-work/skills/pr-review/`, the config dir prod launches
Claude with, and is symlinked from `~/.claude/skills/` for dev. The first message of each session is `/pr-review` plus a context block:
repo, number, URL, author, own or other, draft, base/head SHAs, worktree path.
Event messages have a fixed format the skill knows how to read.

Rules (to be filled in from James's existing review guidelines; see open questions):

- **Mode is set by author:**
  - **Self-review** (James's PR): review, and give the findings to James in the
    chat. When reviewers leave **feedback, do not post replies** on GitHub:
    summarize it, say what you'd change, and wait for James.
  - **Others' PR:** review and post per the guidelines, including self-approving
    where they allow it.
- **Does without asking:**
  - Reviews when a PR opens or gets a new push, reviewing only `last_reviewed_sha..head`.
  - Runs cheap checks in the worktree (build, lint, tests in scope).
  - Re-checks a thread when the author says it's fixed.
  - Keeps `last_reviewed_sha` up to date through the local API.
- **Asks James first:**
  - Anything outside the guidelines.
  - Request-changes on a PR from someone senior or outside the team, if we want that rule.
  - Replying to a human's argument rather than a factual question.
  - Anything it isn't sure is a real problem.
- **Waits:** after asking, or when there's nothing new. It never polls.
- **Ending a turn:** one line of status, then anything that needs James, numbered,
  following the global CLAUDE.md rule. When a turn ends on a question, the tab
  shows *needs you*.

## Watching James's PRs in other repos (2026-12-10)

James babysits his own PRs in repos other teams own. Those repos have no
webhook (that needs admin on each), so the app polls:

- **Search** (GraphQL `is:pr is:open author:@me archived:false`, one query
  per configured gh account): adds his PRs outside the owned repos, drafts
  included (since 2026-12-12, matching owned repos), as `watched` rows,
  refreshes their review decision and checks, and closes the ones merged or
  closed (confirmed with `gh pr view` first). Checks turning red queue an event. Runs every
  `search_minutes`, on Sync, and when the PR window gains focus.
- **Notifications** (`GET /notifications?all=true&participating=true&since=`):
  one call covers every repo. A notification on a watched PR queues a
  `[PR event]` (the latest comment's text when GitHub names one, else a
  pointer to go look). `all=true` matters: without it, anything James already
  read on GitHub would be skipped. Runs every `active_minutes` in working
  hours, `idle_minutes` otherwise, and on focus or wake (wall-clock jump).
- A watched PR has a tab from the start. The PR list has two collapsible
  groups, My PRs (own and watched) and Others' PRs, each sorted by last
  update on GitHub; opening a PR never moves it.
- Row status: the skill ends every turn with `PR status: <token>`
  (needs-you, approved, changes-requested, commented, findings, clean,
  waiting, ready); `on_turn_result` stores it in `session_status` with its
  own UPDATE (never via `db_save`, so a stale copy can't clobber it). For
  James's PRs, GitHub's state follows, worded as the reviewers' doing
  ("reviewer approved") so a bare "approved" always means Claude approved.
  The blue dot only means a finished turn he hasn't opened; "needs your
  answer" means a question is waiting, and the group header counts those. but **no session until something
  happens**. The first event starts the session in mode `watching`, with the
  event in the opening message. The skill's `watching` mode summarizes,
  drafts replies or fixes, and posts or pushes nothing without James's OK.
- **Self-review now** (the button on a watched PR with no session) starts it
  in mode `self-review, then watching` instead: a full self-review of his PR
  (drafts too), findings in the session, then event handling as in
  `watching`. A session an event starts stays plain `watching`.
- Settings → PR Reviews holds the intervals and working hours. They live in
  `pr-reviews.json` under `watch`, read and written by `pr_watch_get` /
  `pr_watch_set`, not AppSettings. Off by default and turned on per machine:
  James runs the app on more than one Mac, and every machine that watches
  would start sessions for the same notification.
- `POST /api/prs/watch-check` (local token) runs both checks now;
  `{"since_minutes": N}` replays that much notification history.

Tested on dev: the search admitted 27 PRs in about 1 second. A 17-day replay
started sessions for the only two with activity. payments-ibm-i-service#120
found a merge conflict with main and proposed a fix without pushing it.
provision#591 saw the approval and checked whether it still merges cleanly.

## Review requests in other repos (2026-12-11)

The same notifications pass picks up PRs that ask James for a review outside
the owned repos (owned repos admit every PR anyway). No webhook, no search:

- A `reason: "review_requested"` notification on an untracked (or closed)
  PR fetches `requested_reviewers`; only when his login is there by name
  (not just a team he's on) and the PR is open, not draft and not by an
  ignored author is it admitted (`admit_review_request`), and its review
  starts at once in mode `review`, like an owned repo's PR. Ignored PRs stay
  ignored.
- From then on it is routed like a watched PR: its notifications queue
  `[PR event]`s, each first refreshing the PR (`fetch_pr`) so a push moves
  the worktree (`on_push`) and a close tears it down. The watch search pass
  also checks every such PR (and any manual add outside the owned repos) and
  closes the ones no longer open, since a merge may not notify him.
- Requests from before the watcher was on never arrive (notifications are
  read from `since`), so old stale requests don't flood in.
- Needs `watch.enabled`, like the rest of the polling.

## Rollout of the webhook

`scripts/github-webhooks.sh` adds or updates the hook on each owned repo:
`gh api repos/<repo>/hooks` with `content_type=json`, the shared secret and the
four events above. It needs repo admin, which James has. Start with
`solutions-associatesupport-web` only.

## Build order

1. **Backend core + Sync.**
   - `pr_reviews` table.
   - Admit logic, worktree, session spawn with `GH_TOKEN`.
   - Sync and Add-PR commands, and a first draft of the skill.
   - Test: press Sync on `solutions-associatesupport-web` and get one session per open PR.
2. **Window.** Tabs, the chat pane, Overview and Conversation from GraphQL, status
   dots, Ignore.
3. **Diff view.** Spike `@pierre/diffs`, then the Files tab with inline threads.
4. **Webhook.** Endpoint, HMAC, dedupe, event → message routing, debounce, close
   handling. Register on support-web, then the rest of the owned repos.
5. **Polish.** An optional periodic Sync, a notification when a PR needs you, and
   the mobile view if wanted.

## Review rules (James, 2026-12-09)

These are in the skill at `~/.claude-work/skills/pr-review/SKILL.md` (symlinked from `~/.claude/skills`):

- Simple or obvious PRs can be self-approved.
- PRs that need changes may have the review posted automatically.
- PRs with significant UX changes, schema changes, or open questions: review
  first, then bring James a summary and questions before posting anything.
- Self-review PRs (his own): return comments in the session only, never post to
  the PR, including later replies to reviewer feedback.
- Never push changes to a PR without his approval.

## Step 1 as built

- `src-tauri/src/pr_review.rs`: config (`pr-reviews.json` in the app data dir),
  `pr_reviews` table, gh/git helpers, worktrees, sessions, Sync / Add / Start /
  Ignore.
- Tauri commands `pr_list`, `pr_sync`, `pr_add`, `pr_start`, `pr_set_ignored`.
  The same operations are on the local-token HTTP API under `/api/prs`.
- Sync admits PRs as `new` without starting them (166 open PRs over 35 repos →
  29 admitted). Starting one runs `/pr-review` in a worktree at
  `~/dev/pplsi/.pr-reviews/<repo>-<n>`.
- The push path (`on_push`), the webhook (signature, de-duplication, batching,
  skipping bots and our own posts) and the window were all tested on the dev
  app on 2026-12-09.
- The window changed after James's feedback: the PR list moved to a left
  sidebar (sections: Needs a look / In review / Not started / Ignored), and the
  Files tab has a GitHub-style file tree beside the diff.
- Known gap: worktrees have no `node_modules`, so reviews skip typecheck and
  tests. Possible fix: symlink `node_modules` from the main clone, or let the
  skill install them.
