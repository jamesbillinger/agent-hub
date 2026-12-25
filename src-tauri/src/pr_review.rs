//! PR Reviews: pull requests in owned GitHub repos become Agent Hub sessions.
//!
//! Each PR gets a detached git worktree at its head and one `claude-json`
//! session working in it, started with `/pr-review`. Later changes to the PR
//! (pushes, close/merge) are routed back into that same session. See
//! docs/pr-review-plan.md for the design.
//!
//! Config lives in its own file (`pr-reviews.json` next to config.json) rather
//! than in AppSettings: the settings screen rebuilds AppSettings from its form
//! fields on save, so anything it doesn't know about would be wiped.

use super::*;
use std::collections::HashSet;
use std::path::Path;
use std::process::Command;

const PR_FOLDER_NAME: &str = "PR Reviews";

/// Repos from solutions-data-creator/projects/newrelic-monitoring/owned-services.md
/// (Owned table + libraries), minus the ones archived or missing on GitHub as
/// of 2026-12-09. Only a seed: the live list is `owned_repos` in pr-reviews.json.
const DEFAULT_OWNED_REPOS: &[&str] = &[
    "atlas-associate-agreements-service",
    "atlas-associates-reports-service",
    "atlas-migration-associates-service",
    "payment-requests-service",
    "solutions-approvals-reader",
    "solutions-approvals-service",
    "solutions-associateresources-reader",
    "solutions-associateresources-service",
    "solutions-associates-reader",
    "solutions-associatesupport-web",
    "solutions-carts-service",
    "solutions-channels-reader",
    "solutions-cronjobs-service",
    "solutions-document-uploads-service",
    "solutions-email-verifications-reader",
    "solutions-enrollments-service",
    "solutions-entitlements-reader",
    "solutions-groups-reader",
    "solutions-identities-reader",
    "solutions-messages-reader",
    "solutions-messages-service",
    "solutions-migration-associates-reader",
    "solutions-migration-members-reader",
    "solutions-migrations-reader",
    "solutions-migrations-service",
    "solutions-notifications-reader",
    "solutions-offers-reader",
    "solutions-orders-reader",
    "solutions-payment-methods-reader",
    "solutions-payment-requests-reader",
    "solutions-products-reader",
    "solutions-profiles-reader",
    "solutions-query-service",
    "solutions-subscriptions-reader",
    "ui-kit",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct PrReviewConfig {
    /// `owner/name` of every repo whose PRs are admitted automatically.
    pub owned_repos: Vec<String>,
    /// PR authors never admitted (compared without `app/` and `[bot]`).
    pub ignored_authors: Vec<String>,
    /// Repo owner → `gh` account to act as. Its token is handed to the session
    /// as GH_TOKEN, and its login decides whether a PR is "own" (self-review).
    pub accounts: HashMap<String, String>,
    /// Repo owner → directory holding that owner's clones. Worktrees go in
    /// `<root>/.pr-reviews/`.
    pub clone_roots: HashMap<String, String>,
    pub default_clone_root: String,
    /// Shared secret for the GitHub webhook (X-Hub-Signature-256). Unset means
    /// the webhook rejects everything.
    pub webhook_secret: Option<String>,
    /// Watching James's own PRs in repos that aren't owned (no webhook there).
    pub watch: WatchConfig,
}

/// How often to poll GitHub for James's PRs outside the owned repos. Two
/// checks: his notifications (cheap, catches comments and reviews) and a
/// search for his open PRs (finds new ones, notices merged/closed ones).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct WatchConfig {
    pub enabled: bool,
    /// Notification check interval during working hours, in minutes.
    pub active_minutes: u64,
    /// Notification check interval outside working hours, in minutes.
    pub idle_minutes: u64,
    /// Search for opened/merged/closed PRs, in minutes.
    pub search_minutes: u64,
    /// Working hours, local time: [start, end).
    pub active_start_hour: u32,
    pub active_end_hour: u32,
    pub weekdays_only: bool,
}

impl Default for WatchConfig {
    fn default() -> Self {
        Self {
            // Off until turned on in Settings, per machine: James runs the app
            // on more than one Mac, and each would start sessions for the same
            // notifications (dev builds too)
            enabled: false,
            active_minutes: 2,
            idle_minutes: 15,
            search_minutes: 15,
            active_start_hour: 7,
            active_end_hour: 19,
            weekdays_only: true,
        }
    }
}

impl Default for PrReviewConfig {
    fn default() -> Self {
        Self {
            owned_repos: DEFAULT_OWNED_REPOS.iter().map(|r| format!("legalshield/{}", r)).collect(),
            ignored_authors: vec!["dependabot".into(), "renovate".into(), "github-actions".into()],
            accounts: HashMap::from([("legalshield".to_string(), "jamesbillinger-pplsi".to_string())]),
            clone_roots: HashMap::from([("legalshield".to_string(), "~/dev/pplsi".to_string())]),
            default_clone_root: "~/dev".to_string(),
            webhook_secret: None,
            watch: WatchConfig::default(),
        }
    }
}

fn config_path() -> PathBuf {
    get_config_path().with_file_name("pr-reviews.json")
}

/// Load the config, writing the defaults out on first use so there is a file
/// to edit.
pub fn load_config() -> PrReviewConfig {
    let path = config_path();
    match std::fs::read_to_string(&path) {
        Ok(json) => serde_json::from_str(&json).unwrap_or_else(|e| {
            eprintln!("[pr] {} is invalid ({}), using defaults", path.display(), e);
            PrReviewConfig::default()
        }),
        Err(_) => {
            let cfg = PrReviewConfig::default();
            if let Ok(json) = serde_json::to_string_pretty(&cfg) {
                let _ = std::fs::write(&path, json);
            }
            cfg
        }
    }
}

fn save_config(cfg: &PrReviewConfig) -> Result<(), String> {
    let json = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    std::fs::write(config_path(), json).map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

/// One tracked PR. `state`: `new` (admitted, review not started), `active`
/// (session running or resumable), `ignored`, `closed`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PrReview {
    pub repo: String,
    pub number: i64,
    pub title: String,
    pub url: String,
    pub author: String,
    pub is_own: bool,
    pub is_draft: bool,
    pub head_sha: String,
    pub head_ref: String,
    pub base_ref: String,
    pub last_reviewed_sha: Option<String>,
    pub session_id: Option<String>,
    pub worktree_path: Option<String>,
    pub state: String,
    pub added_manually: bool,
    pub created_at: String,
    pub updated_at: String,
    /// James's own PR in a repo that isn't owned: listed and watched, and a
    /// session starts only when something happens on it.
    pub watched: bool,
    /// GitHub's reviewDecision (APPROVED, CHANGES_REQUESTED, REVIEW_REQUIRED).
    pub review_decision: Option<String>,
    /// Rollup of the head commit's checks (SUCCESS, FAILURE, PENDING, ...).
    pub checks_state: Option<String>,
    /// When the PR last changed on GitHub, or when we last heard of activity
    /// on it; the PR list sorts by it.
    pub gh_updated_at: Option<String>,
    /// Where the session left the PR, from the `PR status:` line the skill
    /// ends each turn with (needs-you, approved, changes-requested, ...).
    /// Written only by `on_turn_result`, never by `db_save`.
    pub session_status: Option<String>,
}

pub fn run_migrations(conn: &Connection) {
    conn.execute(
        "CREATE TABLE IF NOT EXISTS pr_reviews (
            repo TEXT NOT NULL,
            number INTEGER NOT NULL,
            title TEXT NOT NULL DEFAULT '',
            url TEXT NOT NULL DEFAULT '',
            author TEXT NOT NULL DEFAULT '',
            is_own INTEGER NOT NULL DEFAULT 0,
            is_draft INTEGER NOT NULL DEFAULT 0,
            head_sha TEXT NOT NULL DEFAULT '',
            head_ref TEXT NOT NULL DEFAULT '',
            base_ref TEXT NOT NULL DEFAULT '',
            last_reviewed_sha TEXT,
            session_id TEXT,
            worktree_path TEXT,
            state TEXT NOT NULL,
            added_manually INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (repo, number)
        )",
        [],
    )
    .expect("Failed to create pr_reviews table");
    // Added for watched PRs; errors mean the column exists already
    for sql in [
        "ALTER TABLE pr_reviews ADD COLUMN watched INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE pr_reviews ADD COLUMN review_decision TEXT",
        "ALTER TABLE pr_reviews ADD COLUMN checks_state TEXT",
        "ALTER TABLE pr_reviews ADD COLUMN gh_updated_at TEXT",
        "ALTER TABLE pr_reviews ADD COLUMN session_status TEXT",
    ] {
        let _ = conn.execute(sql, []);
    }
}

const PR_COLUMNS: &str = "repo, number, title, url, author, is_own, is_draft, head_sha, head_ref, base_ref, \
    last_reviewed_sha, session_id, worktree_path, state, added_manually, created_at, updated_at, \
    watched, review_decision, checks_state, gh_updated_at, session_status";

fn row_to_pr(r: &rusqlite::Row) -> rusqlite::Result<PrReview> {
    Ok(PrReview {
        repo: r.get(0)?,
        number: r.get(1)?,
        title: r.get(2)?,
        url: r.get(3)?,
        author: r.get(4)?,
        is_own: r.get::<_, i32>(5)? != 0,
        is_draft: r.get::<_, i32>(6)? != 0,
        head_sha: r.get(7)?,
        head_ref: r.get(8)?,
        base_ref: r.get(9)?,
        last_reviewed_sha: r.get(10)?,
        session_id: r.get(11)?,
        worktree_path: r.get(12)?,
        state: r.get(13)?,
        added_manually: r.get::<_, i32>(14)? != 0,
        created_at: r.get(15)?,
        updated_at: r.get(16)?,
        watched: r.get::<_, i32>(17)? != 0,
        review_decision: r.get(18)?,
        checks_state: r.get(19)?,
        gh_updated_at: r.get(20)?,
        session_status: r.get(21)?,
    })
}

fn db_get(repo: &str, number: i64) -> Option<PrReview> {
    let conn = DB_CONNECTION.lock();
    conn.query_row(
        &format!("SELECT {} FROM pr_reviews WHERE repo = ?1 COLLATE NOCASE AND number = ?2", PR_COLUMNS),
        params![repo, number],
        row_to_pr,
    )
    .ok()
}

pub fn db_list(include_closed: bool) -> Vec<PrReview> {
    let conn = DB_CONNECTION.lock();
    let sql = format!(
        "SELECT {} FROM pr_reviews {} ORDER BY updated_at DESC",
        PR_COLUMNS,
        if include_closed { "" } else { "WHERE state != 'closed'" }
    );
    conn.prepare(&sql)
        .and_then(|mut stmt| stmt.query_map([], row_to_pr).map(|rows| rows.filter_map(Result::ok).collect()))
        .unwrap_or_default()
}

/// The PR row that owns a session, if any.
#[allow(dead_code)]
pub fn db_find_by_session(session_id: &str) -> Option<PrReview> {
    let conn = DB_CONNECTION.lock();
    conn.query_row(
        &format!("SELECT {} FROM pr_reviews WHERE session_id = ?1", PR_COLUMNS),
        [session_id],
        row_to_pr,
    )
    .ok()
}

fn db_save(pr: &mut PrReview) -> Result<(), String> {
    pr.updated_at = chrono::Utc::now().to_rfc3339();
    let conn = DB_CONNECTION.lock();
    conn.execute(
        &format!(
            "INSERT INTO pr_reviews ({}) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22)
             ON CONFLICT(repo, number) DO UPDATE SET
               title=excluded.title, url=excluded.url, author=excluded.author, is_own=excluded.is_own,
               is_draft=excluded.is_draft, head_sha=excluded.head_sha, head_ref=excluded.head_ref,
               base_ref=excluded.base_ref, last_reviewed_sha=excluded.last_reviewed_sha,
               session_id=excluded.session_id, worktree_path=excluded.worktree_path, state=excluded.state,
               added_manually=excluded.added_manually, updated_at=excluded.updated_at,
               watched=excluded.watched, review_decision=excluded.review_decision,
               checks_state=excluded.checks_state, gh_updated_at=excluded.gh_updated_at",
            PR_COLUMNS
        ),
        params![
            pr.repo,
            pr.number,
            pr.title,
            pr.url,
            pr.author,
            pr.is_own as i32,
            pr.is_draft as i32,
            pr.head_sha,
            pr.head_ref,
            pr.base_ref,
            pr.last_reviewed_sha,
            pr.session_id,
            pr.worktree_path,
            pr.state,
            pr.added_manually as i32,
            pr.created_at,
            pr.updated_at,
            pr.watched as i32,
            pr.review_decision,
            pr.checks_state,
            pr.gh_updated_at,
            pr.session_status,
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// The status token from the last `PR status: <token>` line of a turn's
/// final text, lowercased (`needs-you`, `approved`, ...).
fn parse_status_line(text: &str) -> Option<String> {
    text.lines().rev().find_map(|line| {
        let l = line.trim().trim_matches(|c: char| c == '*' || c == '_' || c == '`').trim();
        let lower = l.to_lowercase();
        let rest = lower.strip_prefix("pr status")?;
        let rest = rest.trim_start_matches(|c: char| c == ':' || c == '*' || c == ' ');
        let token: String = rest
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == ' ')
            .collect::<String>()
            .trim()
            .replace(' ', "-");
        (!token.is_empty()).then_some(token)
    })
}

/// A turn ended in some session: if it's a PR session, record the status
/// its final message reports. Called for every session's results.
pub fn on_turn_result(session_id: &str, result_text: &str) {
    let Some(status) = parse_status_line(result_text) else { return };
    let changed = {
        let conn = DB_CONNECTION.lock();
        conn.execute(
            "UPDATE pr_reviews SET session_status = ?1 WHERE session_id = ?2",
            params![status, session_id],
        )
        .unwrap_or(0)
    };
    if changed > 0 {
        notify_changed();
    }
}

fn notify_changed() {
    if let Some(app) = APP_HANDLE.lock().clone() {
        let _ = app.emit("pr-reviews-changed", ());
    }
}

// ---------------------------------------------------------------------------
// gh / git
// ---------------------------------------------------------------------------

/// GUI-launched apps get a bare PATH; make sure Homebrew's gh and friends resolve.
fn tool_path() -> String {
    let current = std::env::var("PATH").unwrap_or_default();
    format!("/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:{}", current)
}

fn run(program: &str, args: &[&str], cwd: Option<&Path>, gh_token: Option<&str>) -> Result<String, String> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .env("PATH", tool_path())
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GH_PROMPT_DISABLED", "1")
        .env("NO_COLOR", "1");
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    if let Some(token) = gh_token {
        cmd.env("GH_TOKEN", token);
    }
    let out = cmd.output().map_err(|e| format!("{} failed to start: {}", program, e))?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).to_string())
    } else {
        let err = String::from_utf8_lossy(&out.stderr);
        Err(format!("{} {}: {}", program, args.first().unwrap_or(&""), err.trim()))
    }
}

fn gh(args: &[&str], token: Option<&str>) -> Result<String, String> {
    let bin = ["/opt/homebrew/bin/gh", "/usr/local/bin/gh"]
        .into_iter()
        .find(|p| Path::new(p).exists())
        .unwrap_or("gh");
    run(bin, args, None, token)
}

fn git(args: &[&str], cwd: &Path) -> Result<String, String> {
    run("git", args, Some(cwd), None)
}

static TOKEN_CACHE: Lazy<Mutex<HashMap<String, (String, std::time::Instant)>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

/// Token for the account configured for this repo's owner, so every gh call
/// (ours and the session's) acts as that account whatever `gh auth switch`
/// last chose. None: no account configured, gh uses its active one.
fn token_for(cfg: &PrReviewConfig, repo: &str) -> Option<String> {
    let owner = repo.split('/').next()?.to_lowercase();
    let account = cfg.accounts.iter().find(|(o, _)| o.to_lowercase() == owner)?.1.clone();
    if let Some((tok, at)) = TOKEN_CACHE.lock().get(&account) {
        if at.elapsed() < std::time::Duration::from_secs(600) {
            return Some(tok.clone());
        }
    }
    match gh(&["auth", "token", "--user", &account], None) {
        Ok(tok) => {
            let tok = tok.trim().to_string();
            TOKEN_CACHE.lock().insert(account, (tok.clone(), std::time::Instant::now()));
            Some(tok)
        }
        Err(e) => {
            eprintln!("[pr] no gh token for {}: {}", account, e);
            None
        }
    }
}

/// The login we act as for this repo: the configured account, else gh's active one.
fn login_for(cfg: &PrReviewConfig, repo: &str) -> Option<String> {
    let owner = repo.split('/').next().unwrap_or("").to_lowercase();
    if let Some((_, acct)) = cfg.accounts.iter().find(|(o, _)| o.to_lowercase() == owner) {
        return Some(acct.clone());
    }
    static ACTIVE: Lazy<Mutex<Option<String>>> = Lazy::new(|| Mutex::new(None));
    if let Some(l) = ACTIVE.lock().clone() {
        return Some(l);
    }
    let login = gh(&["api", "user", "-q", ".login"], None).ok()?.trim().to_string();
    *ACTIVE.lock() = Some(login.clone());
    Some(login)
}

/// `app/dependabot`, `dependabot[bot]` and `Dependabot` all compare equal.
fn normalize_login(login: &str) -> String {
    let l = login.trim().to_lowercase();
    let l = l.strip_prefix("app/").unwrap_or(&l);
    l.strip_suffix("[bot]").unwrap_or(l).to_string()
}

pub fn is_own_login(cfg: &PrReviewConfig, repo: &str, login: &str) -> bool {
    login_for(cfg, repo).is_some_and(|me| normalize_login(&me) == normalize_login(login))
}

/// What gh reports about a PR.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GhPr {
    pub number: i64,
    pub title: String,
    pub url: String,
    pub author: GhAuthor,
    pub is_draft: bool,
    pub head_ref_oid: String,
    pub head_ref_name: String,
    pub base_ref_name: String,
    #[serde(default)]
    pub state: String,
    /// When the PR last changed on GitHub (ISO 8601).
    #[serde(default)]
    pub updated_at: String,
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct GhAuthor {
    #[serde(default)]
    pub login: String,
}

const GH_PR_FIELDS: &str = "number,title,url,author,isDraft,headRefOid,headRefName,baseRefName,state,updatedAt";

fn fetch_pr(cfg: &PrReviewConfig, repo: &str, number: i64) -> Result<GhPr, String> {
    let token = token_for(cfg, repo);
    let n = number.to_string();
    let out = gh(&["pr", "view", &n, "-R", repo, "--json", GH_PR_FIELDS], token.as_deref())?;
    serde_json::from_str(&out).map_err(|e| format!("gh pr view {}#{}: {}", repo, number, e))
}

fn list_open_prs(cfg: &PrReviewConfig, repo: &str) -> Result<Vec<GhPr>, String> {
    let token = token_for(cfg, repo);
    let out = gh(
        &["pr", "list", "-R", repo, "--state", "open", "--limit", "200", "--json", GH_PR_FIELDS],
        token.as_deref(),
    )?;
    serde_json::from_str(&out).map_err(|e| format!("gh pr list {}: {}", repo, e))
}

/// `https://github.com/o/r/pull/12`, `o/r#12` or `o/r/pull/12` → (`o/r`, 12)
pub fn parse_pr_ref(input: &str) -> Option<(String, i64)> {
    let s = input.trim().trim_end_matches('/');
    let s = s
        .strip_prefix("https://github.com/")
        .or_else(|| s.strip_prefix("http://github.com/"))
        .or_else(|| s.strip_prefix("github.com/"))
        .unwrap_or(s);
    let (repo, num) = if let Some((repo, rest)) = s.split_once("/pull/") {
        (repo.to_string(), rest.split(['/', '#', '?']).next()?.to_string())
    } else {
        let (repo, num) = s.split_once('#')?;
        (repo.to_string(), num.to_string())
    };
    if repo.split('/').count() != 2 {
        return None;
    }
    Some((repo, num.parse().ok()?))
}

// ---------------------------------------------------------------------------
// Worktrees
// ---------------------------------------------------------------------------

fn clone_root(cfg: &PrReviewConfig, repo: &str) -> PathBuf {
    let owner = repo.split('/').next().unwrap_or("").to_lowercase();
    let root = cfg
        .clone_roots
        .iter()
        .find(|(o, _)| o.to_lowercase() == owner)
        .map(|(_, d)| d.clone())
        .unwrap_or_else(|| cfg.default_clone_root.clone());
    PathBuf::from(shellexpand::tilde(&root).to_string())
}

fn repo_name(repo: &str) -> &str {
    repo.rsplit('/').next().unwrap_or(repo)
}

/// A clone to hang the worktree off: the user's own clone at `<root>/<name>`
/// when its origin is this repo (only `git fetch` and `git worktree add` touch
/// it, never its checkout), else a dedicated clone under `.pr-reviews/_repos`.
fn ensure_clone(cfg: &PrReviewConfig, repo: &str) -> Result<PathBuf, String> {
    let root = clone_root(cfg, repo);
    let name = repo_name(repo);
    let own = root.join(name);
    if own.join(".git").exists() {
        if let Ok(url) = git(&["remote", "get-url", "origin"], &own) {
            let url = url.trim().to_lowercase();
            let want = repo.to_lowercase();
            if url.ends_with(&format!("/{}", want))
                || url.ends_with(&format!(":{}", want))
                || url.ends_with(&format!("/{}.git", want))
                || url.ends_with(&format!(":{}.git", want))
            {
                return Ok(own);
            }
        }
    }
    let dedicated = root.join(".pr-reviews").join("_repos").join(name);
    if !dedicated.join(".git").exists() {
        std::fs::create_dir_all(dedicated.parent().unwrap()).map_err(|e| e.to_string())?;
        let token = token_for(cfg, repo);
        let dest = dedicated.to_string_lossy().to_string();
        gh(&["repo", "clone", repo, &dest, "--", "--no-checkout"], token.as_deref())?;
    }
    Ok(dedicated)
}

fn worktree_dir(cfg: &PrReviewConfig, repo: &str, number: i64) -> PathBuf {
    clone_root(cfg, repo)
        .join(".pr-reviews")
        .join(format!("{}-{}", repo_name(repo), number))
}

/// Fetch the PR head and put a detached worktree on it (creating it, or moving
/// an existing one). Detached on purpose: nothing in it can push to the branch.
fn ensure_worktree(cfg: &PrReviewConfig, repo: &str, number: i64, sha: &str) -> Result<PathBuf, String> {
    let clone = ensure_clone(cfg, repo)?;
    let refspec = format!("+refs/pull/{}/head:refs/pr-review/{}", number, number);
    // GH_TOKEN for the owner's account: git's credential helper is `gh auth
    // git-credential`, which otherwise answers with gh's active account (often
    // the personal one, which can't see the org's private repos).
    let token = token_for(cfg, repo);
    run("git", &["fetch", "--quiet", "origin", &refspec], Some(&clone), token.as_deref())?;
    let wt = worktree_dir(cfg, repo, number);
    if wt.join(".git").exists() {
        git(&["checkout", "--quiet", "--detach", sha], &wt)?;
    } else {
        std::fs::create_dir_all(wt.parent().unwrap()).map_err(|e| e.to_string())?;
        let _ = git(&["worktree", "prune"], &clone);
        let dest = wt.to_string_lossy().to_string();
        git(&["worktree", "add", "--quiet", "--detach", &dest, sha], &clone)?;
    }
    Ok(wt)
}

fn remove_worktree(cfg: &PrReviewConfig, repo: &str, number: i64, path: &str) {
    let wt = PathBuf::from(path);
    if !wt.exists() {
        return;
    }
    match ensure_clone(cfg, repo) {
        Ok(clone) => {
            if let Err(e) = git(&["worktree", "remove", "--force", path], &clone) {
                eprintln!("[pr] worktree remove {}: {}", path, e);
            }
            let _ = git(&["update-ref", "-d", &format!("refs/pr-review/{}", number)], &clone);
        }
        Err(e) => eprintln!("[pr] no clone to remove worktree {} from: {}", path, e),
    }
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

fn ensure_folder() -> Result<String, String> {
    let folders = load_folders()?;
    if let Some(f) = folders.iter().find(|f| f.name == PR_FOLDER_NAME) {
        return Ok(f.id.clone());
    }
    let id = generate_token();
    let sort_order = folders.iter().map(|f| f.sort_order).max().unwrap_or(0) + 1;
    save_folder(FolderData { id: id.clone(), name: PR_FOLDER_NAME.to_string(), sort_order, collapsed: true })?;
    Ok(id)
}

fn session_name(pr: &PrReview) -> String {
    let name = repo_name(&pr.repo);
    let short = name.strip_prefix("solutions-").unwrap_or(name);
    format!("{}#{} {}", short, pr.number, pr.title)
}

/// The session for this PR: the recorded one if it still exists, else a new
/// one in the "PR Reviews" folder, working in the worktree, on the default model.
fn ensure_session(pr: &PrReview, worktree: &Path) -> Result<(String, bool), String> {
    if let Some(id) = &pr.session_id {
        if load_sessions()?.iter().any(|s| &s.id == id) {
            return Ok((id.clone(), false));
        }
    }
    let id = generate_token();
    let folder_id = ensure_folder()?;
    let min_sort_order = load_sessions()
        .map(|sessions| sessions.iter().map(|s| s.sort_order).min().unwrap_or(0))
        .unwrap_or(0);
    let session = SessionData {
        id: id.clone(),
        name: session_name(pr),
        agent_type: "claude-json".to_string(),
        command: default_model_claude_command(),
        working_dir: worktree.to_string_lossy().to_string(),
        created_at: chrono::Utc::now().to_rfc3339(),
        claude_session_id: None,
        sort_order: min_sort_order - 1,
        folder_id: Some(folder_id),
        env_vars: None,
        context_tokens: None,
        cache_expires_at: None,
        cache_ttl_secs: None,
        keepalive_until: None,
        ai_title: None,
        later: None,
    };
    save_session(session.clone())?;
    if let Some(app) = APP_HANDLE.lock().clone() {
        let _ = app.emit(
            "remote-session-created",
            serde_json::json!({
                "session": {
                    "id": session.id,
                    "name": session.name,
                    "agent_type": session.agent_type,
                    "working_dir": session.working_dir,
                },
                "quiet": true,
            }),
        );
    }
    Ok((id, true))
}

fn is_running(session_id: &str) -> bool {
    JSON_PROCESSES.lock().contains_key(session_id)
}

/// Start the session's process if it isn't running. GH_TOKEN goes in at spawn
/// time only; it is never written to the session row.
fn ensure_running(cfg: &PrReviewConfig, pr: &PrReview, session_id: &str, worktree: &Path) -> Result<(), String> {
    if is_running(session_id) {
        return Ok(());
    }
    let app = APP_HANDLE.lock().clone().ok_or("App not initialized")?;
    let session = load_sessions()?
        .into_iter()
        .find(|s| s.id == session_id)
        .ok_or("PR session vanished")?;
    let env = token_for(cfg, &pr.repo).map(|t| serde_json::json!({ "GH_TOKEN": t }).to_string());
    let resume = session.claude_session_id.is_some();
    spawn_json_process(
        app.clone(),
        session_id.to_string(),
        session.command,
        Some(worktree.to_string_lossy().to_string()),
        session.claude_session_id,
        Some(resume),
        env,
    )?;
    let _ = app.emit("pr-session-started", session_id);
    // Same settle time the Teams webhook gives a fresh process before writing
    std::thread::sleep(std::time::Duration::from_secs(2));
    Ok(())
}

/// A session's env vars for a process start from outside this module: a PR
/// session also gets GH_TOKEN for its owner's account, as `ensure_running` gives it.
pub fn session_env(session_id: &str, env_vars: Option<String>) -> Option<String> {
    let Some(pr) = db_find_by_session(session_id) else { return env_vars };
    let Some(token) = token_for(&load_config(), &pr.repo) else { return env_vars };
    let mut env: serde_json::Map<String, serde_json::Value> = env_vars
        .as_deref()
        .and_then(|e| serde_json::from_str(e).ok())
        .unwrap_or_default();
    env.insert("GH_TOKEN".into(), serde_json::json!(token));
    Some(serde_json::Value::Object(env).to_string())
}

fn send_to_session(session_id: &str, text: &str) -> Result<(), String> {
    let msg = serde_json::json!({
        "type": "user",
        "message": { "role": "user", "content": text }
    })
    .to_string()
        + "\n";
    write_to_process(session_id.to_string(), msg)
}

/// `started_by_event`: a watched PR whose session an event started is babysat;
/// one James starts by hand gets a self-review first.
fn context_block(cfg: &PrReviewConfig, pr: &PrReview, worktree: &Path, started_by_event: bool) -> String {
    let account = login_for(cfg, &pr.repo).unwrap_or_else(|| "(gh active account)".into());
    format!(
        "PR: {url}\nRepo: {repo}\nNumber: {num}\nTitle: {title}\nAuthor: {author}\nMode: {mode}\nDraft: {draft}\n\
         Base: {base}\nHead: {head_ref} @ {sha}\nWorktree: {wt} (detached at head; read-only for review)\n\
         GitHub account: {account} (GH_TOKEN is set for it)",
        url = pr.url,
        repo = pr.repo,
        num = pr.number,
        title = pr.title,
        author = pr.author,
        mode = if pr.watched && started_by_event {
            "watching (James's own PR in a repo he doesn't own: he's waiting on its reviewers)"
        } else if pr.watched {
            "self-review, then watching (James's own PR in a repo he doesn't own; he started this session by hand)"
        } else if pr.is_own {
            "self-review (James's own PR)"
        } else {
            "review"
        },
        draft = if pr.is_draft { "yes" } else { "no" },
        base = pr.base_ref,
        head_ref = pr.head_ref,
        sha = pr.head_sha,
        wt = worktree.display(),
        account = account,
    )
}

/// PRs being set up right now, so Sync and the webhook can't both start one.
static IN_FLIGHT: Lazy<Mutex<HashSet<String>>> = Lazy::new(|| Mutex::new(HashSet::new()));

struct InFlight(String);
impl InFlight {
    fn take(repo: &str, number: i64) -> Option<Self> {
        let key = format!("{}#{}", repo.to_lowercase(), number);
        IN_FLIGHT.lock().insert(key.clone()).then(|| InFlight(key))
    }
}
impl Drop for InFlight {
    fn drop(&mut self) {
        IN_FLIGHT.lock().remove(&self.0);
    }
}

/// Worktree + session + `/pr-review`. Safe to call again on an active PR: it
/// reuses what exists and only sends the opening message for a new session.
fn start_review(cfg: &PrReviewConfig, pr: PrReview) -> Result<PrReview, String> {
    start_review_with(cfg, pr, None)
}

/// `start_review`, with `extra` appended to the opening message (a watched PR
/// starts its session because of an event, and that event is the news).
fn start_review_with(cfg: &PrReviewConfig, mut pr: PrReview, extra: Option<&str>) -> Result<PrReview, String> {
    let _guard = InFlight::take(&pr.repo, pr.number).ok_or("already being set up")?;
    let wt = ensure_worktree(cfg, &pr.repo, pr.number, &pr.head_sha)?;
    let (session_id, created) = ensure_session(&pr, &wt)?;
    pr.session_id = Some(session_id.clone());
    pr.worktree_path = Some(wt.to_string_lossy().to_string());
    pr.state = "active".into();
    db_save(&mut pr)?;
    notify_changed();

    let was_running = is_running(&session_id);
    ensure_running(cfg, &pr, &session_id, &wt)?;
    if created || pr.last_reviewed_sha.is_none() {
        let mut msg = format!("/pr-review\n\n{}", context_block(cfg, &pr, &wt, extra.is_some()));
        if let Some(extra) = extra {
            msg.push_str("\n\n");
            msg.push_str(extra);
        }
        send_to_session(&session_id, &msg)?;
        pr.last_reviewed_sha = Some(pr.head_sha.clone());
        db_save(&mut pr)?;
    } else if let Some(extra) = extra {
        send_to_session(&session_id, extra)?;
    } else if !was_running {
        // Resumed an existing conversation (e.g. after a restart): no new message
        println!("[pr] resumed session for {}#{}", pr.repo, pr.number);
    }
    notify_changed();
    Ok(pr)
}

/// New commits on an active PR: move the worktree, then tell the session.
fn on_push(cfg: &PrReviewConfig, mut pr: PrReview, new_sha: &str) -> Result<PrReview, String> {
    let old = pr.head_sha.clone();
    pr.head_sha = new_sha.to_string();
    db_save(&mut pr)?;
    if pr.state != "active" {
        return Ok(pr);
    }
    let Some(session_id) = pr.session_id.clone() else { return Ok(pr) };
    let wt = ensure_worktree(cfg, &pr.repo, pr.number, new_sha)?;
    ensure_running(cfg, &pr, &session_id, &wt)?;
    let since = pr.last_reviewed_sha.clone().unwrap_or(old.clone());
    send_to_session(
        &session_id,
        &format!(
            "[PR event] New push to {}#{}: head is now {} (was {}; last reviewed {}). The worktree is checked out at the new head.",
            pr.repo, pr.number, new_sha, old, since
        ),
    )?;
    pr.last_reviewed_sha = Some(new_sha.to_string());
    db_save(&mut pr)?;
    notify_changed();
    Ok(pr)
}

/// Stop the PR's session, remove its worktree and mark it `state`.
fn teardown(cfg: &PrReviewConfig, mut pr: PrReview, state: &str) -> Result<PrReview, String> {
    if let Some(session_id) = pr.session_id.take() {
        // The main window owns closing a session (recently-closed, UI teardown)
        if let Some(app) = APP_HANDLE.lock().clone() {
            let _ = app.emit("pr-session-close", serde_json::json!({ "session_id": session_id }));
        }
    }
    if let Some(path) = pr.worktree_path.take() {
        let (cfg, repo, n) = (cfg.clone(), pr.repo.clone(), pr.number);
        // Give the frontend a moment to stop the process that's sitting in it
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(3));
            remove_worktree(&cfg, &repo, n, &path);
        });
    }
    pr.state = state.to_string();
    pr.last_reviewed_sha = None;
    db_save(&mut pr)?;
    notify_changed();
    Ok(pr)
}

// ---------------------------------------------------------------------------
// Admission
// ---------------------------------------------------------------------------

fn is_owned(cfg: &PrReviewConfig, repo: &str) -> bool {
    cfg.owned_repos.iter().any(|r| r.eq_ignore_ascii_case(repo))
}

/// Why a PR isn't admitted automatically, or None if it is.
fn skip_reason(cfg: &PrReviewConfig, repo: &str, gh: &GhPr, is_own: bool) -> Option<&'static str> {
    if !is_owned(cfg, repo) {
        return Some("repo not owned");
    }
    let author = normalize_login(&gh.author.login);
    if cfg.ignored_authors.iter().any(|a| normalize_login(a) == author) {
        return Some("ignored author");
    }
    if gh.is_draft && !is_own {
        return Some("draft");
    }
    None
}

fn record_from(cfg: &PrReviewConfig, repo: &str, gh: &GhPr, existing: Option<PrReview>) -> PrReview {
    let now = chrono::Utc::now().to_rfc3339();
    let is_own = is_own_login(cfg, repo, &gh.author.login);
    let mut pr = existing.unwrap_or(PrReview {
        repo: repo.to_string(),
        number: gh.number,
        title: String::new(),
        url: String::new(),
        author: String::new(),
        is_own,
        is_draft: false,
        head_sha: gh.head_ref_oid.clone(),
        head_ref: String::new(),
        base_ref: String::new(),
        last_reviewed_sha: None,
        session_id: None,
        worktree_path: None,
        state: "new".into(),
        added_manually: false,
        created_at: now,
        updated_at: String::new(),
        watched: false,
        review_decision: None,
        checks_state: None,
        gh_updated_at: None,
        session_status: None,
    });
    pr.title = gh.title.clone();
    pr.url = gh.url.clone();
    pr.author = gh.author.login.clone();
    pr.is_own = is_own;
    pr.is_draft = gh.is_draft;
    pr.head_ref = gh.head_ref_name.clone();
    pr.base_ref = gh.base_ref_name.clone();
    if !gh.updated_at.is_empty() {
        pr.gh_updated_at = Some(gh.updated_at.clone());
    }
    pr
}

/// Bring one open PR up to date. Admits it if eligible (or `manual`), starts
/// the review if `start`, and routes a moved head to its session.
/// Returns None when the PR is skipped.
fn upsert_open_pr(cfg: &PrReviewConfig, repo: &str, gh: &GhPr, manual: bool, start: bool) -> Result<Option<PrReview>, String> {
    let existing = db_get(repo, gh.number);
    // Keep the repo's canonical casing from the first record
    let repo = existing.as_ref().map(|p| p.repo.clone()).unwrap_or_else(|| repo.to_string());
    match existing {
        Some(pr) if pr.state == "ignored" && !manual => Ok(None),
        Some(pr) if pr.state == "new" || pr.state == "active" => {
            let head_moved = pr.head_sha != gh.head_ref_oid;
            let mut pr = record_from(cfg, &repo, gh, Some(pr));
            db_save(&mut pr)?;
            if head_moved {
                pr = on_push(cfg, pr, &gh.head_ref_oid)?;
            }
            if start && pr.state == "new" {
                pr = start_review(cfg, pr)?;
            }
            Ok(Some(pr))
        }
        existing => {
            // New, closed-and-reopened, or a manual add of an ignored PR
            let is_own = is_own_login(cfg, &repo, &gh.author.login);
            if !manual && skip_reason(cfg, &repo, gh, is_own).is_some() {
                return Ok(None);
            }
            let mut pr = record_from(cfg, &repo, gh, existing);
            pr.head_sha = gh.head_ref_oid.clone();
            pr.state = "new".into();
            pr.last_reviewed_sha = None;
            pr.added_manually = pr.added_manually || manual;
            db_save(&mut pr)?;
            notify_changed();
            if start {
                pr = start_review(cfg, pr)?;
            }
            Ok(Some(pr))
        }
    }
}

// ---------------------------------------------------------------------------
// Operations (called from Tauri commands and the local HTTP API)
// ---------------------------------------------------------------------------

#[derive(Debug, Default, Serialize)]
pub struct SyncReport {
    pub repos_checked: usize,
    pub open_prs: usize,
    pub admitted: Vec<String>,
    pub closed: Vec<String>,
    pub errors: Vec<String>,
}

/// List open PRs in every owned repo; admit the eligible ones (starting their
/// review only when `start`), and close tracked PRs that are no longer open.
pub fn sync(start: bool) -> SyncReport {
    let cfg = load_config();
    let mut report = SyncReport::default();

    let listed: Vec<(String, Result<Vec<GhPr>, String>)> = std::thread::scope(|s| {
        let handles: Vec<_> = cfg
            .owned_repos
            .iter()
            .map(|repo| {
                let cfg = &cfg;
                s.spawn(move || (repo.clone(), list_open_prs(cfg, repo)))
            })
            .collect();
        handles.into_iter().filter_map(|h| h.join().ok()).collect()
    });

    let mut open: HashSet<(String, i64)> = HashSet::new();
    let mut listed_repos: HashSet<String> = HashSet::new();
    for (repo, result) in listed {
        match result {
            Ok(prs) => {
                report.repos_checked += 1;
                listed_repos.insert(repo.to_lowercase());
                for gh in prs {
                    report.open_prs += 1;
                    open.insert((repo.to_lowercase(), gh.number));
                    let was_tracked = db_get(&repo, gh.number).is_some_and(|p| p.state == "new" || p.state == "active");
                    match upsert_open_pr(&cfg, &repo, &gh, false, start) {
                        Ok(Some(_)) if !was_tracked => report.admitted.push(format!("{}#{}", repo, gh.number)),
                        Ok(_) => {}
                        Err(e) => report.errors.push(format!("{}#{}: {}", repo, gh.number, e)),
                    }
                }
            }
            Err(e) => report.errors.push(e),
        }
    }

    // Anything we track that is no longer open has been merged or closed
    for pr in db_list(false).into_iter().filter(|p| (p.state == "new" || p.state == "active") && !p.watched) {
        let key = (pr.repo.to_lowercase(), pr.number);
        let still_open = if listed_repos.contains(&key.0) {
            open.contains(&key)
        } else {
            // Manually added from a repo we don't list: ask about it directly
            match fetch_pr(&cfg, &pr.repo, pr.number) {
                Ok(gh) if gh.state == "OPEN" => {
                    if let Err(e) = upsert_open_pr(&cfg, &pr.repo.clone(), &gh, true, false) {
                        report.errors.push(format!("{}#{}: {}", pr.repo, pr.number, e));
                    }
                    true
                }
                Ok(_) => false,
                Err(e) => {
                    report.errors.push(e);
                    true
                }
            }
        };
        if !still_open {
            let label = format!("{}#{}", pr.repo, pr.number);
            match teardown(&cfg, pr, "closed") {
                Ok(_) => report.closed.push(label),
                Err(e) => report.errors.push(format!("{}: {}", label, e)),
            }
        }
    }
    if cfg.watch.enabled {
        match watch_search(&cfg) {
            Ok(w) => {
                report.admitted.extend(w.added);
                report.closed.extend(w.closed);
                report.errors.extend(w.errors);
            }
            Err(e) => report.errors.push(format!("watch: {}", e)),
        }
    }
    notify_changed();
    report
}

/// Add any PR by URL or `owner/repo#n` and start reviewing it.
pub fn add(input: &str) -> Result<PrReview, String> {
    let (repo, number) = parse_pr_ref(input).ok_or_else(|| format!("Not a PR link: {}", input))?;
    let cfg = load_config();
    let gh = fetch_pr(&cfg, &repo, number)?;
    if gh.state != "OPEN" {
        return Err(format!("{}#{} is {}", repo, number, gh.state.to_lowercase()));
    }
    upsert_open_pr(&cfg, &repo, &gh, true, true)?.ok_or_else(|| "PR was skipped".to_string())
}

/// Start (or resume) the review of a tracked PR.
pub fn start(repo: &str, number: i64) -> Result<PrReview, String> {
    let cfg = load_config();
    let pr = db_get(repo, number).ok_or("PR is not tracked")?;
    if pr.state == "closed" || pr.state == "ignored" {
        return Err(format!("PR is {}", pr.state));
    }
    // Refresh first so the review starts at the current head
    let gh = fetch_pr(&cfg, &pr.repo, number)?;
    let mut pr = record_from(&cfg, &pr.repo.clone(), &gh, Some(pr));
    pr.head_sha = gh.head_ref_oid.clone();
    db_save(&mut pr)?;
    start_review(&cfg, pr)
}

pub fn set_ignored(repo: &str, number: i64, ignored: bool) -> Result<PrReview, String> {
    let cfg = load_config();
    let pr = db_get(repo, number).ok_or("PR is not tracked")?;
    if ignored {
        teardown(&cfg, pr, "ignored")
    } else {
        let mut pr = pr;
        pr.state = "new".into();
        db_save(&mut pr)?;
        notify_changed();
        Ok(pr)
    }
}

// ---------------------------------------------------------------------------
// GitHub webhook: POST /api/webhook/github
// ---------------------------------------------------------------------------
//
// Public route (GitHub reaches it through agent.billinger.me → haproxy →
// :3847), so it authenticates every delivery by its HMAC signature and fails
// closed when no secret is configured. It answers at once and does the work on
// a blocking thread: GitHub gives up after 10 seconds.

/// Recent delivery ids: GitHub redelivers on timeouts and by hand.
static SEEN_DELIVERIES: Lazy<Mutex<std::collections::VecDeque<String>>> =
    Lazy::new(|| Mutex::new(std::collections::VecDeque::new()));

fn verify_signature(secret: &str, body: &[u8], header: &str) -> bool {
    use hmac::{Hmac, Mac};
    let Some(hex_sig) = header.strip_prefix("sha256=") else { return false };
    let Ok(expected) = hex::decode(hex_sig.trim()) else { return false };
    let Ok(mut mac) = Hmac::<sha2::Sha256>::new_from_slice(secret.as_bytes()) else { return false };
    mac.update(body);
    mac.verify_slice(&expected).is_ok()
}

pub async fn api_webhook_github(headers: axum::http::HeaderMap, body: axum::body::Bytes) -> axum::response::Response {
    let header = |name: &str| headers.get(name).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    let cfg = load_config();
    let Some(secret) = cfg.webhook_secret.clone().filter(|s| !s.is_empty()) else {
        eprintln!("[pr-webhook] Rejected: no webhook_secret in pr-reviews.json");
        return (StatusCode::SERVICE_UNAVAILABLE, "webhook secret not configured").into_response();
    };
    if !verify_signature(&secret, &body, &header("x-hub-signature-256")) {
        eprintln!("[pr-webhook] Rejected: bad signature");
        return (StatusCode::UNAUTHORIZED, "bad signature").into_response();
    }
    let event = header("x-github-event");
    let delivery = header("x-github-delivery");
    if !delivery.is_empty() {
        let mut seen = SEEN_DELIVERIES.lock();
        if seen.contains(&delivery) {
            return (StatusCode::OK, "duplicate").into_response();
        }
        seen.push_back(delivery.clone());
        if seen.len() > 1000 {
            seen.pop_front();
        }
    }
    if event == "ping" {
        return (StatusCode::OK, "pong").into_response();
    }
    let payload: serde_json::Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(e) => return (StatusCode::BAD_REQUEST, format!("bad json: {}", e)).into_response(),
    };
    tokio::task::spawn_blocking(move || {
        if let Err(e) = handle_event(&event, &payload) {
            eprintln!("[pr-webhook] {} {}: {}", event, delivery, e);
        }
    });
    (StatusCode::ACCEPTED, "queued").into_response()
}

/// A webhook `pull_request` object in the shape `gh` reports.
fn gh_pr_from_webhook(pr: &serde_json::Value) -> Option<GhPr> {
    let s = |p: &str| pr.pointer(p).and_then(|v| v.as_str()).unwrap_or("").to_string();
    Some(GhPr {
        number: pr.get("number")?.as_i64()?,
        title: s("/title"),
        url: s("/html_url"),
        author: GhAuthor { login: s("/user/login") },
        is_draft: pr.get("draft").and_then(|v| v.as_bool()).unwrap_or(false),
        head_ref_oid: s("/head/sha"),
        head_ref_name: s("/head/ref"),
        base_ref_name: s("/base/ref"),
        state: if pr.get("merged").and_then(|v| v.as_bool()).unwrap_or(false) { "MERGED".into() } else { s("/state").to_uppercase() },
        updated_at: s("/updated_at"),
    })
}

/// Comments and reviews by us (the session itself, or James acting on
/// GitHub) and by bots aren't news to the session.
fn skip_actor(cfg: &PrReviewConfig, repo: &str, user: &serde_json::Value) -> bool {
    let login = user.get("login").and_then(|v| v.as_str()).unwrap_or("");
    let is_bot = user.get("type").and_then(|v| v.as_str()) == Some("Bot");
    is_bot || is_own_login(cfg, repo, login)
        || cfg.ignored_authors.iter().any(|a| normalize_login(a) == normalize_login(login))
}

fn handle_event(event: &str, payload: &serde_json::Value) -> Result<(), String> {
    let cfg = load_config();
    let repo = payload.pointer("/repository/full_name").and_then(|v| v.as_str()).ok_or("no repository")?.to_string();
    let action = payload.get("action").and_then(|v| v.as_str()).unwrap_or("");
    let str_at = |v: &serde_json::Value, p: &str| v.pointer(p).and_then(|x| x.as_str()).unwrap_or("").to_string();

    match event {
        "pull_request" => {
            let gh = gh_pr_from_webhook(payload.get("pull_request").ok_or("no pull_request")?).ok_or("bad pull_request")?;
            println!("[pr-webhook] {}#{} {}", repo, gh.number, action);
            if action == "closed" {
                if let Some(pr) = db_get(&repo, gh.number).filter(|p| p.state == "new" || p.state == "active") {
                    teardown(&cfg, pr, "closed")?;
                }
                return Ok(());
            }
            if gh.state != "OPEN" {
                return Ok(());
            }
            // Opened / ready / reopened admit (and start) an eligible PR;
            // synchronize moves the worktree and tells the session; the rest
            // refresh title and draft state. A review requested of James by
            // name admits a draft too (the author wants eyes on it now).
            let asked = action == "review_requested"
                && is_own_login(&cfg, &repo, &str_at(payload, "/requested_reviewer/login"))
                && !db_get(&repo, gh.number).is_some_and(|p| p.state == "ignored")
                && skip_reason(&cfg, &repo, &gh, false) == Some("draft");
            upsert_open_pr(&cfg, &repo, &gh, asked, true)?;
            Ok(())
        }
        "pull_request_review" if action == "submitted" => {
            let number = payload.pointer("/pull_request/number").and_then(|v| v.as_i64()).ok_or("no number")?;
            let review = payload.get("review").ok_or("no review")?;
            if skip_actor(&cfg, &repo, review.get("user").unwrap_or(&serde_json::Value::Null)) {
                return Ok(());
            }
            let state = str_at(review, "/state").replace('_', " ");
            let body = str_at(review, "/body");
            queue_event(&repo, number, format!(
                "{} submitted a review: {}{}\n{}",
                str_at(review, "/user/login"),
                state,
                if body.trim().is_empty() { String::new() } else { format!("\n{}", body.trim()) },
                str_at(review, "/html_url"),
            ));
            Ok(())
        }
        "pull_request_review_comment" if action == "created" => {
            let number = payload.pointer("/pull_request/number").and_then(|v| v.as_i64()).ok_or("no number")?;
            let c = payload.get("comment").ok_or("no comment")?;
            if skip_actor(&cfg, &repo, c.get("user").unwrap_or(&serde_json::Value::Null)) {
                return Ok(());
            }
            let line = c.get("line").and_then(|v| v.as_i64()).or_else(|| c.get("original_line").and_then(|v| v.as_i64()));
            let reply = c.get("in_reply_to_id").and_then(|v| v.as_i64()).map(|id| format!(" (reply in thread of comment {})", id)).unwrap_or_default();
            queue_event(&repo, number, format!(
                "{} commented on {}{}{}:\n{}\n{} (comment id {})",
                str_at(c, "/user/login"),
                str_at(c, "/path"),
                line.map(|l| format!(":{}", l)).unwrap_or_default(),
                reply,
                str_at(c, "/body").trim(),
                str_at(c, "/html_url"),
                c.get("id").and_then(|v| v.as_i64()).unwrap_or(0),
            ));
            Ok(())
        }
        "issue_comment" if action == "created" => {
            // Issue comments fire for issues too; only PRs carry `issue.pull_request`
            if payload.pointer("/issue/pull_request").is_none() {
                return Ok(());
            }
            let number = payload.pointer("/issue/number").and_then(|v| v.as_i64()).ok_or("no number")?;
            let c = payload.get("comment").ok_or("no comment")?;
            if skip_actor(&cfg, &repo, c.get("user").unwrap_or(&serde_json::Value::Null)) {
                return Ok(());
            }
            queue_event(&repo, number, format!(
                "{} commented on the PR:\n{}\n{}",
                str_at(c, "/user/login"),
                str_at(c, "/body").trim(),
                str_at(c, "/html_url"),
            ));
            Ok(())
        }
        _ => Ok(()),
    }
}

/// Seconds to collect events for one PR before telling its session: a review
/// with ten inline comments arrives as eleven deliveries and should be one message.
const EVENT_BATCH_SECS: u64 = 20;

static PENDING_EVENTS: Lazy<Mutex<HashMap<String, Vec<String>>>> = Lazy::new(|| Mutex::new(HashMap::new()));

fn queue_event(repo: &str, number: i64, text: String) {
    let Some(pr) = db_get(repo, number).filter(|p| {
        (p.state == "active" && p.session_id.is_some()) || (p.watched && p.state == "new")
    }) else {
        return; // not reviewing this PR (yet): nothing to tell
    };
    {
        // Comments and reviews don't come with the PR's updated_at: activity is now
        let mut pr = pr.clone();
        pr.gh_updated_at = Some(chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true));
        let _ = db_save(&mut pr);
        notify_changed();
    }
    let key = format!("{}#{}", pr.repo, pr.number);
    let first = {
        let mut pending = PENDING_EVENTS.lock();
        let entry = pending.entry(key.clone()).or_default();
        entry.push(text);
        entry.len() == 1
    };
    if !first {
        return;
    }
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(EVENT_BATCH_SECS));
        let events = PENDING_EVENTS.lock().remove(&key).unwrap_or_default();
        if let Err(e) = deliver_events(&pr.repo, pr.number, &events) {
            eprintln!("[pr-webhook] delivering to {}: {}", key, e);
        }
    });
}

fn deliver_events(repo: &str, number: i64, events: &[String]) -> Result<(), String> {
    if events.is_empty() {
        return Ok(());
    }
    let cfg = load_config();
    let body = events.iter().map(|e| format!("- {}", e.replace('\n', "\n  "))).collect::<Vec<_>>().join("\n");
    let text = format!("[PR event] Activity on {}#{}:\n{}", repo, number, body);
    // Re-read: the PR may have closed or been ignored while we waited
    let pr = db_get(repo, number).ok_or("no longer tracked")?;
    if pr.watched && pr.state == "new" {
        // A watched PR gets its session when something first happens on it
        start_review_with(&cfg, pr, Some(&text))?;
        return Ok(());
    }
    if pr.state != "active" {
        return Err("no longer active".into());
    }
    let session_id = pr.session_id.clone().ok_or("no session")?;
    let mut wt = PathBuf::from(pr.worktree_path.clone().ok_or("no worktree")?);
    if pr.watched {
        // James pushes to his own PRs without the session being told; catch
        // the worktree up before it looks
        wt = ensure_worktree(&cfg, &pr.repo, pr.number, &pr.head_sha)?;
    }
    ensure_running(&cfg, &pr, &session_id, &wt)?;
    send_to_session(&session_id, &text)?;
    notify_changed();
    Ok(())
}

// ---------------------------------------------------------------------------
// Watching James's own PRs in repos that aren't owned
// ---------------------------------------------------------------------------
//
// No webhook there (that needs admin on each repo), so this polls: a GitHub
// search for his open PRs finds new ones and notices merged/closed ones, and
// his notifications (one call across every repo) say when someone comments
// or reviews. A watched PR has a tab from the start, but its session only
// starts when something happens on it.
//
// The same notifications bring review requests: a PR outside the owned repos
// that asks James by name (not via a team) is admitted and its review starts
// at once, like an owned repo's PR. Its later activity comes the same way.

#[derive(Debug, Default, Serialize)]
pub struct WatchReport {
    pub added: Vec<String>,
    pub closed: Vec<String>,
    pub errors: Vec<String>,
}

#[derive(Debug, Default, Clone, Serialize)]
pub struct WatchStatus {
    pub last_notifications_check: Option<String>,
    pub last_search: Option<String>,
    pub watching: usize,
    pub last_error: Option<String>,
}

struct WatchState {
    last_check: Option<std::time::SystemTime>,
    last_search: Option<std::time::SystemTime>,
    /// Notifications are fetched as "updated since" this, with some overlap.
    since: chrono::DateTime<chrono::Utc>,
    /// Notification thread id → its updated_at when last handled.
    seen: HashMap<String, String>,
    status: WatchStatus,
}

static WATCH: Lazy<Mutex<WatchState>> = Lazy::new(|| {
    Mutex::new(WatchState {
        last_check: None,
        last_search: None,
        since: chrono::Utc::now() - chrono::Duration::minutes(15),
        seen: HashMap::new(),
        status: WatchStatus::default(),
    })
});
static WATCH_POKE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// The gh accounts to watch: every account configured for an owner.
fn watch_accounts(cfg: &PrReviewConfig) -> Vec<String> {
    let mut accounts: Vec<String> = cfg.accounts.values().cloned().collect();
    accounts.sort();
    accounts.dedup();
    accounts
}

fn account_token(account: &str) -> Option<String> {
    if let Some((tok, at)) = TOKEN_CACHE.lock().get(account) {
        if at.elapsed() < std::time::Duration::from_secs(600) {
            return Some(tok.clone());
        }
    }
    let tok = gh(&["auth", "token", "--user", account], None).ok()?.trim().to_string();
    TOKEN_CACHE.lock().insert(account.to_string(), (tok.clone(), std::time::Instant::now()));
    Some(tok)
}

const WATCH_SEARCH_QUERY: &str = "query($q:String!,$after:String){search(query:$q,type:ISSUE,first:100,after:$after){\
    pageInfo{hasNextPage endCursor} nodes{... on PullRequest{number title url isDraft state headRefOid headRefName \
    baseRefName reviewDecision updatedAt author{login} repository{nameWithOwner} \
    commits(last:1){nodes{commit{statusCheckRollup{state}}}}}}}}";

struct WatchedPr {
    repo: String,
    gh: GhPr,
    review_decision: Option<String>,
    checks_state: Option<String>,
}

/// James's open PRs (drafts too) as `account`, across every repo.
fn search_my_prs(account: &str) -> Result<Vec<WatchedPr>, String> {
    let token = account_token(account).ok_or_else(|| format!("no gh token for {}", account))?;
    let mut out = Vec::new();
    let mut after: Option<String> = None;
    for _ in 0..5 {
        let q = "-f".to_string();
        let mut args = vec![
            "api".to_string(), "graphql".into(),
            "-f".into(), format!("query={}", WATCH_SEARCH_QUERY),
            q, "q=is:pr is:open author:@me archived:false".into(),
        ];
        if let Some(a) = &after {
            args.push("-f".into());
            args.push(format!("after={}", a));
        }
        let args_ref: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
        let raw = gh(&args_ref, Some(&token))?;
        let v: serde_json::Value = serde_json::from_str(&raw).map_err(|e| format!("search: {}", e))?;
        let search = v.pointer("/data/search").ok_or("search: no data")?;
        for n in search.get("nodes").and_then(|n| n.as_array()).into_iter().flatten() {
            let Some(repo) = n.pointer("/repository/nameWithOwner").and_then(|v| v.as_str()) else { continue };
            let s = |p: &str| n.pointer(p).and_then(|v| v.as_str()).unwrap_or("").to_string();
            let opt = |p: &str| n.pointer(p).and_then(|v| v.as_str()).map(|x| x.to_string());
            out.push(WatchedPr {
                repo: repo.to_string(),
                gh: GhPr {
                    number: n.get("number").and_then(|v| v.as_i64()).unwrap_or(0),
                    title: s("/title"),
                    url: s("/url"),
                    author: GhAuthor { login: s("/author/login") },
                    is_draft: n.get("isDraft").and_then(|v| v.as_bool()).unwrap_or(false),
                    head_ref_oid: s("/headRefOid"),
                    head_ref_name: s("/headRefName"),
                    base_ref_name: s("/baseRefName"),
                    state: s("/state"),
                    updated_at: s("/updatedAt"),
                },
                review_decision: opt("/reviewDecision"),
                checks_state: opt("/commits/nodes/0/commit/statusCheckRollup/state"),
            });
        }
        if search.pointer("/pageInfo/hasNextPage").and_then(|v| v.as_bool()) != Some(true) {
            break;
        }
        after = search.pointer("/pageInfo/endCursor").and_then(|v| v.as_str()).map(|s| s.to_string());
    }
    Ok(out)
}

fn is_failing(checks: Option<&str>) -> bool {
    matches!(checks, Some("FAILURE") | Some("ERROR"))
}

/// Add or refresh one of James's PRs. Returns true when newly added.
fn upsert_watched(cfg: &PrReviewConfig, w: &WatchedPr) -> Result<bool, String> {
    let existing = db_get(&w.repo, w.gh.number);
    match existing {
        // Tracked some other way (added by hand), or ignored: leave it
        Some(p) if p.state == "ignored" || ((p.state == "new" || p.state == "active") && !p.watched) => Ok(false),
        Some(p) if p.state == "new" || p.state == "active" => {
            let was_failing = is_failing(p.checks_state.as_deref());
            let had_checks = p.checks_state.is_some();
            let repo = p.repo.clone();
            let mut pr = record_from(cfg, &repo, &w.gh, Some(p));
            pr.head_sha = w.gh.head_ref_oid.clone();
            pr.review_decision = w.review_decision.clone();
            pr.checks_state = w.checks_state.clone();
            db_save(&mut pr)?;
            if had_checks && !was_failing && is_failing(pr.checks_state.as_deref()) {
                queue_event(&pr.repo, pr.number, format!("CI checks are failing at head {}.", pr.head_sha));
            }
            Ok(false)
        }
        existing => {
            let mut pr = record_from(cfg, &w.repo, &w.gh, existing);
            pr.head_sha = w.gh.head_ref_oid.clone();
            pr.state = "new".into();
            pr.watched = true;
            pr.last_reviewed_sha = None;
            pr.review_decision = w.review_decision.clone();
            pr.checks_state = w.checks_state.clone();
            db_save(&mut pr)?;
            Ok(true)
        }
    }
}

/// Find James's open PRs outside the owned repos; add new ones, refresh the
/// rest, and close the watched ones that were merged or closed. Drafts count:
/// he wants his draft PRs listed too, as owned repos list them.
/// Also closes the PRs he reviews outside the owned repos once they close.
pub fn watch_search(cfg: &PrReviewConfig) -> Result<WatchReport, String> {
    let mut report = WatchReport::default();
    let mut found: Vec<WatchedPr> = Vec::new();
    for account in watch_accounts(cfg) {
        found.extend(search_my_prs(&account)?);
    }
    let mut open: HashSet<(String, i64)> = HashSet::new();
    for w in found.iter().filter(|w| !is_owned(cfg, &w.repo)) {
        open.insert((w.repo.to_lowercase(), w.gh.number));
        match upsert_watched(cfg, w) {
            Ok(true) => report.added.push(format!("{}#{}", w.repo, w.gh.number)),
            Ok(false) => {}
            Err(e) => report.errors.push(format!("{}#{}: {}", w.repo, w.gh.number, e)),
        }
    }
    for pr in db_list(false).into_iter().filter(|p| p.watched && (p.state == "new" || p.state == "active")) {
        if open.contains(&(pr.repo.to_lowercase(), pr.number)) {
            continue;
        }
        // Not in the search: merged or closed. Confirm first, the search
        // index can lag a fresh PR.
        match fetch_pr(cfg, &pr.repo, pr.number) {
            Ok(gh) if gh.state == "OPEN" => {}
            Ok(_) => {
                let label = format!("{}#{}", pr.repo, pr.number);
                match teardown(cfg, pr, "closed") {
                    Ok(_) => report.closed.push(label),
                    Err(e) => report.errors.push(format!("{}: {}", label, e)),
                }
            }
            Err(e) => report.errors.push(e),
        }
    }
    // PRs James reviews outside the owned repos (review requests, manual
    // adds): no webhook says they closed, and a merge may not notify him
    for pr in db_list(false).into_iter().filter(|p| !p.watched && routed_by_notifications(cfg, p)) {
        match fetch_pr(cfg, &pr.repo, pr.number) {
            Ok(gh) if gh.state == "OPEN" => {}
            Ok(_) => {
                let label = format!("{}#{}", pr.repo, pr.number);
                match teardown(cfg, pr, "closed") {
                    Ok(_) => report.closed.push(label),
                    Err(e) => report.errors.push(format!("{}: {}", label, e)),
                }
            }
            Err(e) => report.errors.push(e),
        }
    }
    let mut st = WATCH.lock();
    st.last_search = Some(std::time::SystemTime::now());
    st.status.last_search = Some(chrono::Local::now().to_rfc3339());
    drop(st);
    notify_changed();
    Ok(report)
}

/// What a notification is about, for the session: the latest comment when
/// GitHub names one, else a pointer to go look.
fn describe_notification(cfg: &PrReviewConfig, repo: &str, n: &serde_json::Value, token: &str) -> Option<String> {
    let reason = n.get("reason").and_then(|v| v.as_str()).unwrap_or("activity");
    let subject_url = n.pointer("/subject/url").and_then(|v| v.as_str()).unwrap_or("");
    let latest = n.pointer("/subject/latest_comment_url").and_then(|v| v.as_str()).unwrap_or("");
    if !latest.is_empty() && latest != subject_url {
        if let Ok(raw) = gh(&["api", latest], Some(token)) {
            if let Ok(c) = serde_json::from_str::<serde_json::Value>(&raw) {
                if skip_actor(cfg, repo, c.get("user").unwrap_or(&serde_json::Value::Null)) {
                    return None;
                }
                let s = |p: &str| c.pointer(p).and_then(|v| v.as_str()).unwrap_or("").to_string();
                let path = s("/path");
                return Some(format!(
                    "{} commented{}:\n{}\n{}",
                    s("/user/login"),
                    if path.is_empty() { " on the PR".to_string() } else { format!(" on {}", path) },
                    s("/body").trim(),
                    s("/html_url"),
                ));
            }
        }
    }
    Some(format!(
        "GitHub notification ({}): new reviews, comments or a status change. Check the PR's reviews and \
         comments for what's new since you last looked.",
        reason.replace('_', " ")
    ))
}

/// A tracked PR that hears about itself through notifications: everything
/// outside the owned repos (those get the webhook).
fn routed_by_notifications(cfg: &PrReviewConfig, pr: &PrReview) -> bool {
    (pr.state == "new" || pr.state == "active") && (pr.watched || !is_owned(cfg, &pr.repo))
}

/// James was asked to review a PR outside the owned repos: admit it and start
/// the review, as an owned repo's PR would be. Only when he was asked by name
/// (not through a team) and is still among the requested reviewers.
fn admit_review_request(cfg: &PrReviewConfig, repo: &str, number: i64, account: &str, token: &str) -> Result<bool, String> {
    if db_get(repo, number).is_some_and(|p| p.state != "closed") {
        return Ok(false); // tracked already, or ignored
    }
    let url = format!("repos/{}/pulls/{}", repo, number);
    let raw = gh(&["api", &url, "-q", ".requested_reviewers[].login"], Some(token))?;
    let me = normalize_login(account);
    if !raw.lines().any(|l| normalize_login(l) == me) {
        return Ok(false);
    }
    let out = gh(&["pr", "view", &number.to_string(), "-R", repo, "--json", GH_PR_FIELDS], Some(token))?;
    let gh_pr: GhPr = serde_json::from_str(&out).map_err(|e| format!("gh pr view {}#{}: {}", repo, number, e))?;
    let author = normalize_login(&gh_pr.author.login);
    // Drafts too: being asked by name means the author wants eyes on it now
    if gh_pr.state != "OPEN" || cfg.ignored_authors.iter().any(|a| normalize_login(a) == author) {
        return Ok(false);
    }
    println!("[pr-watch] {}#{}: review requested, starting review", repo, number);
    // `manual`: a repo that isn't owned is otherwise skipped
    Ok(upsert_open_pr(cfg, repo, &gh_pr, true, true)?.is_some())
}

/// One pass over James's notifications: admit PRs he's asked to review, and
/// route activity on the tracked PRs outside the owned repos.
fn check_notifications(cfg: &PrReviewConfig) -> Result<(), String> {
    let started = chrono::Utc::now();
    let since = WATCH.lock().since.to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    for account in watch_accounts(cfg) {
        let token = account_token(&account).ok_or_else(|| format!("no gh token for {}", account))?;
        let url = format!("notifications?all=true&participating=true&per_page=50&since={}", since);
        let raw = gh(&["api", "--paginate", &url, "-q", ".[]"], Some(&token))?;
        for line in raw.lines().filter(|l| !l.trim().is_empty()) {
            let Ok(n) = serde_json::from_str::<serde_json::Value>(line) else { continue };
            if n.pointer("/subject/type").and_then(|v| v.as_str()) != Some("PullRequest") {
                continue;
            }
            let id = n.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let updated = n.get("updated_at").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let reason = n.get("reason").and_then(|v| v.as_str()).unwrap_or("");
            let Some(repo) = n.pointer("/repository/full_name").and_then(|v| v.as_str()) else { continue };
            let Some(number) = n
                .pointer("/subject/url")
                .and_then(|v| v.as_str())
                .and_then(|u| u.rsplit('/').next())
                .and_then(|x| x.parse::<i64>().ok())
            else {
                continue;
            };
            let tracked = db_get(repo, number).filter(|p| routed_by_notifications(cfg, p));
            let new_request = tracked.is_none() && reason == "review_requested" && !is_owned(cfg, repo);
            if tracked.is_none() && !new_request {
                continue;
            }
            {
                let mut st = WATCH.lock();
                if st.seen.get(&id) == Some(&updated) {
                    continue;
                }
                if st.seen.len() > 2000 {
                    st.seen.clear();
                }
                st.seen.insert(id, updated);
            }
            let Some(pr) = tracked else {
                if let Err(e) = admit_review_request(cfg, repo, number, &account, &token) {
                    eprintln!("[pr-watch] {}#{}: review request: {}", repo, number, e);
                }
                continue;
            };
            let mut pr = pr;
            if !pr.watched {
                // A PR James reviews: no webhook to report pushes or closing
                match fetch_pr(cfg, &pr.repo, pr.number) {
                    Ok(gh) if gh.state != "OPEN" => {
                        teardown(cfg, pr, "closed")?;
                        continue;
                    }
                    Ok(gh) => {
                        if gh.head_ref_oid != pr.head_sha {
                            pr = on_push(cfg, pr, &gh.head_ref_oid)?;
                        }
                    }
                    Err(e) => eprintln!("[pr-watch] {}#{}: {}", pr.repo, pr.number, e),
                }
            } else if reason == "state_change" {
                // Merged or closed: the next search would catch it, but don't wait
                if let Ok(gh) = fetch_pr(cfg, &pr.repo, pr.number) {
                    if gh.state != "OPEN" {
                        teardown(cfg, pr, "closed")?;
                        continue;
                    }
                }
            }
            if let Some(text) = describe_notification(cfg, repo, &n, &token) {
                println!("[pr-watch] {}#{}: activity", pr.repo, pr.number);
                queue_event(&pr.repo, pr.number, text);
            }
        }
    }
    let mut st = WATCH.lock();
    // Overlap the next window a little: GitHub's updated_at can trail the event
    st.since = started - chrono::Duration::minutes(2);
    st.last_check = Some(std::time::SystemTime::now());
    st.status.last_notifications_check = Some(chrono::Local::now().to_rfc3339());
    Ok(())
}

fn in_active_hours(w: &WatchConfig) -> bool {
    use chrono::{Datelike, Timelike};
    let now = chrono::Local::now();
    if w.weekdays_only && now.weekday().number_from_monday() > 5 {
        return false;
    }
    (w.active_start_hour..w.active_end_hour).contains(&now.hour())
}

/// Background loop: wakes every 15 s and runs whichever check is due. A
/// poke (the PR window gaining focus) or a jump in wall-clock time (the Mac
/// waking up) makes both due now.
pub fn start_watcher() {
    std::thread::spawn(|| {
        // Catch up on what happened while the app was down (closed PRs, last
        // update times) before settling into the poll loop
        std::thread::sleep(std::time::Duration::from_secs(20));
        let r = sync(false);
        println!("[pr] startup sync: {} open, {} closed, {} errors", r.open_prs, r.closed.len(), r.errors.len());
        let mut last_tick = std::time::SystemTime::now();
        loop {
            std::thread::sleep(std::time::Duration::from_secs(15));
            let now = std::time::SystemTime::now();
            let woke = now.duration_since(last_tick).map(|d| d.as_secs() > 120).unwrap_or(false);
            last_tick = now;
            let cfg = load_config();
            if !cfg.watch.enabled {
                continue;
            }
            let poked = WATCH_POKE.swap(false, std::sync::atomic::Ordering::SeqCst) || woke;
            let (last_check, last_search) = {
                let st = WATCH.lock();
                (st.last_check, st.last_search)
            };
            let elapsed = |t: Option<std::time::SystemTime>| {
                t.and_then(|t| now.duration_since(t).ok()).map(|d| d.as_secs()).unwrap_or(u64::MAX)
            };
            let every = if in_active_hours(&cfg.watch) { cfg.watch.active_minutes } else { cfg.watch.idle_minutes };
            // A poke still waits 30 s since the last check, so focus flapping is free
            let search_due = elapsed(last_search) >= cfg.watch.search_minutes.max(1) * 60
                || (poked && elapsed(last_search) >= 30);
            let check_due = elapsed(last_check) >= every.max(1) * 60 || (poked && elapsed(last_check) >= 30);
            if search_due {
                let r = watch_search(&cfg);
                let err = match r {
                    Ok(r) if r.errors.is_empty() => None,
                    Ok(r) => Some(r.errors.join("; ")),
                    Err(e) => Some(e),
                };
                if let Some(e) = &err {
                    eprintln!("[pr-watch] search: {}", e);
                }
                WATCH.lock().status.last_error = err;
            }
            if check_due {
                if let Err(e) = check_notifications(&cfg) {
                    eprintln!("[pr-watch] notifications: {}", e);
                    let mut st = WATCH.lock();
                    st.status.last_error = Some(e);
                    // Try again next interval rather than every tick
                    st.last_check = Some(now);
                }
            }
        }
    });
}

pub fn watch_status() -> WatchStatus {
    let mut status = WATCH.lock().status.clone();
    status.watching = db_list(false).iter().filter(|p| p.watched && p.state != "ignored").count();
    status
}

// ---------------------------------------------------------------------------
// PR details for the PR Reviews window
// ---------------------------------------------------------------------------

const GH_VIEW_FIELDS: &str = "number,title,body,author,state,isDraft,baseRefName,headRefName,headRefOid,url,\
labels,reviewDecision,statusCheckRollup,comments,reviews,additions,deletions,changedFiles,createdAt,updatedAt,mergeStateStatus";

const THREADS_QUERY: &str = "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){\
pullRequest(number:$number){bodyHTML comments(last:100){nodes{url bodyHTML}} reviews(last:100){nodes{id bodyHTML}} \
reviewThreads(first:100){nodes{id isResolved isOutdated path line originalLine diffSide \
startLine comments(first:50){nodes{author{login} body bodyHTML createdAt url}}}}}}}";

/// Diffs bigger than this are not sent to the window (GitHub itself refuses
/// past 20k lines / 300 files).
const MAX_DIFF_BYTES: usize = 4 * 1024 * 1024;

/// Everything the PR pane shows: `gh pr view` fields, review threads, and
/// (when asked) the unified diff. The three calls run in parallel.
pub fn details(repo: &str, number: i64, include_diff: bool) -> Result<serde_json::Value, String> {
    let cfg = load_config();
    let token = token_for(&cfg, repo);
    let token = token.as_deref();
    let n = number.to_string();
    let (owner, name) = repo.split_once('/').ok_or("bad repo")?;
    let (view, threads, diff) = std::thread::scope(|s| {
        let view = s.spawn(|| gh(&["pr", "view", &n, "-R", repo, "--json", GH_VIEW_FIELDS], token));
        let threads = s.spawn(|| {
            gh(
                &[
                    "api", "graphql",
                    "-f", &format!("query={}", THREADS_QUERY),
                    "-f", &format!("owner={}", owner),
                    "-f", &format!("name={}", name),
                    "-F", &format!("number={}", number),
                ],
                token,
            )
        });
        let diff = include_diff.then(|| s.spawn(|| gh(&["pr", "diff", &n, "-R", repo], token)));
        (
            view.join().unwrap_or_else(|_| Err("panicked".into())),
            threads.join().unwrap_or_else(|_| Err("panicked".into())),
            diff.map(|h| h.join().unwrap_or_else(|_| Err("panicked".into()))),
        )
    });
    let view: serde_json::Value = serde_json::from_str(&view?).map_err(|e| e.to_string())?;
    // GitHub-rendered HTML of the description, comments and reviews. Its
    // image and video links are signed (valid a few minutes), unlike the
    // markdown's github.com/user-attachments links, which need a login.
    let mut html = serde_json::json!({});
    let (threads, threads_error) = match threads {
        Ok(out) => {
            let v: serde_json::Value = serde_json::from_str(&out).unwrap_or_default();
            if let Some(pr) = v.pointer("/data/repository/pullRequest") {
                html = serde_json::json!({
                    "body": pr.get("bodyHTML"),
                    "comments": pr.pointer("/comments/nodes"),
                    "reviews": pr.pointer("/reviews/nodes"),
                });
            }
            (v.pointer("/data/repository/pullRequest/reviewThreads/nodes").cloned().unwrap_or_default(), None)
        }
        Err(e) => (serde_json::json!([]), Some(e)),
    };
    let (diff, diff_error) = match diff {
        None => (None, None),
        Some(Ok(d)) if d.len() > MAX_DIFF_BYTES => {
            (None, Some(format!("Diff is {} MB, too big to show here", d.len() / (1024 * 1024))))
        }
        Some(Ok(d)) => (Some(d), None),
        Some(Err(e)) => (None, Some(e)),
    };
    Ok(serde_json::json!({
        "view": view,
        "threads": threads,
        "threads_error": threads_error,
        "html": html,
        "diff": diff,
        "diff_error": diff_error,
    }))
}

// ---------------------------------------------------------------------------
// The PR Reviews window
// ---------------------------------------------------------------------------

pub const PR_WINDOW_LABEL: &str = "pr-reviews";

pub fn set_pr_window_open(open: bool) {
    let mut state = read_window_state();
    if state.pr_window_open != open {
        state.pr_window_open = open;
        let _ = write_window_state(&state);
    }
}

/// Open (or focus) the PR Reviews window where it last sat.
#[tauri::command]
pub fn open_pr_window(app: AppHandle) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window(PR_WINDOW_LABEL) {
        let _ = existing.unminimize();
        let _ = existing.set_focus();
        return Ok(());
    }
    let saved = read_window_state().pr_window;
    let title = if cfg!(debug_assertions) { "PR Reviews — Agent Hub (Dev)" } else { "PR Reviews — Agent Hub" };
    let mut builder = tauri::WebviewWindowBuilder::new(&app, PR_WINDOW_LABEL, tauri::WebviewUrl::App("index.html".into()))
        .title(title)
        .min_inner_size(800.0, 480.0);
    match &saved {
        Some(p) if p.width.is_some() && p.height.is_some() => {
            builder = builder.inner_size(p.width.unwrap() as f64, p.height.unwrap() as f64);
        }
        _ => builder = builder.inner_size(1500.0, 950.0),
    }
    if let Some(PopoutState { x: Some(x), y: Some(y), .. }) = &saved {
        builder = builder.position(*x as f64, *y as f64);
    }
    let window = builder.build().map_err(|e| format!("Failed to open PR window: {}", e))?;
    let _ = window.set_focus();
    set_pr_window_open(true);
    Ok(())
}

#[tauri::command]
pub fn save_pr_window_state(x: i32, y: i32, width: u32, height: u32) -> Result<(), String> {
    let mut state = read_window_state();
    state.pr_window = Some(PopoutState { session_id: String::new(), x: Some(x), y: Some(y), width: Some(width), height: Some(height) });
    write_window_state(&state)
}

#[tauri::command]
pub fn pr_window_was_open() -> bool {
    read_window_state().pr_window_open
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn pr_list(include_closed: Option<bool>) -> Result<Vec<PrReview>, String> {
    blocking(move || db_list(include_closed.unwrap_or(false))).await
}

#[tauri::command]
pub async fn pr_sync(start: Option<bool>) -> Result<SyncReport, String> {
    blocking(move || sync(start.unwrap_or(false))).await
}

#[tauri::command]
pub async fn pr_add(url: String) -> Result<PrReview, String> {
    blocking(move || add(&url)).await?
}

#[tauri::command]
pub async fn pr_start(repo: String, number: i64) -> Result<PrReview, String> {
    blocking(move || start(&repo, number)).await?
}

#[tauri::command]
pub async fn pr_details(repo: String, number: i64, include_diff: Option<bool>) -> Result<serde_json::Value, String> {
    blocking(move || details(&repo, number, include_diff.unwrap_or(true))).await?
}

#[tauri::command]
pub async fn pr_set_ignored(repo: String, number: i64, ignored: bool) -> Result<PrReview, String> {
    blocking(move || set_ignored(&repo, number, ignored)).await?
}

#[tauri::command]
pub fn pr_watch_poke() {
    WATCH_POKE.store(true, std::sync::atomic::Ordering::SeqCst);
}

#[tauri::command]
pub async fn pr_watch_get() -> Result<serde_json::Value, String> {
    blocking(|| serde_json::json!({ "config": load_config().watch, "status": watch_status() })).await
}

#[tauri::command]
pub async fn pr_watch_set(watch: WatchConfig) -> Result<(), String> {
    blocking(move || {
        let mut cfg = load_config();
        cfg.watch = watch;
        save_config(&cfg)
    })
    .await?
}

// ---------------------------------------------------------------------------
// Local HTTP API (same-machine, local token): /api/prs/*
// ---------------------------------------------------------------------------

fn json_result<T: Serialize>(r: Result<T, String>) -> axum::response::Response {
    match r {
        Ok(v) => Json(serde_json::json!(v)).into_response(),
        Err(e) => (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": e }))).into_response(),
    }
}

async fn on_blocking<T: Serialize + Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> axum::response::Response {
    match tokio::task::spawn_blocking(f).await {
        Ok(r) => json_result(r),
        Err(e) => json_result::<()>(Err(e.to_string())),
    }
}

/// Run both watch checks now. `since_minutes` re-reads that much notification
/// history (a manual backfill, e.g. after the Mac was off).
pub async fn api_watch_check(body: Option<Json<serde_json::Value>>) -> axum::response::Response {
    let since_minutes = body.and_then(|b| b.get("since_minutes").and_then(|v| v.as_i64()));
    on_blocking(move || {
        if let Some(m) = since_minutes {
            let mut st = WATCH.lock();
            st.since = chrono::Utc::now() - chrono::Duration::minutes(m);
            st.seen.clear();
        }
        let cfg = load_config();
        let search = watch_search(&cfg)?;
        check_notifications(&cfg)?;
        Ok(serde_json::json!({ "search": search, "status": watch_status() }))
    })
    .await
}

pub async fn api_list() -> axum::response::Response {
    on_blocking(|| Ok(db_list(false))).await
}

pub async fn api_sync(body: Option<Json<serde_json::Value>>) -> axum::response::Response {
    let start = body.and_then(|b| b.get("start").and_then(|v| v.as_bool())).unwrap_or(false);
    on_blocking(move || Ok(sync(start))).await
}

pub async fn api_add(Json(body): Json<serde_json::Value>) -> axum::response::Response {
    let url = body.get("url").and_then(|v| v.as_str()).unwrap_or("").to_string();
    on_blocking(move || add(&url)).await
}

fn repo_number(body: &serde_json::Value) -> Result<(String, i64), String> {
    let repo = body.get("repo").and_then(|v| v.as_str()).ok_or("repo required")?.to_string();
    let number = body.get("number").and_then(|v| v.as_i64()).ok_or("number required")?;
    Ok((repo, number))
}

pub async fn api_start(Json(body): Json<serde_json::Value>) -> axum::response::Response {
    on_blocking(move || {
        let (repo, number) = repo_number(&body)?;
        start(&repo, number)
    })
    .await
}

pub async fn api_ignore(Json(body): Json<serde_json::Value>) -> axum::response::Response {
    on_blocking(move || {
        let (repo, number) = repo_number(&body)?;
        let ignored = body.get("ignored").and_then(|v| v.as_bool()).unwrap_or(true);
        set_ignored(&repo, number, ignored)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_pr_refs() {
        assert_eq!(
            parse_pr_ref("https://github.com/legalshield/solutions-associatesupport-web/pull/2193"),
            Some(("legalshield/solutions-associatesupport-web".into(), 2193))
        );
        assert_eq!(
            parse_pr_ref("https://github.com/o/r/pull/12/files#diff-abc"),
            Some(("o/r".into(), 12))
        );
        assert_eq!(parse_pr_ref("o/r#7"), Some(("o/r".into(), 7)));
        assert_eq!(parse_pr_ref("github.com/o/r/pull/3"), Some(("o/r".into(), 3)));
        assert_eq!(parse_pr_ref("not a pr"), None);
        assert_eq!(parse_pr_ref("o/r/x#1"), None);
    }

    #[test]
    fn verifies_github_signatures() {
        // Example from GitHub's "Validating webhook deliveries" docs
        let sig = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";
        assert!(verify_signature("It's a Secret to Everybody", b"Hello, World!", sig));
        assert!(!verify_signature("wrong", b"Hello, World!", sig));
        assert!(!verify_signature("It's a Secret to Everybody", b"Hello, World?", sig));
        assert!(!verify_signature("It's a Secret to Everybody", b"Hello, World!", "sha1=abc"));
    }

    #[test]
    fn parses_status_lines() {
        assert_eq!(parse_status_line("Findings...\n\nPR status: needs-you"), Some("needs-you".into()));
        assert_eq!(parse_status_line("x\n**PR status:** approved\n"), Some("approved".into()));
        assert_eq!(parse_status_line("PR status: changes requested."), Some("changes-requested".into()));
        assert_eq!(parse_status_line("no status here"), None);
    }

    #[test]
    fn normalizes_bot_logins() {
        assert_eq!(normalize_login("app/dependabot"), "dependabot");
        assert_eq!(normalize_login("dependabot[bot]"), "dependabot");
        assert_eq!(normalize_login("JamesBillinger-PPLSI"), "jamesbillinger-pplsi");
    }
}
