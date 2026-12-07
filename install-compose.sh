#!/usr/bin/env bash
# Install the upstream status page on a NIM that runs as docker compose
# (the nms/nim-standalone-compose image), where there is no host nginx and
# /var/www/nms only exists *inside* the container.
#
#   ./install-compose.sh                      # NIM_HOST required
#   NIM_HOST=nim.example.com ./install-compose.sh
#   NIM_HOST=local ./install-compose.sh        # NIM compose runs on *this* machine
#   NIM_HOST=… ./install-compose.sh --check    # preflight only, change nothing
#   NIM_HOST=… ./install-compose.sh --uninstall
#
# ONE COMMAND, NO MANUAL STEPS, AND NO EDIT TO ANYTHING THAT ALREADY EXISTS.
# The installer only adds files:
#
#   /var/lib/nim-upstreams-status/            staging copy (the source of truth)
#   /usr/local/lib/nim-upstreams-status/apply.sh
#   /etc/systemd/system/nim-upstreams-status.service
#   <container>:/var/www/nms/ui/overview/upstreams/…
#   <container>:/etc/nms/nginx/locations/zz-upstreams-status.conf
#
# It does not touch docker-compose.yaml, nms-http.conf, the chart, or any file
# the image ships. The location file lands in the directory NIM already includes
# (`include /etc/nms/nginx/locations/*.conf;`), which is the documented place for
# extra locations.
#
# WHY A SERVICE: `docker cp` writes into the container's writable layer, so a
# recreate (`docker compose up --force-recreate`, a watchtower image update, a
# host reboot) would drop the page. Rather than adding a bind mount — which means
# editing compose — a small unit re-applies the staged files whenever the NIM
# container starts, and keeps watching afterwards.
set -euo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)

NIM_HOST=${NIM_HOST:?set NIM_HOST (e.g. NIM_HOST=nim.example.com)}
NIM_SSH_USER=${NIM_SSH_USER:-debian}
# Which container runs NIM? Its compose project name is whatever directory the
# operator used, so any default name is only a convention. Detect it from the image
# instead, and say what was found if there is more than one candidate.
# The image name is the reliable marker; the container name is whatever the
# compose project was called. `{{.Image}} {{.Names}}` + `awk '{print $2}'` is used
# rather than a `\t` separator because a tab escape does not survive every hop
# (ssh, then the POSIX sh that reads it on the host).
DETECT_CMD='docker ps --format "{{.Image}} {{.Names}}" 2>/dev/null | grep nim-standalone-compose | awk "{print \$2}" | head -1'

# On a stock host the docker socket is root-only, so try as the current user
# first (docker group, Docker Desktop) and fall back to passwordless sudo.
detect_container() {
    local found
    found=$(eval "$DETECT_CMD" || true)
    [ -n "$found" ] || found=$(eval "sudo -n $DETECT_CMD" || true)
    printf '%s' "$found"
}

NIM_CONTAINER=${NIM_CONTAINER:-}

# Paths inside the container (NIM's own web root and its include directory).
SITE_IN_CONTAINER=/var/www/nms/ui/overview/upstreams
CONF_IN_CONTAINER=/etc/nms/nginx/locations/zz-upstreams-status.conf

# Paths on the host. /var/lib and /usr/local/lib are ours; nothing pre-existing.
STAGE=/var/lib/nim-upstreams-status
LIB=/usr/local/lib/nim-upstreams-status
UNIT=/etc/systemd/system/nim-upstreams-status.service
TMP=/tmp/nim-upstreams-status

DRY_RUN=${DRY_RUN:-0}
MODE=${1:-install}

# Local scratch (the remote /tmp is a different machine).
LOCAL_TMP=$(mktemp -d)
cleanup() { rm -rf "$LOCAL_TMP"; }
trap cleanup EXIT

log()  { printf '\033[0;34m[*]\033[0m %s\n' "$*"; }
ok()   { printf '\033[0;32m[+]\033[0m %s\n' "$*"; }
warn() { printf '\033[0;33m[!]\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[0;31m[x]\033[0m %s\n' "$*" >&2; exit 1; }

# NIM_HOST=local means the compose stack runs here (handy for a throwaway NIM in
# Docker, and for exercising this installer without a remote host).
is_local() { [ "$NIM_HOST" = "local" ] || [ "$NIM_HOST" = "localhost" ] || [ "$NIM_HOST" = "127.0.0.1" ]; }

# Run a command on the NIM host (the container is reached through docker there).
remote() {
    if [ "$DRY_RUN" = "1" ]; then
        printf '    would run on host: %s\n' "$*"
        return 0
    fi
    if is_local; then
        bash -c "$*"
    else
        ssh -o BatchMode=yes "$NIM_SSH_USER@$NIM_HOST" "$@"
    fi
}

in_container() {
    remote "sudo -n docker exec $NIM_CONTAINER sh -c '$*'"
}

# ---------------------------------------------------------------------------
# preflight: fail before changing anything if the assumptions do not hold
# ---------------------------------------------------------------------------

resolve_container() {
    [ -n "$NIM_CONTAINER" ] && return 0
    if is_local; then
        NIM_CONTAINER=$(detect_container || true)
    else
        # Same detection, run on the host. `sudo -n` is tried inside the command
        # itself, so this works whether or not $NIM_SSH_USER is in the docker group.
        NIM_CONTAINER=$(ssh -o BatchMode=yes "$NIM_SSH_USER@$NIM_HOST" "$DETECT_CMD" 2>/dev/null || true)
        [ -n "$NIM_CONTAINER" ] || NIM_CONTAINER=$(ssh -o BatchMode=yes "$NIM_SSH_USER@$NIM_HOST" "sudo -n $DETECT_CMD" 2>/dev/null || true)
    fi
    if [ -z "$NIM_CONTAINER" ]; then
        printf '\033[0;31m[x]\033[0m could not find a running NIM container (image name contains "nim-standalone-compose").\n' >&2
        printf '    Set it explicitly: NIM_CONTAINER=<name> %s\n' "$0" >&2
        exit 1
    fi
    ok "container: $NIM_CONTAINER"
}

preflight() {
    resolve_container
    if is_local; then
        log "preflight: local host, container $NIM_CONTAINER"
    else
        log "preflight: $NIM_SSH_USER@$NIM_HOST, container $NIM_CONTAINER"
    fi

    remote 'command -v docker >/dev/null' \
        || die "docker not found on $NIM_HOST"
    remote "sudo -n docker inspect -f '{{.State.Running}}' $NIM_CONTAINER 2>/dev/null | grep -qx true" \
        || die "container $NIM_CONTAINER is not running on $NIM_HOST"
    remote "sudo -n docker exec $NIM_CONTAINER sh -c 'test -d /var/www/nms && test -d /etc/nms/nginx/locations'" \
        || die "container $NIM_CONTAINER does not look like a NIM apigw (no /var/www/nms or /etc/nms/nginx/locations)"
    # A NIM whose core is broken can still serve the page, but every query would
    # come back 502 and the panel would be empty. Use the image's own health
    # script (the container has no curl) and warn rather than block: the page is
    # static and installing it is still correct.
    remote "sudo -n docker exec $NIM_CONTAINER sh /etc/nms/scripts/health.sh >/dev/null 2>&1" \
        || warn "NIM reports unhealthy; the page installs, but it will show no data until core is up"

    # The whole install hangs off this include. If NIM ever stops shipping it,
    # a copied file would simply be ignored, so stop here instead.
    remote "sudo -n docker exec $NIM_CONTAINER nginx -T 2>/dev/null | grep -q 'locations/\*\.conf'" \
        || die "NIM's apigw no longer includes /etc/nms/nginx/locations/*.conf; refusing to install into the void"

    ok "preflight passed (docker, container, NIM layout, include present)"
}

# ---------------------------------------------------------------------------
# apply: copy the staged tree into the running container and reload
# ---------------------------------------------------------------------------

apply_script() {
    cat <<'APPLY'
#!/bin/sh
# Re-apply the upstream status page into the NIM container. Idempotent, and run
# on every container start because `docker cp` does not survive a recreate.
set -eu

# The compose project name is the operator's choice, so resolve the container
# from the image rather than assuming a name. Space-separated fields instead of a
# `\t` escape, which does not survive every shell that reads this script.
CONTAINER=${NIM_CONTAINER:-$(docker ps --format '{{.Image}} {{.Names}}' 2>/dev/null \
    | grep nim-standalone-compose | awk '{print $2}' | head -1)}
[ -n "$CONTAINER" ] || { echo "nim-upstreams-status: no NIM container found; set NIM_CONTAINER" >&2; exit 1; }
SRC=/var/lib/nim-upstreams-status
SITE=/var/www/nms/ui/overview/upstreams
CONF=/etc/nms/nginx/locations/zz-upstreams-status.conf

apply() {
    docker exec "$CONTAINER" mkdir -p "$SITE"
    docker cp "$SRC/site/." "$CONTAINER:$SITE/"
    docker cp "$SRC/zz-upstreams-status.conf" "$CONTAINER:$CONF"

    # Never leave a bad config live: if nginx rejects it, say so and keep the
    # previous state rather than reloading into a broken server.
    if ! docker exec "$CONTAINER" nginx -t >/dev/null 2>&1; then
        echo "nim-upstreams-status: nginx -t failed, page installed but not reloaded" >&2
        return 1
    fi
    docker exec "$CONTAINER" nginx -s reload >/dev/null 2>&1 || true
    echo "nim-upstreams-status: applied $(date -Is)"
}

apply || exit 1

# Keep watching: a recreate emits container start, which is exactly when the
# writable layer has been replaced.
docker events --filter "container=$CONTAINER" --filter event=start |
while read -r _event; do
    apply || echo "nim-upstreams-status: apply failed on container start" >&2
done
APPLY
}

install_unit() {
    log "installing the re-apply service"
    apply_script > "$LOCAL_TMP/apply.sh"

    remote "sudo -n install -d -m 0755 $LIB"
    remote "mkdir -p $TMP"
    if [ "$DRY_RUN" != "1" ]; then
        scp -q "$LOCAL_TMP/apply.sh" "$NIM_SSH_USER@$NIM_HOST:$TMP/apply.sh"
    fi
    remote "sudo -n install -m 0755 $TMP/apply.sh $LIB/apply.sh"

    remote "sudo -n tee $UNIT >/dev/null" <<UNIT
[Unit]
Description=NGINX Instance Manager upstream status page
After=docker.service
Requires=docker.service

[Service]
Type=simple
Environment=NIM_CONTAINER=$NIM_CONTAINER
ExecStart=/usr/local/lib/nim-upstreams-status/apply.sh
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT

    remote 'sudo -n systemctl daemon-reload'
    remote 'sudo -n systemctl enable nim-upstreams-status.service >/dev/null 2>&1 || true'
    remote 'sudo -n systemctl restart nim-upstreams-status.service'
    ok "service nim-upstreams-status enabled (re-applies on every container start)"
}

do_install() {
    preflight

    log "staging files to $NIM_HOST:$STAGE"
    remote "rm -rf $TMP && mkdir -p $TMP/site"
    if [ "$DRY_RUN" != "1" ]; then
        scp -q "$SCRIPT_DIR"/site/index.html "$SCRIPT_DIR"/site/standalone.html \
               "$SCRIPT_DIR"/site/app.js "$SCRIPT_DIR"/site/app.css \
               "$NIM_SSH_USER@$NIM_HOST:$TMP/site/"
        scp -q -r "$SCRIPT_DIR"/site/fonts "$SCRIPT_DIR"/site/img "$NIM_SSH_USER@$NIM_HOST:$TMP/site/"
        scp -q "$SCRIPT_DIR"/nginx/upstreams-status.conf "$NIM_SSH_USER@$NIM_HOST:$TMP/upstreams-status.conf"
    fi

    remote "sudo -n rm -rf $STAGE"
    remote "sudo -n install -d -m 0755 $STAGE/site/fonts $STAGE/site/img"
    remote "sudo -n install -m 0644 $TMP/site/index.html $TMP/site/standalone.html $TMP/site/app.js $TMP/site/app.css $STAGE/site/"
    remote "sudo -n install -m 0644 $TMP/site/fonts/*.woff2 $STAGE/site/fonts/"
    remote "sudo -n install -m 0644 $TMP/site/img/*.png $STAGE/site/img/"
    remote "sudo -n install -m 0644 $TMP/upstreams-status.conf $STAGE/zz-upstreams-status.conf"
    remote "rm -rf $TMP"
    ok "staged $(remote "ls -1 $STAGE/site | wc -l" | tr -d ' ') entries"

    install_unit

    # The unit applies on start; wait for it rather than doing a second copy.
    log "verifying"
    local i=0
    until remote "sudo -n docker exec $NIM_CONTAINER test -f $SITE_IN_CONTAINER/index.html" 2>/dev/null; do
        i=$((i + 1))
        [ "$i" -ge 20 ] && die "page did not appear in the container; see: systemctl status nim-upstreams-status"
        sleep 1
    done
    remote "sudo -n docker exec $NIM_CONTAINER nginx -T 2>/dev/null | grep -q 'location /ui/overview/upstreams/'" \
        || die "nginx does not expose /ui/overview/upstreams/ (location file not loaded)"
    remote "sudo -n docker exec $NIM_CONTAINER test -f $CONF_IN_CONTAINER" \
        || die "location file missing in the container"

    ok "installed and serving"
    printf '\n    %s\n\n' "https://$NIM_HOST/ui/overview/upstreams/"
    printf '    Re-applied automatically whenever %s starts.\n' "$NIM_CONTAINER"
    printf '    Remove with: NIM_HOST=%s %s --uninstall\n\n' "$NIM_HOST" "$0"
}

# ---------------------------------------------------------------------------

do_uninstall() {
    log "removing the service"
    remote 'sudo -n systemctl disable --now nim-upstreams-status.service >/dev/null 2>&1 || true'
    remote "sudo -n rm -f $UNIT"
    remote "sudo -n rm -rf $LIB $STAGE"
    remote 'sudo -n systemctl daemon-reload'

    log "removing files from the container"
    remote "sudo -n docker exec $NIM_CONTAINER rm -rf $SITE_IN_CONTAINER"
    remote "sudo -n docker exec $NIM_CONTAINER rm -f $CONF_IN_CONTAINER"
    remote "sudo -n docker exec $NIM_CONTAINER nginx -t >/dev/null 2>&1 && sudo -n docker exec $NIM_CONTAINER nginx -s reload >/dev/null 2>&1 || true"

    ok "removed; nothing else on the host or in the container was touched"
}

case "$MODE" in
    --check)     preflight ;;
    --uninstall) do_uninstall ;;
    install)     do_install ;;
    *)           die "unknown argument: $MODE (try --check or --uninstall)" ;;
esac
