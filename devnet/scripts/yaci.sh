# Yaci DevKit launcher shim — one entry point for a devnet that may not run here.
#
# The blueprint is Plutus V3, so the devnet must be **Conway**-capable. Only Yaci
# DevKit 0.12+ is: its node is recent enough to publish PlutusV3 cost models. The
# Docker image (`bloxbean/yaci-devkit:0.0.1-preview2`, yaci-cli 0.0.15) still
# ships a Babbage-era node and cannot evaluate this contract at all.
#
# Yaci DevKit 0.12 is distributed as a **native Linux/macOS binary**
# (`yaci-cli`) — there is no Windows build and the npm wrapper refuses to run
# there. On Windows this script therefore forwards every command to WSL2, where
# the devnet listens on localhost and is reachable from Windows. Only the devnet
# itself lives in WSL; the probes and the test suites still run on the host.
#
# Commands (all relative to this directory — the component root):
#   sh scripts/yaci.sh bin                  # print the launcher that would run
#   sh scripts/yaci.sh up [args...]         # run it in the foreground (Ctrl-C)
#   sh scripts/yaci.sh start [args...]      # run it detached, logging to
#                                           #   .yaci-devnet.log here
#   sh scripts/yaci.sh log [lines]          # tail that log (default 80)
#   sh scripts/yaci.sh stop                 # stop the devnet and its components
#
# Launcher resolution order:
#   1. $YACI_CLI           explicit path (must be visible to the host that runs
#                          the devnet: a WSL path when the host is Windows)
#   2. yaci-cli on PATH    native 0.12+ distribution
#   3. yaci-devkit on PATH the npm wrapper (Linux/macOS only)
#   4. ~/yaci/*/yaci-cli   the usual place the 0.12 archive is unpacked into
set -eu

LOG=".yaci-devnet.log"

# --- Where the devnet can run ----------------------------------------------
case "$(uname -s)" in
MINGW* | MSYS* | CYGWIN*) YACI_REMOTE=wsl ;;
*) YACI_REMOTE="" ;;
esac

quote_args() {
  for arg in "$@"; do
    printf " '%s'" "$(printf '%s' "$arg" | sed "s/'/'\\\\''/g")"
  done
}

# --- Windows: forward to WSL2 ----------------------------------------------
# `wsl --cd` translates this (Windows) directory, so `scripts/yaci.sh` stays
# resolvable inside WSL. Only `start` is special-cased: it must not detach
# inside WSL, because the process dies with the WSL session that spawned it.
# Keeping one `wsl.exe` alive on this side for the devnet's lifetime does the
# job — and it exits on its own when the devnet stops.
if [ -n "$YACI_REMOTE" ] && [ -z "${YACI_ON_HOST:-}" ]; then
  if command -v cygpath >/dev/null 2>&1; then
    yaci_dir="$(cygpath -w "$PWD")"
  else
    yaci_dir="$PWD"
  fi

  if [ "${1:-}" = "start" ]; then
    shift
    [ "$#" -gt 0 ] || set -- --enable-yaci-store
    : >"$LOG"
    nohup wsl --cd "$yaci_dir" -e bash -lc \
      "YACI_ON_HOST=1 bash scripts/yaci.sh up$(quote_args "$@")" >>"$LOG" 2>&1 &
    exit 0
  fi

  exec wsl --cd "$yaci_dir" -e bash -lc \
    "YACI_ON_HOST=1 bash scripts/yaci.sh$(quote_args "$@")"
fi

# --- Launcher resolution (on the devnet host) -------------------------------
# Prints the command to run, or fails when Yaci DevKit 0.12 is not installed.
resolve_launcher() {
  if [ -n "${YACI_CLI:-}" ]; then
    printf '%s\n' "$YACI_CLI"
    return 0
  fi
  if command -v yaci-cli >/dev/null 2>&1; then
    command -v yaci-cli
    return 0
  fi
  if command -v yaci-devkit >/dev/null 2>&1; then
    command -v yaci-devkit
    return 0
  fi
  for candidate in "$HOME"/yaci/*/yaci-cli; do
    if [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

not_installed() {
  cat >&2 <<'EOF'
✗ Yaci DevKit 0.12 (yaci-cli) is not installed on this machine.

  The blueprint is Plutus V3, so a Conway-capable devnet is required. Yaci
  DevKit 0.12 is the first release that is (the Docker image is Babbage-era and
  cannot run this contract).

  Install it (Linux or WSL2 Ubuntu; there is no Windows build):
    1. Download yaci-cli 0.12 from https://github.com/bloxbean/yaci-devkit/releases
    2. Unpack it and either put `yaci-cli` on your PATH or point at it:
         export YACI_CLI="$HOME/yaci/yaci-cli-0.12.0/yaci-cli"
    3. On Windows, do this inside WSL2 — this script forwards to it.

  See devnet/README.md.
EOF
  exit 1
}

# Unpacked distributions keep config/application.properties next to the binary
# and resolve it relative to the working directory, so run from there.
run_launcher() {
  launcher="$(resolve_launcher)" || not_installed
  launcher_dir="$(cd "$(dirname "$launcher")" && pwd)"
  if [ -f "$launcher_dir/config/application.properties" ]; then
    cd "$launcher_dir"
    launcher="./$(basename "$launcher")"
  fi
  exec "$launcher" "$@"
}

start() {
  [ "$#" -gt 0 ] || set -- --enable-yaci-store
  : >"$LOG"
  # Its own process group, so `stop` can signal the CLI and everything it
  # supervises at once. Nothing on the host keeps the log open: the devnet holds
  # it for as long as it runs.
  if command -v setsid >/dev/null 2>&1; then
    nohup setsid bash "$0" up "$@" >>"$LOG" 2>&1 </dev/null &
  else
    nohup bash "$0" up "$@" >>"$LOG" 2>&1 </dev/null &
  fi
}

show_log() {
  tail -n "${1:-80}" "$LOG" 2>/dev/null || true
}

stop() {
  # yaci-cli supervises the node and restarts it, so it goes first: TERM, wait
  # for a clean shutdown, then KILL. Only the exact process name, so this never
  # matches (and kills) the shell that is running it.
  pids="$(pgrep -x yaci-cli 2>/dev/null || true)"
  if [ -n "$pids" ]; then kill -TERM $pids 2>/dev/null || true; fi
  waited=0
  while pgrep -x yaci-cli >/dev/null 2>&1 && [ "$waited" -lt 15 ]; do
    sleep 1
    waited=$((waited + 1))
  done
  pids="$(pgrep -x yaci-cli 2>/dev/null || true)"
  if [ -n "$pids" ]; then kill -KILL $pids 2>/dev/null || true; fi
  # The components (cardano-node, submit-api, ogmios, yaci-store, yano) are
  # started from ~/.yaci-cli and outlive the CLI. The bracket keeps this command
  # line from matching its own pattern. yaci-store alone can take a few seconds
  # to honour TERM (it drains its indexer), so escalate to KILL.
  pkill -TERM -f "[.]yaci-cli/" 2>/dev/null || true
  waited=0
  while pgrep -f "[.]yaci-cli/" >/dev/null 2>&1 && [ "$waited" -lt 10 ]; do
    sleep 1
    waited=$((waited + 1))
  done
  pkill -KILL -f "[.]yaci-cli/" 2>/dev/null || true
  # The npm wrapper's PID file would make a later run kill a recycled PID.
  if [ -f "$HOME/.yaci-cli/yaci-cli.pid" ]; then
    stale="$(cat "$HOME/.yaci-cli/yaci-cli.pid")"
    if ! kill -0 "$stale" 2>/dev/null; then rm -f "$HOME/.yaci-cli/yaci-cli.pid"; fi
  fi
}

command="${1:-}"
[ "$#" -gt 0 ] && shift
case "$command" in
bin) resolve_launcher || not_installed ;;
up) run_launcher up "$@" ;;
start) start "$@" ;;
log) show_log "${1:-80}" ;;
stop) stop ;;
*)
  echo "usage: sh scripts/yaci.sh {bin|up|start|log|stop} [args...]" >&2
  exit 2
  ;;
esac
