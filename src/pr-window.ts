// ---- PR Reviews window -----------------------------------------------------
//
// The `pr-reviews` window: one tab per tracked GitHub PR. Each tab shows the
// PR (overview, conversation, files) on the left and that PR's Agent Hub
// session on the right. The right side is the app's normal chat view: this
// window runs the same frontend as a pop-out, moves #main into its layout and
// switches it to the active PR's session. Backend: src-tauri/src/pr_review.rs.

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Marked } from "marked";
import DOMPurify from "dompurify";

export interface PrWindowHost {
  /** The session is in this window's map (loading it from the DB if needed). */
  adoptSession(id: string): Promise<{ id: string; isRunning: boolean } | undefined>;
  switchToSession(id: string): Promise<void>;
  isProcessing(id: string): boolean;
  isRunning(id: string): boolean;
  openUrl(url: string): Promise<void>;
  toast(text: string): void;
}

interface PrReview {
  repo: string;
  number: number;
  title: string;
  url: string;
  author: string;
  is_own: boolean;
  is_draft: boolean;
  head_sha: string;
  head_ref: string;
  base_ref: string;
  last_reviewed_sha: string | null;
  session_id: string | null;
  worktree_path: string | null;
  state: "new" | "active" | "ignored" | "closed";
  added_manually: boolean;
  created_at: string;
  updated_at: string;
  /** Your own PR in a repo that isn't owned: watched, session on first activity. */
  watched: boolean;
  review_decision: string | null;
  checks_state: string | null;
  /** Last change on GitHub (or last activity we heard of); the list sorts by it. */
  gh_updated_at: string | null;
  /** Where the session left the PR (the skill's `PR status:` line). */
  session_status: string | null;
}

interface GhUser { login?: string }
interface PrView {
  number: number;
  title: string;
  body: string;
  author: GhUser;
  state: string;
  isDraft: boolean;
  baseRefName: string;
  headRefName: string;
  headRefOid: string;
  url: string;
  labels: { name: string; color?: string }[];
  reviewDecision: string;
  statusCheckRollup: Array<{
    __typename?: string;
    name?: string; context?: string;
    status?: string; conclusion?: string; state?: string;
    detailsUrl?: string; targetUrl?: string;
  }>;
  comments: Array<{ author: GhUser; body: string; createdAt: string; url?: string }>;
  reviews: Array<{ id?: string; author: GhUser; body: string; state: string; submittedAt: string }>;
  additions: number;
  deletions: number;
  changedFiles: number;
  createdAt: string;
  updatedAt: string;
  mergeStateStatus?: string;
}
interface ReviewThread {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string;
  line: number | null;
  originalLine: number | null;
  startLine: number | null;
  diffSide: "LEFT" | "RIGHT";
  comments: { nodes: Array<{ author: GhUser | null; body: string; bodyHTML?: string; createdAt: string; url: string }> };
}
interface PrDetails {
  view: PrView;
  threads: ReviewThread[];
  threads_error: string | null;
  /** GitHub's rendered HTML, whose image/video links are signed and load without a login. */
  html?: {
    body?: string | null;
    comments?: Array<{ url: string; bodyHTML: string }> | null;
    reviews?: Array<{ id: string; bodyHTML: string }> | null;
  };
  diff: string | null;
  diff_error: string | null;
}

type PaneTab = "overview" | "conversation" | "files";

const keyOf = (pr: { repo: string; number: number }) => `${pr.repo.toLowerCase()}#${pr.number}`;
const shortRepo = (repo: string) => {
  const name = repo.split("/").pop() || repo;
  return name.startsWith("solutions-") ? name.slice("solutions-".length) : name;
};

// PR text comes from other people: render with a private marked instance (no
// app renderer hooks) and sanitize before it touches the DOM.
const md = new Marked({ gfm: true, breaks: true });
function renderMd(text: string | null | undefined): string {
  if (!text || !text.trim()) return `<p class="pr-muted">No description.</p>`;
  return DOMPurify.sanitize(md.parse(text, { async: false }) as string);
}
/**
 * GitHub's own rendering of a body when we have it (images and videos in a
 * private repo only load from its signed links), else our markdown render.
 */
function renderBody(html: string | null | undefined, markdown: string | null | undefined): string {
  if (html && html.trim()) {
    return DOMPurify.sanitize(html, { ADD_TAGS: ["video"], ADD_ATTR: ["controls", "playsinline", "muted", "poster"] });
  }
  return renderMd(markdown);
}
function esc(s: string | null | undefined): string {
  return (s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}
function ago(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  if (ms < 60_000) return "just now";
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ago`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h ago`;
  return `${Math.floor(ms / 86_400_000)}d ago`;
}

export async function enterPrWindow(host: PrWindowHost): Promise<void> {
  document.body.classList.add("pr-window");
  const win = getCurrentWindow();

  // ---- state ----
  let prs: PrReview[] = [];
  let activeKey: string | null = localStorage.getItem("pr-active") || null;
  let paneTab: PaneTab = (localStorage.getItem("pr-pane-tab") as PaneTab) || "overview";
  let showIgnored = false;
  let diffStyle: "unified" | "split" = (localStorage.getItem("pr-diff-style") as "unified" | "split") || "unified";
  const unread = new Set<string>(JSON.parse(localStorage.getItem("pr-unread") || "[]"));
  const collapsedGroups = new Set<string>(JSON.parse(localStorage.getItem("pr-collapsed-groups") || "[]"));
  // Share of the sidebar height for My PRs when both panes are open
  let splitFrac = parseFloat(localStorage.getItem("pr-split") || "0.5") || 0.5;
  const details = new Map<string, { data: PrDetails; at: number }>();
  let diffCleanup: Array<() => void> = [];
  let renderToken = 0;
  const saveUnread = () => localStorage.setItem("pr-unread", JSON.stringify([...unread]));
  // Sessions mid-turn. This window only builds a chat view for the PR on
  // screen, so for the others it reads the turn state off the message stream.
  const working = new Set<string>();

  // ---- layout: move #main (the chat view) into a PR layout ----
  const app = document.getElementById("app")!;
  const main = document.getElementById("main")!;
  const layout = document.createElement("div");
  layout.id = "pr-layout";
  // Left: the PR list (like the main window's session sidebar). Right: the
  // active PR's details beside its chat.
  layout.innerHTML = `
    <div id="pr-sidebar">
      <div id="pr-sidebar-header">
        <h1>PR Reviews</h1>
        <button id="pr-sync-btn" title="Pull in open PRs from owned repos">Sync</button>
      </div>
      <div id="pr-tools">
        <input id="pr-add-input" type="text" placeholder="Add PR: link or owner/repo#123" spellcheck="false" />
      </div>
      <div id="pr-tabs"></div>
      <div id="pr-sidebar-footer">
        <label class="pr-toggle" title="Show ignored PRs"><input type="checkbox" id="pr-show-ignored" /> Show ignored</label>
        <button id="pr-chat-toggle" title="Show/hide the chat">Chat</button>
      </div>
    </div>
    <div id="pr-sidebar-resizer" title="Drag to resize"></div>
    <div id="pr-body">
      <div id="pr-pane"></div>
      <div id="pr-divider"></div>
      <div id="pr-chat-side"><div id="pr-start" hidden></div></div>
    </div>`;
  app.appendChild(layout);
  const chatSide = layout.querySelector<HTMLElement>("#pr-chat-side")!;
  chatSide.appendChild(main);
  const tabsEl = layout.querySelector<HTMLElement>("#pr-tabs")!;
  const paneEl = layout.querySelector<HTMLElement>("#pr-pane")!;
  const startEl = layout.querySelector<HTMLElement>("#pr-start")!;
  const bodyEl = layout.querySelector<HTMLElement>("#pr-body")!;

  // Sidebar width, dragged by its right edge
  const sidebarEl = layout.querySelector<HTMLElement>("#pr-sidebar")!;
  const applySidebarWidth = (px: number) => { sidebarEl.style.width = `${Math.round(Math.min(600, Math.max(200, px)))}px`; };
  applySidebarWidth(parseFloat(localStorage.getItem("pr-sidebar-width") || "280"));
  layout.querySelector<HTMLElement>("#pr-sidebar-resizer")!.addEventListener("mousedown", (e) => {
    e.preventDefault();
    const left = sidebarEl.getBoundingClientRect().left;
    document.body.classList.add("pr-resizing");
    const move = (ev: MouseEvent) => applySidebarWidth(ev.clientX - left);
    const up = () => {
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseup", up);
      document.body.classList.remove("pr-resizing");
      localStorage.setItem("pr-sidebar-width", String(sidebarEl.getBoundingClientRect().width));
    };
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
  });

  // Pane width, as a fraction of the body
  const applyPaneWidth = (frac: number) => {
    paneEl.style.flexBasis = `${Math.round(Math.min(0.8, Math.max(0.2, frac)) * 1000) / 10}%`;
  };
  applyPaneWidth(parseFloat(localStorage.getItem("pr-pane-frac") || "0.55"));
  const divider = layout.querySelector<HTMLElement>("#pr-divider")!;
  divider.addEventListener("mousedown", (e) => {
    e.preventDefault();
    const rect = bodyEl.getBoundingClientRect();
    const move = (ev: MouseEvent) => applyPaneWidth((ev.clientX - rect.left) / rect.width);
    const up = (ev: MouseEvent) => {
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseup", up);
      localStorage.setItem("pr-pane-frac", String((ev.clientX - rect.left) / rect.width));
    };
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
  });
  const setChatCollapsed = (collapsed: boolean) => {
    document.body.classList.toggle("pr-chat-collapsed", collapsed);
    localStorage.setItem("pr-chat-collapsed", collapsed ? "1" : "");
  };
  setChatCollapsed(!!localStorage.getItem("pr-chat-collapsed"));
  layout.querySelector("#pr-chat-toggle")!.addEventListener("click", () =>
    setChatCollapsed(!document.body.classList.contains("pr-chat-collapsed")));

  // Links inside the pane open in the browser, never in this webview
  paneEl.addEventListener("click", (e) => {
    // composedPath: diff rows live in a shadow root, so e.target is retargeted
    const a = e.composedPath().find((n): n is HTMLAnchorElement => n instanceof HTMLAnchorElement);
    if (!a) return;
    const href = a.getAttribute("href") || "";
    e.preventDefault();
    if (/^https?:\/\//i.test(href)) void host.openUrl(href);
  });

  // ---- toolbar ----
  const addInput = layout.querySelector<HTMLInputElement>("#pr-add-input")!;
  addInput.addEventListener("keydown", async (e) => {
    if (e.key !== "Enter" || !addInput.value.trim()) return;
    const url = addInput.value.trim();
    addInput.disabled = true;
    try {
      const pr = await invoke<PrReview>("pr_add", { url });
      addInput.value = "";
      activeKey = keyOf(pr);
      await reload();
    } catch (err) {
      host.toast(`Add PR failed: ${err}`);
    } finally {
      addInput.disabled = false;
    }
  });
  const syncBtn = layout.querySelector<HTMLButtonElement>("#pr-sync-btn")!;
  syncBtn.addEventListener("click", async () => {
    syncBtn.disabled = true;
    syncBtn.textContent = "Syncing…";
    try {
      const r = await invoke<{ repos_checked: number; open_prs: number; admitted: string[]; closed: string[]; errors: string[] }>("pr_sync", { start: false });
      host.toast(`Synced ${r.repos_checked} repos: ${r.admitted.length} new, ${r.closed.length} closed` +
        (r.errors.length ? `, ${r.errors.length} errors (see console)` : ""));
      if (r.errors.length) console.error("PR sync errors", r.errors);
      await reload();
    } catch (err) {
      host.toast(`Sync failed: ${err}`);
    } finally {
      syncBtn.disabled = false;
      syncBtn.textContent = "Sync";
    }
  });
  layout.querySelector<HTMLInputElement>("#pr-show-ignored")!.addEventListener("change", (e) => {
    showIgnored = (e.target as HTMLInputElement).checked;
    renderTabs();
  });

  // ---- tabs ----
  const visiblePrs = () => prs.filter((p) => p.state === "new" || p.state === "active" || (showIgnored && p.state === "ignored"));

  function tabStatus(pr: PrReview): string {
    if (pr.state === "ignored") return "ignored";
    if (!pr.session_id) return pr.watched ? "watching" : "new";
    if (host.isProcessing(pr.session_id) || working.has(pr.session_id)) return "working";
    if (unread.has(keyOf(pr))) return "unread";
    return "idle";
  }
  const STATUS_TITLES: Record<string, string> = {
    new: "Not reviewed yet", working: "Claude is working", unread: "Claude finished a turn you haven't seen",
    idle: "Idle", ignored: "Ignored", watching: "Watching: a session starts when someone comments or reviews",
  };

  /** Where one of your watched PRs stands, for its tab. */
  // Worded as what *other reviewers* did, so "approved" alone always means
  // Claude approved (as you)
  function watchLabel(pr: PrReview): { text: string; cls: string } {
    if (pr.checks_state === "FAILURE" || pr.checks_state === "ERROR") return { text: "checks failing", cls: "bad" };
    if (pr.review_decision === "CHANGES_REQUESTED") return { text: "reviewer wants changes", cls: "bad" };
    if (pr.review_decision === "APPROVED") return { text: "reviewer approved", cls: "good" };
    return { text: "awaiting review", cls: "" };
  }
  /** The session's own report of where it left the PR. */
  const SESSION_STATUS: Record<string, { text: string; cls: string }> = {
    "needs-you": { text: "needs your answer", cls: "needs" },
    "approved": { text: "approved", cls: "good" },
    "changes-requested": { text: "changes requested", cls: "bad" },
    "commented": { text: "commented", cls: "" },
    "findings": { text: "findings in session", cls: "" },
    "clean": { text: "no issues found", cls: "good" },
    "waiting": { text: "waiting on others", cls: "" },
    "ready": { text: "ready to merge", cls: "good" },
  };
  function sessionLabel(pr: PrReview): { text: string; cls: string } | null {
    const st = pr.session_status;
    if (!st) return null;
    return SESSION_STATUS[st] || { text: st.replace(/-/g, " "), cls: "" };
  }

  function renderTabs() {
    // Most recently updated on GitHub first
    const lastUpdated = (p: PrReview) => p.gh_updated_at || p.created_at;
    const list = visiblePrs().sort((a, b) => lastUpdated(b).localeCompare(lastUpdated(a)));
    // Keep each pane's scroll position across the rebuild
    const scrolls = new Map<string, number>();
    tabsEl.querySelectorAll<HTMLElement>(".pr-group-list").forEach((l) => scrolls.set(l.dataset.group || "", l.scrollTop));
    tabsEl.innerHTML = "";
    if (list.length === 0) {
      tabsEl.innerHTML = `<p class="pr-muted pr-tabs-empty">No PRs. Press Sync, or paste a PR link above.</p>`;
      return;
    }
    // Two panes, yours on top and everyone else's below, each scrolling on
    // its own and in update order. Opening a PR never moves it: only GitHub
    // activity does.
    const groups: Array<{ id: string; title: string; items: PrReview[] }> = [
      { id: "mine", title: "My PRs", items: list.filter((p) => p.is_own || p.watched) },
      { id: "others", title: "Others' PRs", items: list.filter((p) => !(p.is_own || p.watched)) },
    ];
    const bothOpen = groups.every((g) => !collapsedGroups.has(g.id));
    groups.forEach((group, i) => {
      const collapsed = collapsedGroups.has(group.id);
      const live = group.items.filter((p) => p.state !== "ignored");
      const needs = live.filter((p) => p.session_status === "needs-you").length;
      const unseen = live.filter((p) => unread.has(keyOf(p))).length;
      const pane = document.createElement("div");
      pane.className = "pr-group-pane" + (collapsed ? " collapsed" : "");
      if (!collapsed) {
        const share = bothOpen ? (i === 0 ? splitFrac : 1 - splitFrac) : 1;
        pane.style.flex = `${share} 1 0`;
      }
      const header = document.createElement("div");
      header.className = "pr-group";
      header.innerHTML = `<span><span class="pr-caret">${collapsed ? "▸" : "▾"}</span>${group.title}</span>
        <span class="pr-group-counts">${unseen ? `<span class="pr-unread-count" title="Unread">${unseen}</span>` : ""}${needs ? `<span class="pr-needs-count" title="Waiting on your answer">${needs}</span>` : ""}<span class="pr-count">${group.items.length}</span></span>`;
      header.addEventListener("click", () => {
        if (collapsedGroups.has(group.id)) collapsedGroups.delete(group.id);
        else collapsedGroups.add(group.id);
        localStorage.setItem("pr-collapsed-groups", JSON.stringify([...collapsedGroups]));
        renderTabs();
      });
      pane.appendChild(header);
      if (i === 1 && bothOpen) {
        // Drag the boundary between the panes
        const grip = document.createElement("div");
        grip.className = "pr-group-grip";
        grip.title = "Drag to resize";
        grip.addEventListener("mousedown", (e) => {
          e.preventDefault();
          const rect = tabsEl.getBoundingClientRect();
          document.body.classList.add("pr-resizing-v");
          const move = (ev: MouseEvent) => {
            splitFrac = Math.min(0.85, Math.max(0.15, (ev.clientY - rect.top) / rect.height));
            const panes = tabsEl.querySelectorAll<HTMLElement>(".pr-group-pane");
            panes[0].style.flex = `${splitFrac} 1 0`;
            panes[1].style.flex = `${1 - splitFrac} 1 0`;
          };
          const up = () => {
            document.removeEventListener("mousemove", move);
            document.removeEventListener("mouseup", up);
            document.body.classList.remove("pr-resizing-v");
            localStorage.setItem("pr-split", String(splitFrac));
          };
          document.addEventListener("mousemove", move);
          document.addEventListener("mouseup", up);
        });
        pane.prepend(grip);
      }
      tabsEl.appendChild(pane);
      if (collapsed) return;
      const listEl = document.createElement("div");
      listEl.className = "pr-group-list";
      listEl.dataset.group = group.id;
      pane.appendChild(listEl);
      if (group.items.length === 0) listEl.innerHTML = `<p class="pr-muted pr-tabs-empty">None.</p>`;
      for (const pr of group.items) {
        const key = keyOf(pr);
        const status = tabStatus(pr);
        const st = rowStatus(pr, status);
        const who = pr.watched || pr.is_own ? "" : ` · ${esc(pr.author)}`;
        const tab = document.createElement("div");
        tab.className = `pr-tab pr-status-${status}` + (key === activeKey ? " active" : "") + (pr.is_own ? " own" : "");
        tab.dataset.key = key;
        tab.title = `${pr.repo}#${pr.number}\n${STATUS_TITLES[status]}`;
        tab.innerHTML = `
          <span class="pr-dot"></span>
          <div class="pr-tab-text">
            <div class="pr-tab-title">${esc(pr.title)}</div>
            <div class="pr-tab-meta"><span class="pr-tab-label">${esc(shortRepo(pr.repo))}#${pr.number}</span>${who}${pr.is_draft ? " · draft" : ""}</div>
            <div class="pr-tab-status">${st.map((x) => `<span class="${x.cls}">${esc(x.text)}</span>`).join(" · ")}</div>
          </div>`;
        tab.addEventListener("click", () => void select(key));
        tab.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          showTabMenu(pr, e.clientX, e.clientY);
        });
        listEl.appendChild(tab);
      }
      listEl.scrollTop = scrolls.get(group.id) || 0;
    });
  }

  /**
   * The row's status line. What the session reported (needs your answer,
   * approved, ...) comes first; for your own PRs, what GitHub says about the
   * reviewers and checks follows. The unread dot is separate: it only means
   * a turn finished that you haven't looked at.
   */
  function rowStatus(pr: PrReview, status: string): Array<{ text: string; cls: string }> {
    if (status === "ignored") return [{ text: "ignored", cls: "" }];
    const parts: Array<{ text: string; cls: string }> = [];
    if (status === "working") parts.push({ text: "Claude is working…", cls: "working" });
    else {
      const s = sessionLabel(pr);
      if (s) parts.push(s);
      else if (pr.session_id) parts.push({ text: pr.is_own ? "self-reviewed" : "reviewed", cls: "" });
      else if (!pr.watched) parts.push({ text: "not started", cls: "" });
    }
    if (pr.watched) parts.push(watchLabel(pr));
    return parts;
  }


  // Status changes (working/idle) without a list change: refresh the dots
  window.setInterval(() => {
    for (const tab of tabsEl.querySelectorAll<HTMLElement>(".pr-tab")) {
      const pr = prs.find((p) => keyOf(p) === tab.dataset.key);
      if (!pr) continue;
      if (!tab.classList.contains(`pr-status-${tabStatus(pr)}`)) {
        renderTabs();
        return;
      }
    }
  }, 1000);

  let menuEl: HTMLElement | null = null;
  const closeMenu = () => { menuEl?.remove(); menuEl = null; };
  document.addEventListener("click", closeMenu);
  function showTabMenu(pr: PrReview, x: number, y: number) {
    closeMenu();
    menuEl = document.createElement("div");
    menuEl.className = "pr-menu";
    menuEl.style.left = `${x}px`;
    menuEl.style.top = `${y}px`;
    const item = (label: string, fn: () => void) => {
      const b = document.createElement("button");
      b.textContent = label;
      b.addEventListener("click", () => { closeMenu(); fn(); });
      menuEl!.appendChild(b);
    };
    item("Open on GitHub", () => void host.openUrl(pr.url));
    if (pr.state === "new") item(pr.watched ? "Start session now" : "Start review", () => void startReview(pr));
    if (pr.state === "ignored") item("Un-ignore", () => void setIgnored(pr, false));
    else item("Ignore", () => void setIgnored(pr, true));
    document.body.appendChild(menuEl);
  }

  // ---- actions ----
  async function startReview(pr: PrReview) {
    startEl.innerHTML = `<div class="pr-start-box"><p>Starting review of ${esc(shortRepo(pr.repo))}#${pr.number}…</p></div>`;
    try {
      await invoke("pr_start", { repo: pr.repo, number: pr.number });
      await reload();
    } catch (err) {
      host.toast(`Start failed: ${err}`);
      await reload();
    }
  }
  async function setIgnored(pr: PrReview, ignored: boolean) {
    try {
      await invoke("pr_set_ignored", { repo: pr.repo, number: pr.number, ignored });
      if (ignored && keyOf(pr) === activeKey && !showIgnored) activeKey = null;
      await reload();
    } catch (err) {
      host.toast(`${ignored ? "Ignore" : "Un-ignore"} failed: ${err}`);
    }
  }

  // ---- selection ----
  async function select(key: string) {
    activeKey = key;
    localStorage.setItem("pr-active", key);
    if (unread.delete(key)) saveUnread();
    renderTabs();
    const pr = prs.find((p) => keyOf(p) === key);
    if (!pr) return;
    void showChat(pr);
    await renderPane(pr, false);
  }

  async function showChat(pr: PrReview) {
    const sessionId = pr.session_id;
    if (!sessionId || pr.state !== "active") {
      main.style.display = "none";
      startEl.hidden = false;
      if (pr.state === "ignored") {
        startEl.innerHTML = `<div class="pr-start-box"><p>Ignored. Its session and worktree were removed.</p>
          <button class="pr-primary">Un-ignore</button></div>`;
        startEl.querySelector("button")!.addEventListener("click", () => void setIgnored(pr, false));
      } else {
        startEl.innerHTML = pr.watched ? `<div class="pr-start-box">
          <p>Watching your PR <strong>${esc(shortRepo(pr.repo))}#${pr.number}</strong>: ${esc(watchLabel(pr).text)}.</p>
          <p class="pr-muted">A session starts on its own when someone comments or reviews.</p>
          <button class="pr-primary">Start session now</button></div>` : `<div class="pr-start-box">
          <p><strong>${esc(shortRepo(pr.repo))}#${pr.number}</strong> hasn't been reviewed yet.</p>
          <p class="pr-muted">${pr.is_own ? "Your PR: a self-review, findings stay in the session." : `By ${esc(pr.author)}.`}</p>
          <button class="pr-primary">Start review</button></div>`;
        startEl.querySelector("button")!.addEventListener("click", () => void startReview(pr));
      }
      return;
    }
    startEl.hidden = true;
    main.style.display = "";
    const session = await host.adoptSession(sessionId);
    if (!session) return;
    await host.switchToSession(sessionId);
    // After an app restart the session exists but its process doesn't; the
    // backend resumes it with the right GH_TOKEN (sends nothing new)
    if (!host.isRunning(sessionId)) {
      invoke("pr_start", { repo: pr.repo, number: pr.number }).catch((err) => console.error("PR resume failed", err));
    }
  }

  // ---- the PR pane ----
  async function fetchDetails(pr: PrReview, force: boolean): Promise<PrDetails> {
    const key = keyOf(pr);
    const cached = details.get(key);
    if (cached && !force && Date.now() - cached.at < 60_000) return cached.data;
    // The diff only changes with the head: reuse it when the head hasn't moved
    const reuseDiff = cached?.data.diff && cached.data.view.headRefOid === pr.head_sha;
    const data = await invoke<PrDetails>("pr_details", { repo: pr.repo, number: pr.number, includeDiff: !reuseDiff });
    if (reuseDiff) {
      data.diff = cached!.data.diff;
      data.diff_error = cached!.data.diff_error;
    }
    details.set(key, { data, at: Date.now() });
    return data;
  }

  async function renderPane(pr: PrReview, force: boolean) {
    const token = ++renderToken;
    if (!details.has(keyOf(pr))) paneEl.innerHTML = `<div class="pr-loading">Loading ${esc(pr.repo)}#${pr.number}…</div>`;
    let d: PrDetails;
    try {
      d = await fetchDetails(pr, force);
    } catch (err) {
      if (token === renderToken) paneEl.innerHTML = `<div class="pr-error">Couldn't load the PR: ${esc(String(err))}</div>`;
      return;
    }
    if (token !== renderToken) return;
    // Keep the reader's place across refreshes (the diff column scrolls on its own)
    const scroll = paneEl.querySelector(".pr-pane-content")?.scrollTop ?? 0;
    const diffScroll = paneEl.querySelector(".pr-diffs")?.scrollTop ?? 0;
    const v = d.view;
    const decision = v.reviewDecision ? v.reviewDecision.replace(/_/g, " ").toLowerCase() : "";
    const checks = summarizeChecks(v);
    const openThreads = d.threads.filter((t) => !t.isResolved).length;
    paneEl.innerHTML = `
      <div class="pr-header">
        <div class="pr-title"><a href="${esc(v.url)}">${esc(v.title)}</a> <span class="pr-muted">#${v.number}</span></div>
        <div class="pr-meta">
          <span class="pr-badge ${v.isDraft ? "draft" : v.state.toLowerCase()}">${v.isDraft ? "Draft" : esc(v.state.toLowerCase())}</span>
          <span>${esc(v.author?.login)}${pr.is_own ? ` <span class="pr-pill">self-review</span>` : ""}</span>
          <span class="pr-mono">${esc(v.baseRefName)} ← ${esc(v.headRefName)}</span>
          <span class="pr-add">+${v.additions}</span><span class="pr-del">−${v.deletions}</span>
          ${decision ? `<span class="pr-pill">${esc(decision)}</span>` : ""}
          ${checks.html}
          <span class="pr-muted">updated ${ago(v.updatedAt)}</span>
        </div>
        <div class="pr-subtabs">
          <button data-tab="overview">Overview</button>
          <button data-tab="conversation">Conversation <span class="pr-count">${v.comments.length + v.reviews.filter((r) => r.body).length + d.threads.length}</span></button>
          <button data-tab="files">Files <span class="pr-count">${v.changedFiles}</span></button>
          <span class="pr-spacer"></span>
          ${openThreads ? `<span class="pr-muted">${openThreads} open thread${openThreads === 1 ? "" : "s"}</span>` : ""}
          <button class="pr-icon-btn" data-action="refresh" title="Refresh">↻</button>
        </div>
      </div>
      <div class="pr-pane-content"></div>`;
    for (const b of paneEl.querySelectorAll<HTMLButtonElement>(".pr-subtabs [data-tab]")) {
      b.classList.toggle("active", b.dataset.tab === paneTab);
      b.addEventListener("click", () => {
        paneTab = b.dataset.tab as PaneTab;
        localStorage.setItem("pr-pane-tab", paneTab);
        void renderPane(pr, false);
      });
    }
    paneEl.querySelector('[data-action="refresh"]')!.addEventListener("click", () => void renderPane(pr, true));
    const content = paneEl.querySelector<HTMLElement>(".pr-pane-content")!;
    for (const fn of diffCleanup) fn();
    diffCleanup = [];
    if (paneTab === "overview") renderOverview(content, d, checks.list);
    else if (paneTab === "conversation") renderConversation(content, d);
    else await renderFiles(content, d, token);
    content.scrollTop = scroll;
    const diffsCol = content.querySelector<HTMLElement>(".pr-diffs");
    if (diffsCol) diffsCol.scrollTop = diffScroll;
  }

  function summarizeChecks(v: PrView) {
    const list = (v.statusCheckRollup || []).map((c) => {
      const name = c.name || c.context || "check";
      const raw = (c.conclusion || c.state || c.status || "").toUpperCase();
      const state = ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(raw) ? "pass"
        : ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(raw) ? "fail"
        : "pending";
      return { name, state, url: c.detailsUrl || c.targetUrl || "" };
    });
    const fail = list.filter((c) => c.state === "fail").length;
    const pending = list.filter((c) => c.state === "pending").length;
    const html = list.length === 0 ? "" : fail
      ? `<span class="pr-checks fail">✕ ${fail} failing</span>`
      : pending ? `<span class="pr-checks pending">● ${pending} running</span>`
      : `<span class="pr-checks pass">✓ checks</span>`;
    return { list, html };
  }

  function renderOverview(el: HTMLElement, d: PrDetails, checks: { name: string; state: string; url: string }[]) {
    const v = d.view;
    const labels = (v.labels || []).map((l) => `<span class="pr-label">${esc(l.name)}</span>`).join("");
    el.innerHTML = `
      ${labels ? `<div class="pr-labels">${labels}</div>` : ""}
      <div class="pr-markdown">${renderBody(d.html?.body, v.body)}</div>
      ${checks.length ? `<h4>Checks</h4><ul class="pr-check-list">${checks.map((c) =>
        `<li class="${c.state}"><span class="pr-check-dot"></span>${c.url ? `<a href="${esc(c.url)}">${esc(c.name)}</a>` : esc(c.name)}</li>`).join("")}</ul>` : ""}`;
  }

  function threadHtml(t: ReviewThread, withPath: boolean): string {
    const first = t.comments.nodes[0];
    const where = withPath ? `<div class="pr-thread-path pr-mono">${esc(t.path)}${t.line ?? t.originalLine ? `:${t.line ?? t.originalLine}` : ""}</div>` : "";
    const state = t.isResolved ? `<span class="pr-pill">resolved</span>` : t.isOutdated ? `<span class="pr-pill">outdated</span>` : "";
    return `<div class="pr-thread${t.isResolved ? " resolved" : ""}">
      ${where}${state}
      ${t.comments.nodes.map((c) => `<div class="pr-comment">
        <div class="pr-comment-head"><strong>${esc(c.author?.login || "ghost")}</strong> <span class="pr-muted">${ago(c.createdAt)}</span></div>
        <div class="pr-markdown">${renderBody(c.bodyHTML, c.body)}</div></div>`).join("")}
      ${first ? `<a class="pr-thread-link pr-muted" href="${esc(first.url)}">view on GitHub</a>` : ""}
    </div>`;
  }

  function renderConversation(el: HTMLElement, d: PrDetails) {
    type Item = { at: string; html: string };
    const items: Item[] = [];
    const commentHtml = new Map((d.html?.comments || []).map((c) => [c.url, c.bodyHTML]));
    const reviewHtml = new Map((d.html?.reviews || []).map((r) => [r.id, r.bodyHTML]));
    for (const c of d.view.comments) {
      items.push({ at: c.createdAt, html: `<div class="pr-comment pr-card">
        <div class="pr-comment-head"><strong>${esc(c.author?.login)}</strong> <span class="pr-muted">commented ${ago(c.createdAt)}</span></div>
        <div class="pr-markdown">${renderBody(c.url ? commentHtml.get(c.url) : null, c.body)}</div></div>` });
    }
    for (const r of d.view.reviews) {
      const verb = ({ APPROVED: "approved", CHANGES_REQUESTED: "requested changes", COMMENTED: "reviewed", DISMISSED: "review dismissed" } as Record<string, string>)[r.state] || r.state.toLowerCase();
      items.push({ at: r.submittedAt, html: `<div class="pr-comment pr-card pr-review-${r.state.toLowerCase()}">
        <div class="pr-comment-head"><strong>${esc(r.author?.login)}</strong> <span class="pr-muted">${esc(verb)} ${ago(r.submittedAt)}</span></div>
        ${r.body ? `<div class="pr-markdown">${renderBody(r.id ? reviewHtml.get(r.id) : null, r.body)}</div>` : ""}</div>` });
    }
    for (const t of d.threads) {
      const at = t.comments.nodes[0]?.createdAt || "";
      items.push({ at, html: threadHtml(t, true) });
    }
    items.sort((a, b) => a.at.localeCompare(b.at));
    el.innerHTML = (d.threads_error ? `<div class="pr-error">Review threads failed to load: ${esc(d.threads_error)}</div>` : "") +
      (items.length ? items.map((i) => i.html).join("") : `<p class="pr-muted">No conversation yet.</p>`);
  }

  async function renderFiles(el: HTMLElement, d: PrDetails, token: number) {
    if (!d.diff) {
      el.innerHTML = `<div class="pr-error">${esc(d.diff_error || "No diff available.")}</div>`;
      return;
    }
    el.innerHTML = `<div class="pr-loading">Rendering diff…</div>`;
    const diffs = await import("@pierre/diffs");
    if (token !== renderToken) return;
    const files = diffs.parsePatchFiles(d.diff).flatMap((p) => p.files);
    const themeType = document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";

    // Review threads on lines that still exist go inline; outdated ones are in Conversation
    type Meta = { threads: ReviewThread[] };
    const byFile = new Map<string, Map<string, ReviewThread[]>>();
    for (const t of d.threads) {
      if (t.isOutdated || t.line == null) continue;
      const side = t.diffSide === "LEFT" ? "deletions" : "additions";
      const m = byFile.get(t.path) ?? new Map<string, ReviewThread[]>();
      const k = `${side}:${t.line}`;
      m.set(k, [...(m.get(k) ?? []), t]);
      byFile.set(t.path, m);
    }

    // File tree like GitHub's: files grouped under their directory
    const fileRow = (i: number) => {
      const f = files[i];
      const adds = f.hunks.reduce((n, h) => n + h.additionLines, 0);
      const dels = f.hunks.reduce((n, h) => n + h.deletionLines, 0);
      const threads = [...(byFile.get(f.name)?.values() ?? [])].flat().filter((t) => !t.isResolved).length;
      const base = f.name.split("/").pop() || f.name;
      const kind = f.type === "new" ? " added" : f.type === "deleted" ? " deleted" : "";
      return `<a class="pr-tree-file${kind}" data-file="${i}" href="#" title="${esc(f.name)}">
        <span class="pr-tree-name">${esc(base)}</span>
        ${threads ? `<span class="pr-tree-threads" title="${threads} open thread${threads === 1 ? "" : "s"}">💬${threads}</span>` : ""}
        <span class="pr-add">+${adds}</span><span class="pr-del">−${dels}</span></a>`;
    };
    const dirs = new Map<string, number[]>();
    files.forEach((f, i) => {
      const dir = f.name.includes("/") ? f.name.slice(0, f.name.lastIndexOf("/")) : "";
      dirs.set(dir, [...(dirs.get(dir) ?? []), i]);
    });
    const tree = [...dirs.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([dir, idx]) =>
      `${dir ? `<div class="pr-tree-dir" title="${esc(dir)}">${esc(dir)}</div>` : ""}${idx.map(fileRow).join("")}`).join("");

    el.classList.add("pr-files-mode");
    el.innerHTML = `
      <div class="pr-files-tree">
        <div class="pr-files-bar">
          <span class="pr-muted">${files.length} file${files.length === 1 ? "" : "s"}</span>
          <span class="pr-spacer"></span>
          <button class="pr-seg${diffStyle === "unified" ? " active" : ""}" data-style="unified" title="Unified">☰</button>
          <button class="pr-seg${diffStyle === "split" ? " active" : ""}" data-style="split" title="Split">◫</button>
        </div>
        <div class="pr-tree">${tree}</div>
      </div>
      <div class="pr-diffs"></div>`;
    for (const b of el.querySelectorAll<HTMLButtonElement>(".pr-seg")) {
      b.addEventListener("click", () => {
        diffStyle = b.dataset.style as "unified" | "split";
        localStorage.setItem("pr-diff-style", diffStyle);
        const pr = prs.find((p) => keyOf(p) === activeKey);
        if (pr) void renderPane(pr, false);
      });
    }
    const diffsEl = el.querySelector<HTMLElement>(".pr-diffs")!;
    const containers: HTMLElement[] = [];
    const rendered = new Set<number>();
    const instances: Array<{ cleanUp(): void }> = [];

    const renderFile = (i: number) => {
      if (rendered.has(i)) return;
      rendered.add(i);
      const f = files[i];
      const threads = byFile.get(f.name);
      const lineAnnotations = threads
        ? [...threads.entries()].map(([k, ts]) => {
            const [side, line] = k.split(":");
            return { side: side as "additions" | "deletions", lineNumber: Number(line), metadata: { threads: ts } };
          })
        : [];
      const inst = new diffs.FileDiff<Meta>({
        diffStyle,
        themeType,
        overflow: "wrap",
        renderAnnotation: (a) => {
          const div = document.createElement("div");
          div.className = "pr-inline-threads";
          div.innerHTML = (a.metadata?.threads ?? []).map((t) => threadHtml(t, false)).join("");
          return div;
        },
      });
      inst.render({ fileDiff: f, containerWrapper: containers[i], lineAnnotations });
      instances.push(inst);
    };

    // Render files as they scroll into view: a 200-file PR stays responsive
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (e.isIntersecting) renderFile(Number((e.target as HTMLElement).dataset.index));
      }
    }, { root: diffsEl, rootMargin: "800px 0px" });
    // Highlight, in the tree, the file at the top of the diff column
    const treeLinks = [...el.querySelectorAll<HTMLAnchorElement>(".pr-tree-file")];
    const markCurrent = () => {
      const top = diffsEl.getBoundingClientRect().top + 8;
      let current = 0;
      containers.forEach((c, i) => { if (c.getBoundingClientRect().top <= top) current = i; });
      for (const a of treeLinks) a.classList.toggle("current", Number(a.dataset.file) === current);
    };
    diffsEl.addEventListener("scroll", markCurrent, { passive: true });
    files.forEach((f, i) => {
      const c = document.createElement("div");
      c.className = "pr-file";
      c.dataset.index = String(i);
      // Room for the file before it renders, so scrolling and jumps behave
      const lines = f.hunks.reduce((n, h) => n + (diffStyle === "split" ? h.splitLineCount : h.unifiedLineCount), 0);
      c.style.minHeight = `${Math.min(lines * 20 + 40, 4000)}px`;
      diffsEl.appendChild(c);
      containers.push(c);
      io.observe(c);
    });
    markCurrent();
    for (const a of treeLinks) {
      a.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const i = Number(a.dataset.file);
        renderFile(i);
        containers[i].scrollIntoView({ block: "start" });
      });
    }
    // Rendered files drop their placeholder height
    const sizer = window.setInterval(() => {
      for (const i of rendered) containers[i].style.minHeight = "";
    }, 500);
    diffCleanup.push(() => {
      io.disconnect();
      window.clearInterval(sizer);
      for (const inst of instances) {
        try { inst.cleanUp(); } catch { /* already gone */ }
      }
    });
  }

  // ---- data ----
  async function reload() {
    try {
      prs = await invoke<PrReview[]>("pr_list", { includeClosed: false });
    } catch (err) {
      host.toast(`Couldn't load PRs: ${err}`);
      return;
    }
    const list = visiblePrs();
    if (!activeKey || !list.some((p) => keyOf(p) === activeKey)) {
      activeKey = list[0] ? keyOf(list[0]) : null;
    }
    renderTabs();
    const pr = prs.find((p) => keyOf(p) === activeKey);
    if (pr) {
      void showChat(pr);
      await renderPane(pr, false);
    } else {
      main.style.display = "none";
      startEl.hidden = false;
      startEl.innerHTML = "";
      paneEl.innerHTML = `<div class="pr-empty"><h2>No PRs to review</h2>
        <p class="pr-muted">PRs in owned repos show up here when they're opened (once the webhook is set up), or press Sync to pull in what's open now. Paste a link above to add any PR.</p></div>`;
    }
  }

  await listen("pr-reviews-changed", () => void reload());
  await listen<{ session_id: string }>("json-process-exit", (event) => {
    if (working.delete(event.payload.session_id)) renderTabs();
  });

  // A turn finished in a PR session you're not looking at: mark it unread
  await listen<{ session_id: string; message: { type?: string } }>("json-process-message", async (event) => {
    const sessionId = event.payload.session_id;
    const type = event.payload.message?.type;
    const pr = prs.find((p) => p.session_id === sessionId);
    if (!pr) return;
    if (type !== "result") {
      if ((type === "assistant" || type === "user") && !working.has(sessionId)) {
        working.add(sessionId);
        renderTabs();
      }
      return;
    }
    working.delete(sessionId);
    const key = keyOf(pr);
    if (key === activeKey && (await win.isFocused())) return;
    unread.add(key);
    saveUnread();
    renderTabs();
  });

  // Keep CI status and comments fresh while a PR is on screen
  window.setInterval(() => {
    if (document.hidden) return;
    const pr = prs.find((p) => keyOf(p) === activeKey);
    if (pr) void renderPane(pr, true);
  }, 90_000);

  // Geometry, so the window comes back on the same monitor
  let geometryTimer: number | null = null;
  const saveGeometry = () => {
    if (geometryTimer) clearTimeout(geometryTimer);
    geometryTimer = window.setTimeout(async () => {
      try {
        const scale = await win.scaleFactor();
        const size = await win.innerSize();
        const pos = await win.outerPosition();
        await invoke("save_pr_window_state", {
          x: Math.round(pos.x / scale), y: Math.round(pos.y / scale),
          width: Math.round(size.width / scale), height: Math.round(size.height / scale),
        });
      } catch (err) {
        console.error("Failed to save PR window geometry:", err);
      }
    }, 400);
  };
  // Looking at the window: check GitHub now rather than at the next interval
  await win.onFocusChanged(({ payload: focused }) => {
    if (focused) invoke("pr_watch_poke").catch(() => {});
  });
  await win.onResized(saveGeometry);
  await win.onMoved(saveGeometry);

  await reload();
}
