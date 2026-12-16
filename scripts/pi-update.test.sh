#!/usr/bin/env bash
# @purpose Exercise the Pi updater's deploy, resume, rollback, park and forward-only
# rules against disposable local Git repositories, with no network or live service.
# Run: bash scripts/pi-update.test.sh
set -euo pipefail

UPDATER="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/heatpump-bridge/deploy/pi-update.sh"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/pi-update.test.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
trap 'exit 1' HUP INT TERM
# Contain subprocess scratch files too (including macOS Git's xcrun cache).
export TMPDIR="$TMP"

# The updater writes authorized_keys and prepends HOME/.local/bin to PATH. Never
# inherit the real HOME or A2W_REPO, even for a no-op tick. Recheck before EVERY run.
export HOME="$TMP/no-tags/home" A2W_REPO="$TMP/no-tags/repo"
assert_sandbox() {
  case "$HOME" in "$TMP"/*) ;; *) echo 'FAIL: HOME escaped temp root' >&2; exit 1 ;; esac
  case "$A2W_REPO" in "$TMP"/*) ;; *) echo 'FAIL: A2W_REPO escaped temp root' >&2; exit 1 ;; esac
}
assert_sandbox

# Ignore user Git config, hooks and repository overrides. Only local file transport
# is allowed: fetch/push below can never contact a network remote.
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY
unset GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG GIT_CONFIG_PARAMETERS
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_CONFIG_COUNT=0 GIT_ALLOW_PROTOCOL=file GIT_TERMINAL_PROMPT=0
export GIT_TEMPLATE_DIR="$TMP/git-template"
mkdir -p "$GIT_TEMPLATE_DIR"
export GIT_AUTHOR_NAME='Pi updater test' GIT_AUTHOR_EMAIL='pi-update@example.invalid'
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
BASE_PATH="$PATH"
fails=0
ck() { # label, expected, actual
  if [ "$2" = "$3" ]; then printf '  PASS %s\n' "$1"
  else printf '  FAIL %s — expected %q, got %q\n' "$1" "$2" "$3"; fails=1; fi
}

new_case() {
  export HOME="$TMP/$1/home" A2W_REPO="$TMP/$1/repo"
  assert_sandbox
  export PATH="$HOME/.local/bin:$BASE_PATH"
  export A2W_HEALTH_URL='offline-health-fixture' A2W_RESTART_CMD=pi-update-test-restart
  export A2W_TAG_GLOB='release-*'
  mkdir -p "$HOME/.local/bin"
  git init -q --bare "$TMP/$1/origin.git"
  # Seed the bare origin before cloning, avoiding an empty-repository warning.
  git --git-dir="$TMP/$1/origin.git" symbolic-ref HEAD refs/heads/main
  git init -q "$TMP/$1/seed"
  git -C "$TMP/$1/seed" symbolic-ref HEAD refs/heads/main
  mkdir -p "$TMP/$1/seed/heatpump-bridge"
  printf 'baseline\n' > "$TMP/$1/seed/heatpump-bridge/version"
  git -C "$TMP/$1/seed" add heatpump-bridge/version
  GIT_AUTHOR_DATE='2026-01-01T00:00:00Z' GIT_COMMITTER_DATE='2026-01-01T00:00:00Z' \
    git -C "$TMP/$1/seed" commit -qm baseline
  git -C "$TMP/$1/seed" push -q "$TMP/$1/origin.git" HEAD:main
  git clone -q "$TMP/$1/origin.git" "$A2W_REPO"
  BASE="$(git -C "$A2W_REPO" rev-parse HEAD)"

  cat > "$HOME/.local/bin/uv" <<'STUB'
#!/usr/bin/env bash
# @purpose Record dependency applies; consume a one-shot failure so rollback can succeed.
set -euo pipefail
printf '%s %s\n' "$(git rev-parse HEAD)" "$*" >> "$HOME/uv.calls"
status="$(cat "$HOME/uv.exit")"
printf '0\n' > "$HOME/uv.exit"
exit "$status"
STUB
  cat > "$HOME/.local/bin/curl" <<'STUB'
#!/usr/bin/env bash
# @purpose Simulate health checks without making any network requests.
set -euo pipefail
printf '%s\n' "$*" >> "$HOME/curl.calls"
exit "$(cat "$HOME/curl.exit")"
STUB
  cat > "$HOME/.local/bin/sleep" <<'STUB'
#!/usr/bin/env bash
# @purpose Skip the updater's health retry delay in offline tests.
exit 0
STUB
  cat > "$HOME/.local/bin/pi-update-test-restart" <<'STUB'
#!/usr/bin/env bash
# @purpose Record each simulated service restart and the commit it would run.
set -euo pipefail
git rev-parse HEAD >> "$HOME/restart.calls"
STUB
  chmod +x "$HOME/.local/bin/"*
  printf '0\n' > "$HOME/uv.exit"
  printf '0\n' > "$HOME/curl.exit"
}

# Lightweight tags inherit the commit's creatordate. Explicit, distinct dates
# make newest-tag selection deterministic without depending on wall-clock time.
release() { # tag, day (02..09); leave the clone on its original commit
  local previous
  previous="$(git -C "$A2W_REPO" rev-parse HEAD)"
  printf '%s\n' "$1" > "$A2W_REPO/heatpump-bridge/version"
  git -C "$A2W_REPO" add heatpump-bridge/version
  GIT_AUTHOR_DATE="2026-01-${2}T00:00:00Z" GIT_COMMITTER_DATE="2026-01-${2}T00:00:00Z" \
    git -C "$A2W_REPO" commit -qm "$1"
  TARGET="$(git -C "$A2W_REPO" rev-parse HEAD)"
  git -C "$A2W_REPO" tag "$1"
  git -C "$A2W_REPO" push -q origin --tags
  # Force the updater's fetch to discover the release tag from the bare origin.
  git -C "$A2W_REPO" tag -d "$1" >/dev/null
  git -C "$A2W_REPO" reset --hard -q "$previous"
}

run_tick() {
  assert_sandbox
  : > "$HOME/uv.calls"
  : > "$HOME/restart.calls"
  : > "$HOME/curl.calls"
  if bash "$UPDATER" > "$HOME/tick.log" 2>&1; then RC=0; else RC=$?; fi
}
marker() { # distinguish missing markers from empty ones
  if [ -f "$A2W_REPO/heatpump-bridge/$1" ]; then
    cat "$A2W_REPO/heatpump-bridge/$1"
  else printf '<absent>'; fi
}
calls() { wc -l < "$HOME/$1.calls" | tr -d '[:space:]'; }
check_tick() { # label, exit, HEAD, deployed, state, restarts, uv, key log line (empty = silent)
  local label
  label="$1"
  ck "$label: exit" "$2" "$RC"
  ck "$label: HEAD" "$3" "$(git -C "$A2W_REPO" rev-parse HEAD)"
  ck "$label: .deployed" "$4" "$(marker .deployed)"
  ck "$label: .update-state" "$5" "$(marker .update-state)"
  ck "$label: restarts" "$6" "$(calls restart)"
  ck "$label: uv calls" "$7" "$(calls uv)"
  if [ -n "$8" ]; then
    ck "$label: log ($8)" 1 "$(grep -Fc -- "$8" "$HOME/tick.log" || true)"
  else ck "$label: silent" '' "$(cat "$HOME/tick.log")"; fi
  # Verify every dependency call's arguments, including rollback calls.
  ck "$label: uv sync --no-dev" "$7" "$(grep -Ec '^[0-9a-f]+ sync --no-dev$' "$HOME/uv.calls" || true)"
  if [ "$fails" != 0 ]; then cat "$HOME/tick.log"; fi
}

# ---- 1. Mutable main (even with an unrelated tag) never reaches the service.
new_case no-tags
release unrelated-tag 02
git -C "$A2W_REPO" push -q origin "$TARGET:refs/heads/main"
run_tick
check_tick '1 no release' 0 "$BASE" '<absent>' '<absent>' 0 0 'not deploying from mutable main'

# ---- 2. A new release applies dependencies, restarts, passes health, and marks completion.
new_case deploy
release release-test-1 02
run_tick
check_tick '2 deploy' 0 "$TARGET" "$TARGET" '<absent>' 1 1 "healthy on $TARGET"
ck '2 restart runs target' "$TARGET" "$(cat "$HOME/restart.calls")"
ck '2 health check' 1 "$(calls curl)"

# ---- 3. The completed marker makes the next tick a silent no-op.
run_tick
check_tick '3 already deployed' 0 "$TARGET" "$TARGET" '<absent>' 0 0 ''

# ---- 4. Reset happened, but apply was interrupted before completion; stale state is cleared.
new_case resume
release release-resume 02
git -C "$A2W_REPO" reset --hard -q "$TARGET"
printf '%s\n' "$TARGET" > "$A2W_REPO/heatpump-bridge/.update-state"
run_tick
check_tick '4 resume' 0 "$TARGET" "$TARGET" '<absent>' 1 1 'finishing the interrupted apply'
ck '4 resumed health check' 1 "$(calls curl)"

# ---- 5. Failed health rolls back and retains both the old marker and the parked target.
new_case health-failure
release release-unhealthy 02
BAD="$TARGET"
printf '%s\n' "$BASE" > "$A2W_REPO/heatpump-bridge/.deployed"
printf '1\n' > "$HOME/curl.exit"
run_tick
check_tick '5 health failure' 1 "$BASE" "$BASE" "$BAD" 2 2 "HEALTH CHECK FAILED on $BAD"
ck '5 all health retries' 30 "$(calls curl)"
ck '5 uv applies target then previous' "$(printf '%s sync --no-dev\n%s sync --no-dev' "$BAD" "$BASE")" "$(cat "$HOME/uv.calls")"
ck '5 restarts target then previous' "$(printf '%s\n%s' "$BAD" "$BASE")" "$(cat "$HOME/restart.calls")"
run_tick
check_tick '5 next tick parked' 0 "$BASE" "$BASE" "$BAD" 0 0 'previously failed its health check'
ck '5 parked tick skips health' 0 "$(calls curl)"

# ---- 6. A newer release supersedes the parked target and deploys normally.
git -C "$A2W_REPO" reset --hard -q "$BAD"
release release-recovery 03
git -C "$A2W_REPO" reset --hard -q "$BASE"
printf '0\n' > "$HOME/curl.exit"
run_tick
check_tick '6 newer release' 0 "$TARGET" "$TARGET" '<absent>' 1 1 "healthy on $TARGET"

# ---- 7. The newest tag is on a divergent branch, not a descendant of running HEAD.
new_case forward-only
release release-running 02
RUNNING="$TARGET"
release release-divergent 03
git -C "$A2W_REPO" reset --hard -q "$RUNNING"
printf '%s\n' "$RUNNING" > "$A2W_REPO/heatpump-bridge/.deployed"
printf '%s\n' "$BASE" > "$A2W_REPO/heatpump-bridge/.update-state"
run_tick
check_tick '7 forward only' 0 "$RUNNING" "$RUNNING" "$BASE" 0 0 'refusing backward deploy'
ck '7 no health check' 0 "$(calls curl)"

# ---- 8. CURRENT BEHAVIOUR / OWNER QUESTION: uv failure parks a tag even though
# no health check ran. The next tick calls it a failed health check and never retries.
new_case uv-failure
release release-sync-failure 02
printf '%s\n' "$BASE" > "$A2W_REPO/heatpump-bridge/.deployed"
printf '1\n' > "$HOME/uv.exit"
run_tick
check_tick '8 uv failure' 1 "$BASE" "$BASE" "$TARGET" 1 2 "APPLY FAILED for $TARGET"
ck '8 uv rollback applies previous' "$(printf '%s sync --no-dev\n%s sync --no-dev' "$TARGET" "$BASE")" "$(cat "$HOME/uv.calls")"
ck '8 rollback restarts previous' "$BASE" "$(cat "$HOME/restart.calls")"
ck '8 health never ran' 0 "$(calls curl)"
run_tick
check_tick '8 PINNED: uv failure is parked' 0 "$BASE" "$BASE" "$TARGET" 0 0 'previously failed its health check'
ck '8 parked tick still skips health' 0 "$(calls curl)"

# ---- 9. A custom glob ignores a newer release outside its namespace.
new_case tag-glob
release candidate-allowed 02
ALLOWED="$TARGET"
git -C "$A2W_REPO" reset --hard -q "$ALLOWED"
release release-ignored 03
git -C "$A2W_REPO" reset --hard -q "$BASE"
export A2W_TAG_GLOB='candidate-*'
run_tick
check_tick '9 custom glob' 0 "$ALLOWED" "$ALLOWED" '<absent>' 1 1 'release candidate-allowed ->'

# ---- 10. Authorization is confined to the disposable HOME and stays idempotent.
new_case authorized-key
run_tick
check_tick '10 key first tick' 0 "$BASE" '<absent>' '<absent>' 0 0 'not deploying from mutable main'
KEY='ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIE5bF2EI8oxWj40ITI/MQV8B/9T/Hl0WMMvGZFgNa/J8 6bb-bridge-deploy'
ck '10 authorized_keys has exactly the deploy key' "$KEY" "$(cat "$HOME/.ssh/authorized_keys")"
run_tick
check_tick '10 key second tick' 0 "$BASE" '<absent>' '<absent>' 0 0 'not deploying from mutable main'
ck '10 authorized_keys remains one line' 1 "$(wc -l < "$HOME/.ssh/authorized_keys" | tr -d '[:space:]')"
ck '10 key is not duplicated or changed' "$KEY" "$(cat "$HOME/.ssh/authorized_keys")"

[ "$fails" = 0 ] && echo 'pi-update.test: all passed' || { echo 'pi-update.test: FAILURES'; exit 1; }
