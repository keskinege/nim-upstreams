#!/bin/sh
# curl + jq twin of bin/nim-upstreams.mjs, for hosts with neither node nor python.
#
#   ./bin/nim-upstreams.sh --context lab
#   ./bin/nim-upstreams.sh --context lab --format csv > peers.csv
#   ./bin/nim-upstreams.sh --url https://nim.example.com --user admin --password-file ~/.nim.pw
#   ./bin/nim-upstreams.sh --context ovh --state down,unhealthy --strict
#
# Emits the same 20 columns as the node version, so a consumer can switch between
# them. The difference is provenance: this one reads the nimctl context file with
# awk instead of a small parser, and computes the instance rollups in jq.
set -eu

usage() {
    sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
    exit "${1:-0}"
}

CONTEXT=""
URL="${NIM_URL:-}"
USER_NAME="${NIM_USER:-}"
PW_FILE="${NIM_PW_FILE:-}"
WINDOW="${NIM_WINDOW:--5m}"
FORMAT="table"
STATES=""
STRICT=0

while [ $# -gt 0 ]; do
    case "$1" in
        --context) CONTEXT="${2:?--context needs a name}"; shift 2 ;;
        --url) URL="${2:?--url needs a value}"; shift 2 ;;
        --user) USER_NAME="${2:?--user needs a value}"; shift 2 ;;
        --password) PASSWORD="${2:?--password needs a value}"; shift 2 ;;
        --password-file) PW_FILE="${2:?--password-file needs a path}"; shift 2 ;;
        --window) WINDOW="${2:?--window needs a value}"; shift 2 ;;
        --format) FORMAT="${2:?--format needs a value}"; shift 2 ;;
        --state) STATES="${2:?--state needs a value}"; shift 2 ;;
        --strict) STRICT=1; shift ;;
        --help|-h) usage 0 ;;
        *) printf 'unknown argument: %s\n' "$1" >&2; usage 2 ;;
    esac
done

case "$FORMAT" in
    table|json|csv|tsv) ;;
    *) printf 'unknown --format %s (table|json|csv|tsv)\n' "$FORMAT" >&2; exit 2 ;;
esac

command -v curl >/dev/null || { echo "curl not found" >&2; exit 2; }
command -v jq >/dev/null || { echo "jq not found" >&2; exit 2; }

# --- connection details -----------------------------------------------------
if [ -n "$CONTEXT" ]; then
    CONF="${NIMCTL_CONFIG:-$HOME/.config/nimctl/config.toml}"
    [ -f "$CONF" ] || { echo "no $CONF" >&2; exit 2; }
    ctx_host=$(awk -v s="[contexts.$CONTEXT]" '
        $0 == s { inblock = 1; next }
        /^\[/ { inblock = 0 }
        inblock && /^[[:space:]]*host[[:space:]]*=/ { gsub(/.*=[[:space:]]*"|".*/, ""); print; exit }
    ' "$CONF")
    ctx_user=$(awk -v s="[contexts.$CONTEXT]" '
        $0 == s { inblock = 1; next }
        /^\[/ { inblock = 0 }
        inblock && /^[[:space:]]*user[[:space:]]*=/ { gsub(/.*=[[:space:]]*"|".*/, ""); print; exit }
    ' "$CONF")
    ctx_pwfile=$(awk -v s="[contexts.$CONTEXT]" '
        $0 == s { inblock = 1; next }
        /^\[/ { inblock = 0 }
        inblock && /^[[:space:]]*password_file[[:space:]]*=/ { gsub(/.*=[[:space:]]*"|".*/, ""); print; exit }
    ' "$CONF")
    [ -n "$ctx_host" ] || { echo "no [contexts.$CONTEXT] in $CONF" >&2; exit 2; }
    URL="${URL:-$ctx_host}"
    USER_NAME="${USER_NAME:-$ctx_user}"
    PW_FILE="${PW_FILE:-$ctx_pwfile}"
fi

[ -n "$URL" ] || { echo "need --context, --url, or NIM_URL" >&2; exit 2; }
URL=$(printf '%s' "$URL" | sed 's:/*$::')
USER_NAME="${USER_NAME:-admin}"

if [ -z "${PASSWORD:-}" ] && [ -n "${PW_FILE:-}" ] && [ -f "$PW_FILE" ]; then
    PASSWORD=$(cat "$PW_FILE")
fi
if [ -z "${PASSWORD:-}" ] && [ -f "$HOME/.config/nimctl/admin.pw" ]; then
    PASSWORD=$(cat "$HOME/.config/nimctl/admin.pw")
fi

NAMES="plus.http.upstream.peers.state.up,plus.http.upstream.peers.state.unhealthy,plus.http.upstream.peers.state.unavail,plus.http.upstream.peers.state.draining,plus.http.upstream.peers.state.checking,plus.http.upstream.peers.state.down,plus.http.upstream.peers.request.count,plus.http.upstream.peers.response.count,plus.http.upstream.peers.fails,plus.http.upstream.peers.response.time,plus.http.upstream.peers.conn.active,plus.http.upstream.peers.health_checks.checks,plus.http.upstream.peers.health_checks.fails"

AUTH=""
[ -n "${PASSWORD:-}" ] && AUTH="-u $USER_NAME:$PASSWORD"

PAYLOAD=$(curl -sk --max-time 30 $AUTH \
    --get "$URL/api/platform/v1/analytics/metrics" \
    --data-urlencode "names=$NAMES" \
    --data-urlencode "startTime=$WINDOW") || { echo "$URL: request failed" >&2; exit 2; }

# --- reshape: one flat record per peer, same columns as the node version -----
JQ='
def rank: {down:0, unhealthy:1, unavail:2, draining:3, checking:4, up:5, unknown:6}[.] // 6;

($url) as $u | ($window) as $w | (now) as $now | (180) as $stale_after |
[ .metrics[] as $m | $m.series[] | {
    key: ([.dimensions.instance_group, .dimensions.hostname, .dimensions.upstream,
           (.dimensions["peer.address"] // .dimensions["peer.name"])] | join("\u0000")),
    dims: .dimensions,
    metric: ($m.name | sub("^plus\\.http\\.upstream\\.peers\\."; "")),
    val: (.values | last),
    ts: (.timestamps | last)
  } ]
| group_by(.key)
| map(
    (.[0].dims) as $d
    | (map({(.metric): .val}) | add) as $v
    | ([.[] | .ts] | map(select(. != null)) | max) as $ts
    | {
        instance_group: ($d.instance_group // ""),
        hostname: ($d.hostname // ""),
        upstream: ($d.upstream // ""),
        peer_name: ($d["peer.name"] // $d["peer.address"] // ""),
        peer_address: ($d["peer.address"] // ""),
        peer_state: (
          if $v["state.down"] == 1 then "down"
          elif $v["state.unhealthy"] == 1 then "unhealthy"
          elif $v["state.unavail"] == 1 then "unavail"
          elif $v["state.draining"] == 1 then "draining"
          elif $v["state.checking"] == 1 then "checking"
          elif $v["state.up"] == 1 then "up"
          else "unknown" end),
        last_seen: ($ts // ""),
        requests: ($v["request.count"] // 0),
        responses: ($v["response.count"] // 0),
        fails: ($v.fails // 0),
        response_time_ms: ($v["response.time"] // 0),
        conn_active: ($v["conn.active"] // 0),
        hc_checks: ($v["health_checks.checks"] // 0),
        hc_fails: ($v["health_checks.fails"] // 0)
      }
  )
| . as $peers
# instance rollups: worst state, newest sample, stale only when every peer is
| ($peers | group_by([.instance_group, .hostname]) | map({
      key: (.[0].instance_group + "\u0000" + .[0].hostname),
      worst: (map(.peer_state | rank) | min),
      newest: (map(.last_seen) | map(select(. != "")) | max)
    })) as $roll
| ($roll | map({key: .key, value: .worst}) | from_entries) as $worst
| ($roll | map({key: .key, value: .newest}) | from_entries) as $newest
| map(
    . as $p
    | ([.instance_group, .hostname] | join("\u0000")) as $ik
    | ($p.last_seen | if . == "" then null else (try fromdateiso8601 catch null) end) as $epoch
    | (($newest[$ik] // "") | if . == "" then null else (try fromdateiso8601 catch null) end) as $i_epoch
    | {
        url: $u,
        window: $w,
        instance_group: $p.instance_group,
        hostname: $p.hostname,
        instance_state: (($worst[$ik] // 6) as $r
          | ({"0":"down","1":"unhealthy","2":"unavail","3":"draining","4":"checking","5":"up","6":"unknown"}[$r|tostring])),
        instance_stale: (if $i_epoch == null then true else ($now - $i_epoch) > $stale_after end),
        last_seen: ($p.last_seen | if . == "" then ""
          elif test("\\.[0-9]+Z$") then .
          else sub("Z$"; ".000Z") end),
        upstream: $p.upstream,
        peer_name: $p.peer_name,
        peer_address: $p.peer_address,
        peer_state: $p.peer_state,
        peer_stale: (if $epoch == null then true else ($now - $epoch) > $stale_after end),
        peer_age_seconds: (if $epoch == null then "" else (($now - $epoch) | floor) end),
        requests: $p.requests,
        responses: $p.responses,
        fails: $p.fails,
        response_time_ms: $p.response_time_ms,
        conn_active: $p.conn_active,
        hc_checks: $p.hc_checks,
        hc_fails: $p.hc_fails
      }
  )
| map(select($states == "" or ($states | split(",") | index(.peer_state))))
| sort_by((.instance_state | rank), .hostname, .upstream, .peer_name)
'

ROWS=$(printf '%s' "$PAYLOAD" | jq -c --arg url "$URL" --arg window "$WINDOW" \
    --arg states "$STATES" "$JQ") || { echo "$URL: could not parse response" >&2; exit 2; }

COLUMNS="url,window,instance_group,hostname,instance_state,instance_stale,last_seen,upstream,peer_name,peer_address,peer_state,peer_stale,peer_age_seconds,requests,responses,fails,response_time_ms,conn_active,hc_checks,hc_fails"

case "$FORMAT" in
    csv)
        printf '%s\n' "$COLUMNS"
        printf '%s' "$ROWS" | jq -r '.[] | [.[]] | @csv'
        ;;
    tsv)
        printf '%s\n' "$COLUMNS" | tr ',' '\t'
        printf '%s' "$ROWS" | jq -r '.[] | [.[]] | @tsv'
        ;;
    json)
        printf '%s' "$ROWS" | jq --arg url "$URL" --arg window "$WINDOW" \
            '{url: $url, window: $window, peers: length, rows: .}'
        ;;
    table)
        printf '%s' "$ROWS" | jq -r '
            if length == 0 then "no peers" else
            (.[] | ["\(.instance_state)\t\(.hostname)\t\(.upstream)\t\(.peer_name)\t\(.peer_state)\treq=\(.requests)\tfails=\(.fails)\thc=\(.hc_fails)/\(.hc_checks)\tseen=\(.peer_age_seconds)s"] | .[])
            end' | awk -F'\t' '{ printf "%-10s %-34s %-12s %-30s %-10s %s\n", $1, $2, $3, $4, $5, $6 }'
        ;;
esac

if [ "$STRICT" = "1" ]; then
    bad=$(printf '%s' "$ROWS" | jq '[.[] | select(.peer_state != "up")] | length')
    [ "$bad" -eq 0 ] || exit 1
fi
