#!/usr/bin/env bash
set -euo pipefail

# Runs configured Antigravity models in parallel against $RUNNER_TEMP/gemini/{system,material}.md
# and merges their structured answers via merge.mjs.
# Inputs via env: MODELS, RUNNER_TEMP, HOME, REVIEW_ACTION_DIR (defaults to GITHUB_ACTION_PATH),
# AGY_AUTH_RETRY_DELAY_SECONDS (optional, defaults to 2).
action_dir="${REVIEW_ACTION_DIR:-${GITHUB_ACTION_PATH:?REVIEW_ACTION_DIR or GITHUB_ACTION_PATH is required}}"
runner_temp="${RUNNER_TEMP:?RUNNER_TEMP is required}"
home_dir="${HOME:?HOME is required}"
dir="$runner_temp/gemini"
home_base="$runner_temp/gemini-home"
work_base="$runner_temp/gemini-work"
token_file="$home_dir/.gemini/antigravity-cli/antigravity-oauth-token"

agy=$(command -v agy) || {
  echo "agy is not installed on this runner." > "$dir/call-failure.txt"
  echo "::error::agy is not installed on this runner."
  exit 1
}

use_file_token=0
if [ -f "$token_file" ] && [ -r "$token_file" ] && [ -s "$token_file" ]; then
  use_file_token=1
elif [ -f "$token_file" ]; then
  echo "The runner's agy token file is empty or unreadable." > "$dir/call-failure.txt"
  echo "::error::$token_file exists but is empty or unreadable."
  exit 1
elif [ ! -d "$home_dir/Library/Keychains" ]; then
  echo "The runner's user has no agy token file or login keychain for agy's sign-in." > "$dir/call-failure.txt"
  echo "::error::Neither $token_file nor $home_dir/Library/Keychains is present."
  exit 1
fi

rm -rf "$home_base" "$work_base" "$dir/models"
mkdir -p "$home_base" "$work_base" "$dir/models"
trap 'rm -rf "$home_base"' EXIT

# agy loads .agents/, AGENTS.md and GEMINI.md from every folder up to the repository's root.
if git -C "$work_base" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "The runner's temporary folder is inside a git repository, whose agent files agy would load." > "$dir/call-failure.txt"
  echo "::error::$work_base is inside a git work tree; install the runner outside any repository."
  exit 1
fi

IFS=',' read -r -a raw_models <<< "${MODELS:-}"
model_list=()
if [ "${#raw_models[@]}" -gt 0 ]; then
  for m in "${raw_models[@]}"; do
    m=$(printf '%s' "$m" | tr -d '[:space:]')
    [ -n "$m" ] && model_list+=("$m")
  done
fi
if [ "${#model_list[@]}" -eq 0 ]; then
  echo "No models were configured for the review." > "$dir/call-failure.txt"
  exit 1
fi

pids=()
idx=0
for model in "${model_list[@]}"; do
  idx=$((idx + 1))
  m_home="$home_base/$idx"
  m_work="$work_base/$idx"
  m_dir="$dir/models/$idx"
  (
    mkdir -p "$m_home" "$m_work" "$m_dir"
    if ! AGY_HOME="$m_home" SYSTEM_FILE="$dir/system.md" MATERIAL_FILE="$dir/material.md" \
      MESSAGE_FILE="$m_dir/message.jsonl" SCHEMA_FILE="$m_dir/answer-schema.json" \
      node "$action_dir/agy.mjs" prepare; then
      echo "agy prepare failed for this model." > "$m_dir/call-failure.txt"
      exit 0
    fi
    agy_env=(PATH=/usr/bin:/bin HOME="$m_home" AGY_CLI_DISABLE_AUTO_UPDATE=true)
    m_token="$m_home/.gemini/antigravity-cli/antigravity-oauth-token"
    if [ "$use_file_token" -eq 1 ]; then
      if ! install -d -m 700 "$m_home/.gemini/antigravity-cli" \
        || ! install -m 600 "$token_file" "$m_token"; then
        echo "Could not copy the agy token file for this model." > "$m_dir/call-failure.txt"
        exit 0
      fi
      agy_env+=(AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1)
    else
      mkdir -p "$m_home/Library"
      ln -s "$home_dir/Library/Keychains" "$m_home/Library/Keychains"
    fi
    attempt=0
    while :; do
      attempt=$((attempt + 1))
      status=0
      (cd "$m_work" && env -i "${agy_env[@]}" "$agy" \
        --agent gemini-review --model "$model" --print-timeout 15m --disable-slash-commands \
        --input-format stream-json --output-format stream-json --json-schema "$m_dir/answer-schema.json" \
        < "$m_dir/message.jsonl" > "$m_dir/stream.jsonl" 2> "$m_dir/stderr.log") || status=$?
      if [ -s "$m_dir/stderr.log" ]; then
        cat "$m_dir/stderr.log" >&2
      fi
      read_ok=0
      AGY_MODEL="$model" STREAM_FILE="$m_dir/stream.jsonl" STDERR_FILE="$m_dir/stderr.log" \
        AGY_EXIT_STATUS="$status" RESPONSE_FILE="$m_dir/response.txt" FAILURE_FILE="$m_dir/call-failure.txt" \
        node "$action_dir/agy.mjs" read || read_ok=$?
      if [ "$read_ok" -eq 0 ]; then
        if [ "$use_file_token" -eq 1 ] && [ -f "$m_token" ] && [ -s "$m_token" ]; then
          # Atomically persist a refreshed OAuth token back to the runner's token file only when
          # it is valid JSON with a strictly newer token.expiry, so parallel runs cannot clobber
          # a fresher token and future jobs do not have to refresh on every startup.
          node -e '
            const crypto = require("node:crypto");
            const fs = require("node:fs");
            const path = require("node:path");
            const [src, dst] = process.argv.slice(1);
            const parseExpiry = (raw) => {
              try {
                const data = JSON.parse(raw);
                const tok = data && typeof data === "object" ? data.token : null;
                if (
                  !tok || typeof tok !== "object" ||
                  typeof tok.access_token !== "string" || !tok.access_token.trim() ||
                  typeof tok.refresh_token !== "string" || !tok.refresh_token.trim() ||
                  typeof tok.expiry !== "string"
                ) return null;
                const ms = Date.parse(tok.expiry);
                return Number.isFinite(ms) ? ms : null;
              } catch { return null; }
            };
            let srcRaw;
            try { srcRaw = fs.readFileSync(src, "utf8"); } catch { process.exit(0); }
            const nextExp = parseExpiry(srcRaw);
            if (nextExp === null) process.exit(0);
            let dstRaw = null;
            try { dstRaw = fs.readFileSync(dst, "utf8"); } catch {}
            const curExp = dstRaw === null ? null : parseExpiry(dstRaw);
            if (curExp !== null && nextExp <= curExp) process.exit(0);
            const tmp = path.join(
              path.dirname(dst),
              ".antigravity-oauth-token." + process.pid + "." + crypto.randomBytes(6).toString("hex") + ".tmp"
            );
            try {
              fs.writeFileSync(tmp, srcRaw, { mode: 0o600, flag: "wx" });
              fs.renameSync(tmp, dst);
            } catch {
              try { fs.unlinkSync(tmp); } catch {}
            }
          ' "$m_token" "$token_file" || true
        fi
        break
      fi
      # Retry once on a transient pre-session OAuth refresh failure/timeout; re-copy the shared
      # token file in case another runner slot refreshed it in the meantime.
      if [ "$attempt" -eq 1 ] && [ -f "$m_dir/call-failure.txt" ] \
        && grep -q "isn't signed in" "$m_dir/call-failure.txt"; then
        rm -f "$m_dir/call-failure.txt" "$m_dir/response.txt" "$m_dir/stream.jsonl" "$m_dir/stderr.log"
        sleep "${AGY_AUTH_RETRY_DELAY_SECONDS:-2}"
        if [ "$use_file_token" -eq 1 ] && [ -f "$token_file" ] && [ -s "$token_file" ]; then
          install -m 600 "$token_file" "$m_token" || true
        fi
        continue
      fi
      break
    done
  ) &
  pids+=("$!")
done
for pid in "${pids[@]}"; do
  wait "$pid" || true
done

node -e '
  const { writeFileSync } = require("node:fs");
  const { join } = require("node:path");
  const dir = process.argv[1];
  const models = process.argv.slice(2);
  const specs = models.map((model, i) => ({
    model,
    responseFile: join(dir, "models", String(i + 1), "response.txt"),
    failureFile: join(dir, "models", String(i + 1), "call-failure.txt"),
  }));
  writeFileSync(join(dir, "merge-input.json"), JSON.stringify(specs));
' "$dir" "${model_list[@]}"
MERGE_INPUT="$dir/merge-input.json" \
  RESPONSE_FILE="$dir/response.txt" \
  FAILURE_FILE="$dir/call-failure.txt" \
  MODELS_LINE_FILE="$dir/models-line.txt" \
  node "$action_dir/merge.mjs"
