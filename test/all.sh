#!/usr/bin/env bash
# Everything that can run without touching the NIM host.
#
#   ./test/all.sh              # unit + layout + nginx snippet
#   NIM_URL=… ./test/all.sh --with-live   # also query a live NIM
#
# The browser test needs NIM_URL (a harness is started for it); it tolerates an
# instances last reported days ago, which exercises the stale/empty paths. Point
# it at a NIM with fresh data to exercise the healthy path:
#
#   NIM_URL=https://127.0.0.1:18443 NIM_IDENTITY_USER=admin@example.com \
#     PAGE_PATH='/?window=-5m' node test/browser.mjs
set -euo pipefail

ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd "$ROOT"

log()  { printf '\n\033[0;34m[*]\033[0m %s\n' "$*"; }

# The browser steps need an API behind the harness. Default to the captured
# fixture so the suite is deterministic and needs no NIM; --with-live requires a
# real NIM_URL.
LIVE=0
[ "${1:-}" = "--with-live" ] && LIVE=1
if [ "$LIVE" = "1" ]; then
    : "${NIM_URL:?--with-live needs NIM_URL=https://your-nim}"
elif [ -z "${NIM_URL:-}" ]; then
    NIM_URL=mock
fi
export NIM_URL

log "unit: parse/sort/stale/format + CLI output formats"
node --test test/

log "nginx: snippet is valid and serves the page"
./test/nginx.sh | tail -12

log "installer: install.sh against a NIM-shaped host (systemd/VM layout)"
./test/install-vm.sh | tail -6

log "browser: rendered (api -> $NIM_URL)"
node test/browser.mjs

log "browser: same page at its real mount path (/ui/overview/upstreams/)"
PAGE_PATH="/ui/overview/upstreams/standalone.html?window=-7d" node test/browser.mjs | tail -4

if [ "$LIVE" = "1" ]; then
    log "live: API contract (5m)"
    node test/live.mjs
    log "live: API contract (7d)"
    NIM_WINDOW=-7d node test/live.mjs | head -20
fi

printf '\n\033[0;32m[+]\033[0m all checks passed\n'
