#!/usr/bin/env bash
# Exercise install.sh against a NIM-shaped nginx -- the layout a systemd/VM NIM
# has, recreated in a container so the installer can be run for real without a
# VM:
#
#   root /var/www/nms, and a server block that ends with
#   include /etc/nms/nginx/locations/*.conf;
#
# What this proves and what it cannot:
#   proves   install.sh's file placement, its preflight, `nginx -t`, the reload,
#            the served page, the redirect from the old path, the SPA fallback for
#            unknown paths, and that --uninstall leaves nginx working
#   cannot   prove that a real NIM package ships exactly this layout. install.sh
#            checks that at runtime and refuses to run otherwise, so a mismatch
#            fails loudly on the host rather than silently here.
#
#   ./test/install-vm.sh              # IMAGE=nginx:alpine by default
set -euo pipefail

ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
IMAGE=${IMAGE:-nginx:1.27}   # Debian-based: NIM hosts have bash
PORT=${PORT:-8911}
CONTAINER=nim-vm-install-test

# Colima/Docker Desktop only shares some host paths; $HOME is one of them, a VM
# temp dir is not (it would be mounted empty). The same applies to the repository
# itself: a clone under /tmp or a CI workdir is outside the shared paths, so mount
# a copy of the installer's inputs from under $HOME rather than $ROOT directly.
mkdir -p "$HOME/.cache"
WORK=$(mktemp -d "$HOME/.cache/nim-install-vm.XXXXXX")

mkdir -p "$WORK/src"
cp -R "$ROOT/install.sh" "$ROOT/site" "$ROOT/nginx" "$WORK/src/"
chmod +x "$WORK/src/install.sh"

cleanup() {
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
    rm -rf "$WORK"
}
trap cleanup EXIT

log()  { printf '\033[0;34m[*]\033[0m %s\n' "$*"; }
ok()   { printf '\033[0;32m[+]\033[0m %s\n' "$*"; }
fail() { printf '\033[0;31m[x]\033[0m %s\n' "$*" >&2; exit 1; }

status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
title()  { curl -s "$@" | grep -oE '<title>[^<]*</title>' | head -1; }

expect() { # want actual label
    if [ "$1" != "$2" ]; then fail "$3: expected $1, got $2"; fi
    ok "$3 -> $2"
}

# --- a NIM apigw, reduced to the parts install.sh depends on ----------------
mkdir -p "$WORK/www/nms/ui" "$WORK/locations"
printf '<!doctype html><title>NGINX</title>SPA\n' > "$WORK/www/nms/ui/index.html"

cat > "$WORK/nginx.conf" <<'CONF'
events {}
http {
    include /etc/nginx/mime.types;
    default_type application/octet-stream;
    server {
        listen 8080;
        root /var/www/nms;
        # NIM's extension point, exactly as its own server block has it.
        include /etc/nms/nginx/locations/*.conf;
        location = / { return 302 /ui/; }
        # The SPA fallback that makes /ui a client-side route space.
        location /ui { try_files $uri $uri/ /ui/index.html; }
    }
}
CONF

log "starting a NIM-shaped nginx ($IMAGE)"
docker run -d --name "$CONTAINER" -p "127.0.0.1:$PORT:8080" \
    -v "$WORK/nginx.conf:/etc/nginx/nginx.conf:ro" \
    -v "$WORK/www:/var/www" \
    -v "$WORK/locations:/etc/nms/nginx/locations" \
    -v "$WORK/src:/src:ro" \
    "$IMAGE" >/dev/null

BASE="http://127.0.0.1:$PORT"
for _ in $(seq 1 40); do
    [ "$(status "$BASE/ui/")" = "200" ] && break
    sleep 0.25
done

# --- preflight must pass, and must change nothing ---------------------------
log "./install.sh --check"
docker exec "$CONTAINER" /src/install.sh --check \
    || fail "--check failed against a NIM-shaped host"
[ -z "$(ls -A "$WORK/locations")" ] || fail "--check wrote into the locations directory"
[ ! -d "$WORK/www/nms/ui/overview" ] || fail "--check created the page directory"
ok "--check passed and changed nothing"

# --- install ----------------------------------------------------------------
log "./install.sh"
docker exec "$CONTAINER" /src/install.sh >/dev/null 2>&1 \
    || fail "install.sh failed"

for f in index.html standalone.html app.js app.css img/nginx-logo.png fonts/inter-400.woff2; do
    docker exec "$CONTAINER" test -f "/var/www/nms/ui/overview/upstreams/$f" \
        || fail "install.sh did not place $f"
done
ok "all page files placed under /var/www/nms/ui/overview/upstreams/"

expect 200 "$(status "$BASE/ui/overview/upstreams/")" "page served"
case "$(title "$BASE/ui/overview/upstreams/")" in
    *"Upstreams"*) ok "served document is the status page" ;;
    *) fail "served document is not the status page: $(title "$BASE/ui/overview/upstreams/")" ;;
esac
expect 301 "$(status "$BASE/ui/overview/upstreams")" "slash-less path redirects"
expect 200 "$(status "$BASE/ui/overview/upstreams/app.css")" "app.css served"
expect 200 "$(status "$BASE/ui/overview/upstreams/fonts/inter-400.woff2")" "self-hosted font served"
expect 200 "$(status "$BASE/ui/overview/upstreams/img/nginx-logo.png")" "logo served"
expect 301 "$(status "$BASE/upstreams-status/")" "legacy path redirects"
expect 404 "$(status "$BASE/ui/overview/upstreams/nope.js")" "missing asset is 404"

# An unknown child of our page is a 404 from our own location, not a hand-off to
# the SPA: the page owns that subtree.
expect 404 "$(status "$BASE/ui/overview/upstreams/does-not-exist")" "unknown child of the page is 404"

# --- uninstall restores the host -------------------------------------------
log "./install.sh --uninstall"
docker exec "$CONTAINER" /src/install.sh --uninstall >/dev/null 2>&1 \
    || fail "uninstall.sh failed"
[ ! -d "$WORK/www/nms/ui/overview/upstreams" ] || fail "page directory survived uninstall"
[ ! -f "$WORK/locations/zz-upstreams-status.conf" ] || fail "location file survived uninstall"
expect 200 "$(status "$BASE/ui/")" "nginx still healthy after uninstall"
# `nginx -s reload` is asynchronous: the old location can still answer for a
# moment after the file is gone, and its document is now a 404. Poll briefly
# rather than sampling once and calling it a failure.
fallback=""
for _ in $(seq 1 20); do
    case "$(title "$BASE/ui/overview/upstreams/")" in
        *NGINX*) fallback=1; break ;;
    esac
    sleep 0.25
done
[ -n "$fallback" ] || fail "path did not fall back after uninstall: $(title "$BASE/ui/overview/upstreams/")"
ok "path falls back to the SPA again"

ok "install.sh verified against a NIM-shaped host (nginx $(docker exec "$CONTAINER" nginx -v 2>&1 | sed 's#.*/##'))"
