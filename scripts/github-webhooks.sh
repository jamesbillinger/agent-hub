#!/usr/bin/env bash
# Register (or update) the Agent Hub PR-review webhook on GitHub repos.
#
#   scripts/github-webhooks.sh [--dry-run] [owner/repo ...]
#
# With no repos, uses `owned_repos` from the prod app's pr-reviews.json. The
# secret comes from that file's `webhook_secret` (set it first; the app rejects
# every delivery while it's unset). Needs admin on each repo, as the account
# mapped to the repo's owner in `accounts`.
set -euo pipefail

CFG="$HOME/Library/Application Support/agent-hub/pr-reviews.json"
URL="https://agent.billinger.me/api/webhook/github"
EVENTS='["pull_request","pull_request_review","pull_request_review_comment","issue_comment"]'

DRY=0
if [[ "${1:-}" == "--dry-run" ]]; then DRY=1; shift; fi

[[ -f "$CFG" ]] || { echo "No $CFG (launch the app once, or create it)" >&2; exit 1; }
SECRET=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("webhook_secret") or "")' "$CFG")
[[ -n "$SECRET" ]] || { echo "Set webhook_secret in $CFG first" >&2; exit 1; }

if [[ $# -gt 0 ]]; then
  REPOS=("$@")
else
  REPOS=()
  while IFS= read -r r; do REPOS+=("$r"); done < <(python3 -c 'import json,sys; print("\n".join(json.load(open(sys.argv[1]))["owned_repos"]))' "$CFG")
fi

for repo in "${REPOS[@]}"; do
  owner=${repo%%/*}
  account=$(python3 -c 'import json,sys; c=json.load(open(sys.argv[1])); print({k.lower():v for k,v in c.get("accounts",{}).items()}.get(sys.argv[2].lower(),""))' "$CFG" "$owner")
  token=""
  [[ -n "$account" ]] && token=$(gh auth token --user "$account")
  existing=$(GH_TOKEN=$token gh api "repos/$repo/hooks" --jq ".[] | select(.config.url == \"$URL\") | .id" 2>/dev/null | head -1 || true)
  body=$(python3 -c 'import json,sys; print(json.dumps({"active": True, "events": json.loads(sys.argv[3]), "config": {"url": sys.argv[1], "content_type": "json", "secret": sys.argv[2], "insecure_ssl": "0"}}))' "$URL" "$SECRET" "$EVENTS")
  if [[ $DRY == 1 ]]; then
    echo "$repo: would ${existing:+update hook $existing}${existing:-create hook}"
    continue
  fi
  if [[ -n "$existing" ]]; then
    printf '%s' "$body" | GH_TOKEN=$token gh api -X PATCH "repos/$repo/hooks/$existing" --input - >/dev/null && echo "$repo: updated hook $existing"
  else
    printf '%s' "$body" | GH_TOKEN=$token gh api -X POST "repos/$repo/hooks" --input - --jq '"'"$repo"': created hook \(.id)"'
  fi
done
