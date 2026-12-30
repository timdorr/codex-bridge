#!/usr/bin/env bash
set -euo pipefail

# A shell opened before the move to task-local dotenv may still have these exported.
unset CONTROL_PLANE_API_KEY TUNNEL_ID

# Serialize the foreground command and any login or systemd launches for this user.
state="$HOME/.local/state/codex-bridge"
mkdir -p -m 700 "$state"
exec 9<"$state"
if ! flock -n 9; then
  echo 'Another codex-bridge supervisor is running.' >&2
  exit 1
fi

config=$(node -e "import('./src/config.ts').then(({ port, socket }) => console.log(port, socket))")
read -r port socket <<< "$config"

# Only the service may start a missing default daemon. A failed probe alone does not mean it is absent.
ensure_daemon() {
  if [[ $socket != "${CODEX_HOME:-$HOME/.codex}/app-server-control/app-server-control.sock" ]]; then
    until [[ -S $socket ]]; do sleep 3; done
    return
  fi

  if codex app-server daemon version >/dev/null 2>&1; then
    return
  fi
  if [[ -S $socket ]]; then
    local path listener
    path=$(realpath "$socket")
    listener=$(ss -H -xl "src $path")
    if [[ -n $listener ]]; then
      echo 'Codex is listening but not ready. Retry later.' >&2
      exit 1
    fi
  fi

  # Keep Codex outside the bridge unit and do not let it inherit the supervisor lock.
  local launch=()
  if [[ -n ${INVOCATION_ID:-} ]]; then
    launch=(systemd-run --user --scope)
  fi
  if ! "${launch[@]}" codex app-server daemon start 9<&- >/dev/null 2>&1; then
    echo 'Could not start the shared Codex daemon.' >&2
    exit 1
  fi
}

# An individual tunnel can still be draining after closing its listener.
tunnel='^([^ ]*/)?tunnel-client run .*--profile[= ]codex-bridge( |$)'
if [[ ${1:-} == --wait ]]; then
  echo 'Waiting for any foreground bridge and tunnel to exit.'
fi

while true; do
  listeners=$(ss -H -ltn "( sport = :$port or sport = :8080 )")
  if [[ -z $listeners ]] && ! pgrep -u "$UID" -f "$tunnel" >/dev/null; then
    break
  fi
  if [[ ${1:-} != --wait ]]; then
    echo "Bridge port $port, tunnel port 8080 or profile codex-bridge is already in use." >&2
    exit 1
  fi
  sleep 3
done

if [[ ${1:-} == --wait ]]; then
  ensure_daemon
fi

# Give each task its own process group so shutdown reaches pnpm and Node as well as mise.
children=()
shutdown() {
  trap '' INT TERM HUP
  for pid in "${children[@]}"; do
    kill -TERM -- "-$pid" 2>/dev/null || true
  done
  wait
}

trap shutdown EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

setsid mise run --raw start &
children+=("$!")
MCP_STARTUP_WAIT_TIMEOUT=30s setsid mise run --raw tunnel-run &
children+=("$!")

wait -n

# A clean child exit also needs a restart under Task Scheduler.
exit 1
