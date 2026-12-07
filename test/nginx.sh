#!/usr/bin/env bash
# Validate the location snippet against a real nginx, by recreating the two
# things that make it work inside NIM's apigw:
#   * a server block with `root /var/www/nms;`
#   * `include /etc/nms/nginx/locations/*.conf;` inside that server
# and then serving the actual page files through it.
#
# This cannot prove NIM's own config is unchanged (install.sh checks the include
# at install time); it proves the snippet is valid nginx, serves the assets with
# the right content types, redirects /ui/overview/upstreams to /ui/overview/upstreams/,
# refuses traversal, and returns 404 (not 403) for a missing asset.
#
#   ./test/nginx.sh          # uses docker run nginx:alpine, no host nginx needed
set -euo pipefail

ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
# Colima/Docker Desktop only share some host paths; a VM temp dir is not one of
# them and would be mounted as an empty directory. Keep the fixture under $HOME.
mkdir -p "${HOME}/.cache"
WORK=$(mktemp -d "${HOME}/.cache/nim-nginx-test.XXXXXX")
CONTAINER=nim-status-nginx-test
IMAGE=${IMAGE:-nginx:alpine}
PORT=${PORT:-8901}

cleanup() {
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
    rm -rf "$WORK"
}
trap cleanup EXIT

log()  { printf '\033[0;34m[*]\033[0m %s\n' "$*"; }
ok()   { printf '\033[0;32m[+]\033[0m %s\n' "$*"; }
fail() { printf '\033[0;31m[x]\033[0m %s\n' "$*" >&2; exit 1; }

# --- lay out a minimal NIM-shaped apigw ------------------------------------
mkdir -p "$WORK/www/nms/ui/overview/upstreams" "$WORK/locations"
install -m 0644 "$ROOT/site/index.html" "$WORK/www/nms/ui/overview/upstreams/index.html"
install -m 0644 "$ROOT/site/app.js"     "$WORK/www/nms/ui/overview/upstreams/app.js"
install -m 0644 "$ROOT/site/app.css"    "$WORK/www/nms/ui/overview/upstreams/app.css"
install -m 0644 "$ROOT/nginx/upstreams-status.conf" "$WORK/locations/zz-upstreams-status.conf"

cat > "$WORK/nginx.conf" <<'CONF'
# Shape of NIM's :8443 server, reduced to what the snippet depends on.
events {}
http {
    include /etc/nginx/mime.types;
    default_type application/octet-stream;
    server {
        listen 8080;
        root /var/www/nms;
        # This include is the extension point the snippet relies on.
        include /etc/nms/nginx/locations/*.conf;
        location = / { return 302 /ui/; }
        location /ui { return 200 "ui\n"; }
    }
}
CONF

log "nginx -t"
docker run --rm \
    -v "$WORK/nginx.conf:/etc/nginx/nginx.conf:ro" \
    -v "$WORK/www:/var/www:ro" \
    -v "$WORK/locations:/etc/nms/nginx/locations:ro" \
    "$IMAGE" nginx -t || fail "snippet rejected by nginx -t"
ok "config is valid"

log "serving on :$PORT"
docker run -d --name "$CONTAINER" -p "127.0.0.1:$PORT:8080" \
    -v "$WORK/nginx.conf:/etc/nginx/nginx.conf:ro" \
    -v "$WORK/www:/var/www:ro" \
    -v "$WORK/locations:/etc/nms/nginx/locations:ro" \
    "$IMAGE" >/dev/null

for _ in $(seq 1 40); do
    if curl -fsS -o /dev/null "http://127.0.0.1:$PORT/ui/" 2>/dev/null; then break; fi
    sleep 0.25
done

status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

expect() { # want actual label
    if [ "$1" != "$2" ]; then fail "$3: expected $1, got $2"; fi
    ok "$3 -> $2"
}

BASE="http://127.0.0.1:$PORT"

expect 301 "$(status "$BASE/ui/overview/upstreams")" "/ui/overview/upstreams redirects to the slash form"
expect 301 "$(status "$BASE/upstreams-status/")" "the old outside-/ui path redirects to the new one"
expect 200 "$(status "$BASE/ui/overview/upstreams/")" "index served"
expect 200 "$(status "$BASE/ui/overview/upstreams/app.js")" "app.js served"
expect 200 "$(status "$BASE/ui/overview/upstreams/app.css")" "app.css served"
expect 404 "$(status "$BASE/ui/overview/upstreams/missing.js")" "missing asset is 404, not a directory listing"

# Traversal must not escape the page directory. Asserting on the *body*, not the
# status: nginx normalises /ui/overview/upstreams/../../etc/passwd to /ui/etc/passwd,
# which NIM's own `location /ui` answers with the SPA fallback (200 + HTML). That
# is harmless -- what matters is that /etc/passwd is never served.
traversal_body=$(curl -s --path-as-is "$BASE/ui/overview/upstreams/../../etc/passwd")
if grep -qE '^root:' <<<"$traversal_body"; then
    fail "traversal returned /etc/passwd"
elif [ -n "$traversal_body" ] && ! grep -q '/etc/passwd' <<<"$traversal_body" && [ ${#traversal_body} -lt 200 ]; then
    ok "traversal is contained (served \"${traversal_body:0:20}\", not a file)"
elif [ -z "$traversal_body" ]; then
    ok "traversal returns nothing"
else
    fail "unexpected body for traversal attempt: $(head -c 80 <<<"$traversal_body")"
fi

# The page must be usable before any /api call: correct type, no auth prompt.
# nginx's mime.types maps .js to application/javascript; both that and
# text/javascript are valid for a module script.
headers=$(curl -sI "$BASE/ui/overview/upstreams/app.js")
grep -Eqi 'content-type: *(text|application)/(javascript|x-javascript)' <<<"$headers" \
    || fail "app.js content-type: $headers"
ok "app.js is served with a JavaScript content type (module scripts require it)"
grep -qi 'cache-control: no-cache' <<<"$headers" || fail "cache-control missing: $headers"
ok "no-cache header reaches the asset (location add_header wins over the server)"
grep -qi 'x-content-type-options: nosniff' <<<"$headers" || fail "nosniff missing: $headers"
ok "hardening headers restated in the location"

ok "snippet verified against nginx $(docker run --rm --entrypoint nginx "$IMAGE" -v 2>&1 | sed 's#.*/##' | tr -d '\n')"
