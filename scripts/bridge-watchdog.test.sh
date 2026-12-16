#!/usr/bin/env bash
# @purpose Pin the bridge watchdog's restart/reboot ladder with offline command stubs.
# Run: bash scripts/bridge-watchdog.test.sh (no root, network, or real systemctl).
set -euo pipefail

REPO_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
WATCHDOG="$REPO_DIR/heatpump-bridge/deploy/bridge-watchdog.sh"
BASH_BIN=$(command -v bash)
command -v python3 >/dev/null
TEST_DIR=$(mktemp -d "${TMPDIR:-/tmp}/bridge-watchdog.test.XXXXXX")
trap 'rm -rf "$TEST_DIR"' EXIT
trap 'exit 1' HUP INT TERM
STUB_DIR="$TEST_DIR/bin"
CONTROL="$TEST_DIR/control"
STATE_DIR="$TEST_DIR/state"
mkdir -p "$STUB_DIR" "$CONTROL" "$STATE_DIR"

# Only these stubs handle the watchdog's systemctl/curl/date calls. Unexpected
# arguments fail locally; no stub delegates to the real command. python3 is real.
cat > "$STUB_DIR/systemctl" <<'STUB'
#!/usr/bin/env bash
# @purpose Stub service status and record every watchdog restart/reboot offline.
set -euo pipefail
case "$*" in
    "is-active --quiet $SERVICE")
        read -r rc < "$WATCHDOG_TEST_CONTROL/service_rc"
        exit "$rc"
        ;;
    "restart $SERVICE"|"reboot")
        printf '%s\n' "$*" >> "$WATCHDOG_TEST_CONTROL/systemctl.log"
        ;;
    *) printf 'unexpected systemctl arguments: %s\n' "$*" >&2; exit 99 ;;
esac
STUB
cat > "$STUB_DIR/curl" <<'STUB'
#!/usr/bin/env bash
# @purpose Return a controlled health body/exit code without opening a connection.
set -euo pipefail
[ "$*" = "-m 10 -s $HEALTH_URL" ] || exit 99
printf 'probe\n' >> "$WATCHDOG_TEST_CONTROL/curl.log"
cat "$WATCHDOG_TEST_CONTROL/body"
read -r rc < "$WATCHDOG_TEST_CONTROL/curl_rc"
exit "$rc"
STUB
cat > "$STUB_DIR/date" <<'STUB'
#!/usr/bin/env bash
# @purpose Supply the watchdog's clock from an epoch control file.
set -euo pipefail
[ "$*" = '+%s' ] || exit 99
cat "$WATCHDOG_TEST_CONTROL/epoch"
STUB
chmod +x "$STUB_DIR/systemctl" "$STUB_DIR/curl" "$STUB_DIR/date"

fails=0
assertions=0
expect() { # label, expected, actual
    assertions=$((assertions + 1))
    if [ "$2" = "$3" ]; then
        printf 'PASS %s\n' "$1"
    else
        printf 'FAIL %s: expected %q, got %q\n' "$1" "$2" "$3"
        fails=$((fails + 1))
    fi
}

# Use a realistic epoch, beyond the initial six-hour cooldown from last_reboot=0.
T0=1800000000
TEST_SERVICE=watchdog-test-bridge
TEST_URL=http://watchdog.invalid/health
RESTART_LOG="restart $TEST_SERVICE"
REBOOT_LOG="$RESTART_LOG"$'\nreboot'
OFFLINE='{"pumps_total":2,"pumps_fresh":0}'
HEALTHY='{"pumps_total":2,"pumps_fresh":1}'

reset_case() {
    rm -f "$STATE_DIR/state"
    printf '0\n' > "$CONTROL/service_rc"
    printf '0\n' > "$CONTROL/curl_rc"
    printf '%s' "$OFFLINE" > "$CONTROL/body"
    : > "$CONTROL/systemctl.log"
    : > "$CONTROL/curl.log"
    reboot_enabled=1
}

seed_state() { # bad_since, restarts, last_reboot
    printf 'bad_since=%s\nrestarts=%s\nlast_reboot=%s\n' "$1" "$2" "$3" > "$STATE_DIR/state"
}

step() { # label, epoch, cumulative action log, bad_since, restarts, last_reboot, output, [stderr fragment]
    local label="$1" rc=0 expected_state actual_state stderr
    printf '%s\n' "$2" > "$CONTROL/epoch"
    PATH="$STUB_DIR:$PATH" WATCHDOG_TEST_CONTROL="$CONTROL" \
        HEALTH_URL="$TEST_URL" SERVICE="$TEST_SERVICE" STATE_DIR="$STATE_DIR" \
        RESTART_AFTER_MIN=45 API_DEAD_RESTART_MIN=15 REBOOT_AFTER_MIN=120 \
        REBOOT_COOLDOWN_H=6 REBOOT_ENABLED="$reboot_enabled" \
        "$BASH_BIN" "$WATCHDOG" > "$CONTROL/stdout" 2> "$CONTROL/stderr" || rc=$?
    expect "$label: exit status" 0 "$rc"
    expect "$label: systemctl actions" "$3" "$(cat "$CONTROL/systemctl.log")"
    expected_state=$(printf 'bad_since=%s\nrestarts=%s\nlast_reboot=%s' "$4" "$5" "$6")
    actual_state='<missing state file>'
    if [ -f "$STATE_DIR/state" ]; then actual_state=$(cat "$STATE_DIR/state"); fi
    expect "$label: complete state" "$expected_state" "$actual_state"
    expect "$label: output" "$7" "$(cat "$CONTROL/stdout")"
    stderr=$(cat "$CONTROL/stderr")
    if [ -n "${8:-}" ]; then
        case "$stderr" in
            *"$8"*) expect "$label: current warning" "$8" "$8" ;;
            *) expect "$label: current warning" "$8" "$stderr" ;;
        esac
    else
        expect "$label: stderr" "" "$stderr"
    fi
}

# Intentional stops clear a tracked spell and preserve the last reboot. No probe.
reset_case
seed_state "$T0" 1 "$((T0 - 3600))"
printf '3\n' > "$CONTROL/service_rc"
step 'stopped service' "$((T0 + 120 * 60))" '' '' 0 "$((T0 - 3600))" \
    'recovered: pumps reachable again (bad for 120 min, 1 restart(s))'
expect 'stopped service: no health probe' '' "$(cat "$CONTROL/curl.log")"

reset_case
seed_state "$T0" 1 "$((T0 - 3600))"
printf '%s' "$HEALTHY" > "$CONTROL/body"
step 'one fresh pump recovers' "$((T0 + 60 * 60))" '' '' 0 "$((T0 - 3600))" \
    'recovered: pumps reachable again (bad for 60 min, 1 restart(s))'
step 'healthy with cleared state' "$((T0 + 61 * 60))" '' '' 0 "$((T0 - 3600))" ''

reset_case
seed_state "$T0" 1 0
printf '%s' '{"pumps_total":0,"pumps_fresh":0}' > "$CONTROL/body"
step 'no configured pumps is ok' "$((T0 + 120 * 60))" '' '' 0 0 \
    'recovered: pumps reachable again (bad for 120 min, 1 restart(s))'

# Main ladder: the restart is once per bad spell; reboot resets the spell.
reset_case
step 'all_offline starts tracking' "$T0" '' "$T0" 0 0 \
    'unhealthy (all_offline) — started tracking'
step 'all_offline at 44 min' "$((T0 + 44 * 60))" '' "$T0" 0 0 \
    'all_offline for 44 min (restarts=0) — waiting'
step 'all_offline at 45 min' "$((T0 + 45 * 60))" "$RESTART_LOG" "$T0" 1 0 \
    "all_offline for 45 min — restarting $TEST_SERVICE (rung 2)"
step 'all_offline at 60 min' "$((T0 + 60 * 60))" "$RESTART_LOG" "$T0" 1 0 \
    'all_offline for 60 min (restarts=1) — waiting'
step 'all_offline at 119 min' "$((T0 + 119 * 60))" "$RESTART_LOG" "$T0" 1 0 \
    'all_offline for 119 min (restarts=1) — waiting'
FIRST_REBOOT=$((T0 + 120 * 60))
step 'all_offline at 120 min' "$FIRST_REBOOT" "$REBOOT_LOG" '' 0 "$FIRST_REBOOT" \
    'all_offline for 120 min despite 1 restart(s) — rebooting the Pi (rung 3)'

# The next spell is old enough to reboot at two hours, but cooldown wins until
# exactly six hours since the previous reboot. Keep the cumulative action log.
NEXT_SPELL=$((FIRST_REBOOT + 60))
TWO_RESTARTS="$REBOOT_LOG"$'\n'"$RESTART_LOG"
step 'fresh spell after reboot' "$NEXT_SPELL" "$REBOOT_LOG" "$NEXT_SPELL" 0 "$FIRST_REBOOT" \
    'unhealthy (all_offline) — started tracking'
step 'fresh spell restarts during cooldown' "$((NEXT_SPELL + 45 * 60))" "$TWO_RESTARTS" "$NEXT_SPELL" 1 "$FIRST_REBOOT" \
    "all_offline for 45 min — restarting $TEST_SERVICE (rung 2)"
step '120 min spell inside cooldown' "$((NEXT_SPELL + 120 * 60))" "$TWO_RESTARTS" "$NEXT_SPELL" 1 "$FIRST_REBOOT" \
    'all_offline for 120 min (restarts=1) — waiting'
step 'one second before cooldown expires' "$((FIRST_REBOOT + 6 * 3600 - 1))" "$TWO_RESTARTS" "$NEXT_SPELL" 1 "$FIRST_REBOOT" \
    'all_offline for 358 min (restarts=1) — waiting'
step 'exactly six hour cooldown' "$((FIRST_REBOOT + 6 * 3600))" "$TWO_RESTARTS"$'\nreboot' '' 0 "$((FIRST_REBOOT + 6 * 3600))" \
    'all_offline for 359 min despite 1 restart(s) — rebooting the Pi (rung 3)'

# A late first check must take rung 2 before rung 3, even past 120 minutes.
reset_case
seed_state "$T0" 0 0
step '120 min requires a prior restart' "$((T0 + 120 * 60))" "$RESTART_LOG" "$T0" 1 0 \
    "all_offline for 120 min — restarting $TEST_SERVICE (rung 2)"

reset_case
reboot_enabled=0
step 'reboots disabled starts tracking' "$T0" '' "$T0" 0 0 \
    'unhealthy (all_offline) — started tracking'
step 'reboots disabled still restarts' "$((T0 + 45 * 60))" "$RESTART_LOG" "$T0" 1 0 \
    "all_offline for 45 min — restarting $TEST_SERVICE (rung 2)"
step 'reboots disabled at 120 min' "$((T0 + 120 * 60))" "$RESTART_LOG" "$T0" 1 0 \
    'all_offline for 120 min (restarts=1) — waiting'
step 'reboots disabled beyond cooldown' "$((T0 + 12 * 3600))" "$RESTART_LOG" "$T0" 1 0 \
    'all_offline for 720 min (restarts=1) — waiting'

# All three API failure shapes use the shorter 15-minute restart threshold.
for failure in curl_exit empty_body non_json; do
    reset_case
    case "$failure" in
        curl_exit)
            printf '7\n' > "$CONTROL/curl_rc"
            printf '%s' "$HEALTHY" > "$CONTROL/body"
            ;;
        empty_body) : > "$CONTROL/body" ;;
        non_json) printf '%s' '<html>Service unavailable</html>' > "$CONTROL/body" ;;
    esac
    step "$failure starts tracking api_dead" "$T0" '' "$T0" 0 0 \
        'unhealthy (api_dead) — started tracking'
    step "$failure at 14 min" "$((T0 + 14 * 60))" '' "$T0" 0 0 \
        'api_dead for 14 min (restarts=0) — waiting'
    step "$failure at 15 min" "$((T0 + 15 * 60))" "$RESTART_LOG" "$T0" 1 0 \
        "api_dead for 15 min — restarting $TEST_SERVICE (rung 2)"
    step "$failure at 45 min has no second restart" "$((T0 + 45 * 60))" "$RESTART_LOG" "$T0" 1 0 \
        'api_dead for 45 min (restarts=1) — waiting'
done

# Without curl -f a 503 still returns its JSON body and transport exit status 0.
# The stub's exact argument check also guards against introducing -f by accident.
reset_case
printf '%s' '{"ok":false,"pumps_total":2,"pumps_fresh":0}' > "$CONTROL/body"
step '503-style JSON starts tracking all_offline' "$T0" '' "$T0" 0 0 \
    'unhealthy (all_offline) — started tracking'
step '503-style JSON at 15 min waits' "$((T0 + 15 * 60))" '' "$T0" 0 0 \
    'all_offline for 15 min (restarts=0) — waiting'
step '503-style JSON at 45 min restarts' "$((T0 + 45 * 60))" "$RESTART_LOG" "$T0" 1 0 \
    "all_offline for 45 min — restarting $TEST_SERVICE (rung 2)"

# Interrupted state writes: defaults supply missing fields. A partial file with
# bad_since still present retains that timestamp, rather than resetting it.
reset_case
: > "$STATE_DIR/state"
step 'empty state starts fresh' "$T0" '' "$T0" 0 0 \
    'unhealthy (all_offline) — started tracking'
reset_case
printf 'bad_since=' > "$STATE_DIR/state"
step 'truncated empty bad_since starts fresh' "$T0" '' "$T0" 0 0 \
    'unhealthy (all_offline) — started tracking'
reset_case
printf 'bad_since=%s\n' "$T0" > "$STATE_DIR/state"
step 'truncated state retains a saved timestamp' "$((T0 + 44 * 60))" '' "$T0" 0 0 \
    'all_offline for 44 min (restarts=0) — waiting'

# Current quirk: an empty restarts value warns in integer comparisons, takes no
# action even after 120 minutes, and is normalized to 0 when state is saved.
reset_case
seed_state "$T0" '' 0
# The warning's wording depends on the bash version: 5.2 says "integer expression
# expected", 5.3 (GitHub's runners) says "integer expected". Match the shared part.
step 'empty restarts does not crash or act' "$((T0 + 120 * 60))" '' "$T0" 0 0 \
    'all_offline for 120 min (restarts=) — waiting' ': integer '

if [ "$fails" -ne 0 ]; then
    printf 'FAIL bridge-watchdog.test.sh: %s of %s assertions failed\n' "$fails" "$assertions"
    exit 1
fi
printf 'PASS bridge-watchdog.test.sh: all %s assertions passed\n' "$assertions"
