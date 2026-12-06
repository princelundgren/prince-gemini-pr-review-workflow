#!/usr/bin/env bash
set -euo pipefail

# Fetches a pull request's diff and changed file paths into $DIR/{diff.txt,changed-paths.jsonl}.
# Falls back to local git diff against HEAD^1 when GitHub's REST API caps are hit (300 files for
# diff, 3,000 files for /files).
# Inputs via env: REVIEW_REPO (defaults to GITHUB_REPOSITORY), PR_NUMBER, GITHUB_WORKSPACE, DIR, GH_TOKEN.
repo="${REVIEW_REPO:-${GITHUB_REPOSITORY:?REVIEW_REPO or GITHUB_REPOSITORY is required}}"
pr_number="${PR_NUMBER:?PR_NUMBER is required}"
workspace="${GITHUB_WORKSPACE:?GITHUB_WORKSPACE is required}"
dir="${DIR:?DIR is required}"

# gh exits non-zero when GitHub refuses a diff over its 300-file API limit; fall back to
# diffing the checked-out merge commit against its base parent (HEAD^1).
if ! gh pr diff "$pr_number" --repo "$repo" > "$dir/diff.txt" || [ ! -s "$dir/diff.txt" ]; then
  echo "::notice::gh pr diff failed or returned no diff (for example, over GitHub's 300-file limit); falling back to local git diff HEAD^1 HEAD."
  if ! git -C "$workspace" rev-parse --verify HEAD^1 >/dev/null 2>&1 \
    || ! git -C "$workspace" diff --no-ext-diff --no-textconv --no-color --no-relative --src-prefix=a/ --dst-prefix=b/ -M HEAD^1 HEAD -- > "$dir/diff.txt" \
    || [ ! -s "$dir/diff.txt" ]; then
    echo "::error::Could not obtain a diff for this pull request from GitHub or the local checkout."
    exit 1
  fi
fi

# GitHub's /pulls/{n}/files endpoint caps responses at 3,000 files; fall back to local git diff
# when the API call fails or hits the 3,000-file ceiling.
api_files_ok=1
if ! gh api "repos/$repo/pulls/$pr_number/files" --paginate --jq '.[].filename | @json' > "$dir/changed-paths.jsonl"; then
  api_files_ok=0
fi
file_count=0
if [ "$api_files_ok" -eq 1 ] && [ -f "$dir/changed-paths.jsonl" ]; then
  file_count=$(wc -l < "$dir/changed-paths.jsonl" | tr -d '[:space:]')
fi
if [ "$api_files_ok" -eq 0 ] || [ "$file_count" -ge 3000 ]; then
  echo "::notice::PR files API failed or reached GitHub's 3,000-file cap ($file_count); falling back to local git diff --name-only HEAD^1 HEAD."
  if ! git -C "$workspace" rev-parse --verify HEAD^1 >/dev/null 2>&1; then
    echo "::error::Could not list changed files: HEAD^1 is not available in the local checkout."
    exit 1
  fi
  git -C "$workspace" diff --name-only -z -M --no-relative HEAD^1 HEAD -- \
    | node -e '
        const buf = require("node:fs").readFileSync(0);
        const paths = buf.toString("utf8").split("\0").filter(Boolean);
        for (const p of paths) process.stdout.write(JSON.stringify(p) + "\n");
      ' > "$dir/changed-paths.jsonl"
fi
