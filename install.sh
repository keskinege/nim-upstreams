#!/usr/bin/env bash
# Install the upstream-status page on a NIM host.
#
#   sudo ./install.sh              # install + reload nginx
#   sudo ./install.sh --check      # preflight only, change nothing
#   sudo ./install.sh --uninstall  # remove files, location and reload
#
# Nothing is generated and nothing is overwritten outside the two paths this
# script owns:
#   /var/www/nms/ui/overview/upstreams/{index.html,standalone.html,app.js,app.css,fonts/,img/}
#   /etc/nms/nginx/locations/zz-upstreams-status.conf
#
# It refuses to run if NIM's apigw no longer includes the locations directory,
# because then the page would 404 with no clue why.
set -euo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
NIM_WEB_ROOT=${NIM_WEB_ROOT:-/var/www/nms}
LOCATIONS_DIR=${LOCATIONS_DIR:-/etc/nms/nginx/locations}
DEST="$NIM_WEB_ROOT/ui/overview/upstreams"
CONF="$LOCATIONS_DIR/zz-upstreams-status.conf"
NGINX_CONF=${NGINX_CONF:-/etc/nginx/nginx.conf}

log()  { printf '\033[0;34m[*]\033[0m %s\n' "$*"; }
ok()   { printf '\033[0;32m[+]\033[0m %s\n' "$*"; }
warn() { printf '\033[0;33m[!]\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[0;31m[x]\033[0m %s\n' "$*" >&2; exit 1; }

need_root() {
    [ "$(id -u)" -eq 0 ] || die "run as root (sudo $0)"
}

reload_nginx() {
    if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet nginx; then
        systemctl reload nginx
    else
        nginx -s reload
    fi
    ok "nginx reloaded"
}

check_nim_layout() {
    command -v nginx >/dev/null 2>&1 || die "nginx not found -- is this a NIM host?"
    [ -d "$NIM_WEB_ROOT" ] || die "$NIM_WEB_ROOT missing -- this does not look like a NIM apigw host"

    # The include is what makes the snippet reachable. If upstream ever moves it
    # out of the server block, the page would silently 404, so fail loudly here.
    #
    # Counted, not `grep -q`: with `set -o pipefail`, grep -q exits on the first
    # match, nginx takes SIGPIPE, and the pipeline reports failure even though the
    # line was found. That made the check pass on one host and fail on another.
    local have_include
    have_include=$(nginx -T 2>/dev/null | grep -c 'locations/\*\.conf' || true)
    [ "${have_include:-0}" -ge 1 ] \
        || die "nginx config has no 'include ${LOCATIONS_DIR}/*.conf' -- NIM's apigw layout changed; add the location manually"
    mkdir -p "$LOCATIONS_DIR"
}

# Everything the install depends on, checked without changing anything. Shared by
# --check and the install so the two cannot drift.
preflight() {
    need_root
    check_nim_layout
    ok "preflight passed: nginx, $NIM_WEB_ROOT, $LOCATIONS_DIR, locations include"
}

do_install() {
    preflight

    log "installing page to $DEST"
    install -d -m 0755 "$DEST"
    install -m 0644 "$SCRIPT_DIR/site/index.html"      "$DEST/index.html"
    install -m 0644 "$SCRIPT_DIR/site/standalone.html" "$DEST/standalone.html"
    install -m 0644 "$SCRIPT_DIR/site/app.js"     "$DEST/app.js"
    install -m 0644 "$SCRIPT_DIR/site/app.css"    "$DEST/app.css"
    install -d -m 0755 "$DEST/fonts"
    install -m 0644 "$SCRIPT_DIR"/site/fonts/inter-*.woff2 "$DEST/fonts/"
    install -d -m 0755 "$DEST/img"
    install -m 0644 "$SCRIPT_DIR"/site/img/*.png "$DEST/img/"

    log "installing location to $CONF"
    install -m 0644 "$SCRIPT_DIR/nginx/upstreams-status.conf" "$CONF"

    # nginx -t catches a bad snippet before the reload makes it live.
    nginx -t
    reload_nginx

    # Verify, rather than assume: the files are there and nginx actually loaded
    # the location. Without this a silent include change would look like success.
    [ -f "$DEST/index.html" ] || die "index.html missing at $DEST"
    local loaded
    loaded=$(nginx -T 2>/dev/null | grep -c 'location /ui/overview/upstreams/' || true)
    [ "${loaded:-0}" -ge 1 ] || die "nginx did not load the location from $CONF"
    ok "ready at https://$(hostname -f 2>/dev/null || hostname)/ui/overview/upstreams/"
}

do_uninstall() {
    need_root
    rm -f "$CONF"
    rm -rf "$DEST"
    nginx -t && reload_nginx
    ok "removed $DEST and $CONF"
}

case "${1:-}" in
    --check|-c)     preflight ;;
    --uninstall|-u) do_uninstall ;;
    --help|-h)      awk 'NR>1 && /^set -euo/ {exit} NR>1 {sub(/^# ?/, ""); print}' "$0" ;;
    "")             do_install ;;
    *)              die "unknown argument: $1 (try --help)" ;;
esac
