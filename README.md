# Upstream status page for NIM

One page that answers "which upstream peers are up, across every nginx instance
NIM knows about, right now". Static HTML + JS, served by NIM's own apigw, fed by
NIM's analytics API. No build step, no dependencies, no separate service.

![status page](docs/screenshot-light.png)

<sub>Captured from the live NIM with `test/browser.mjs`. Light is the default, matching NIM's own UI; `docs/screenshot-dark.png` is the same page under `prefers-color-scheme: dark`.</sub>

```
site/index.html  site/app.js  site/app.css   the page
site/fonts/inter-*.woff2                    Inter 400/500/600/700 (self-hosted)
nginx/upstreams-status.conf                  location block, installed into NIM's apigw
install.sh                                   install/uninstall on a NIM on a host/VM (systemd, nginx on the box)
install-compose.sh                           install onto a NIM that runs as docker compose
bin/nim-upstreams.mjs  bin/nim-upstreams.sh   the same view on the command line (node; curl+jq)
test/                                        unit, browser, nginx, installer and live-API checks
test/fixtures/                               captured API payloads — the suite runs with no NIM
```

**Where it goes:** `/ui/overview/upstreams/` on whichever NIM you install it to
(`https://<nim-host>/ui/overview/upstreams/`).

## Quick install

Two layouts. Both are one command, both **only add files**, and both stop before
changing anything if the preflight fails — so `--check` is always safe to run.

### NIM as a container (docker compose)

From your workstation, with SSH to the NIM host (default user `debian`, and
`sudo -n` working):

```bash
NIM_HOST=nim.example.com ./install-compose.sh --check   # preflight, changes nothing
NIM_HOST=nim.example.com ./install-compose.sh           # install
```

Already on the host (or the stack runs locally):

```bash
NIM_HOST=local ./install-compose.sh
```

The container is located by **image** (`nim-standalone-compose`), not by name, so
the compose project can be called anything. Detection tries docker as your user,
then `sudo -n`; `NIM_CONTAINER=<name>` overrides it. Uninstall:

```bash
NIM_HOST=nim.example.com ./install-compose.sh --uninstall
```

### NIM on a VM / bare metal (systemd, nginx on the host)

`install.sh` must run **on** the NIM host as root, with `site/` and `nginx/`
beside it:

```bash
rsync -a --exclude test/out ./ user@nim-host:/tmp/upstreams/   # or git clone
ssh user@nim-host 'cd /tmp/upstreams && sudo ./install.sh'
```

Or, with the files already on the box:

```bash
sudo ./install.sh             # install
sudo ./install.sh --check     # preflight only
sudo ./install.sh --uninstall
```

### Verify

```bash
curl -sk -o /dev/null -w '%{http_code}\n' https://nim.example.com/ui/overview/upstreams/   # 200
```

The rest of this file explains why it is shaped this way: the API (next section),
the page, and each layout in detail.

## Read the API before copying the snippet this started from

The first draft of this page used `/api/platform/v1/metrics`,
`groupBy=hostname,upstream,peer.address` and `s.timestamps.at(-1).value`. All
three are wrong against a real NIM (verified on 2.24, both a bare-metal install
and the k8s deployment):

| Draft | What NIM actually does |
|---|---|
| `GET /api/platform/v1/metrics` | **502 `{"code":502,"message":"Upstream Unavailable"}`** — nothing serves that route. The working path is `/api/platform/v1/analytics/metrics`. It looks like a NIM outage and is not one. |
| `groupBy=hostname,upstream,peer.address` | **400**, `code 2015`: "you must provide at least one aggregated metric when `groupBy` parameter is provided". Dimensions come back for free, so the page does not send `groupBy` at all. |
| `s.timestamps?.at(-1)?.value` | `timestamps` is an array of ISO strings, `values` a parallel array of numbers. The last sample is `values.at(-1)`; `timestamps.at(-1).value` is `undefined`, which silently renders every peer as unknown. |

Two more things that are not obvious until you look at real data:

* `hostname` is the **pod name** for Kubernetes-hosted instances
  (`nginx-ingress-demo-controller-cdf647795-gt2ss`), so grouping by hostname alone
  shreds one deployment into a row per replica. The page groups
  `instance_group` → `hostname`.
* A peer that fails health checks but still serves reports `state.up=1` **and**
  `state.unhealthy=1`. Precedence matters: `down > unhealthy > unavail >
  draining > checking > up`.
* An unknown metric name is not ignored: the whole request fails with
  `{"code":2006,"message":"Query params validation failed: metric does not
  exist"}` and HTTP 404. Note `header_time` (underscore) versus `response.time`
  (dot) — that asymmetry cost a debugging round.

## What the page shows

Summary counters (instances, upstreams, peers, and any peers needing attention),
then one section per instance: hostname, instance group, per-state counts, and a
table per upstream with `peer · state · req · fails · resp · hc · seen`. Worst
state sorts first at every level, so a down peer is never below the fold.

* **State filter.** The legend chips under the table are the filter: click one to
  isolate it, shift-click to add or remove states, "show all" clears. The
  selection is in the URL (`?states=down,unhealthy`) so a narrowed view is
  shareable, and filtering is applied before rendering — empty upstreams and
  instances drop out rather than showing as blank tables. Summary counters stay
  global (totals, not filtered), so you always see what is being hidden.
* **Window.** Default `-5m` (wider than the 60s scrape, so one missed scrape does
  not empty the page). Override with `?window=-15m`; `?refresh=60` changes the
  poll interval, minimum 5s.
* **Stale vs unknown.** A peer's newest sample older than 180s (three scrapes) is
  marked stale and dimmed; an instance is stale only when *every* peer it
  reported is stale. This is the difference between "the agent stopped" and "the
  peer is unknown", which the two look identical without a timestamp.
* **Failure.** 401/403/502 get a message that says what to do. If a table is
  already on screen it stays, dimmed by the banner, rather than blanking.
* **It is a route, not a page beside the app.** `index.html` is served at
  `/ui/overview/upstreams/` and adds an **Upstreams** entry to NIM's rail (a clone
  of a real nav item, so it inherits NIM's classes and hover/focus styling; only
  the label, icon, href and current-page green are ours; the icon is borrowed
  from Instance Groups, the closest glyph NIM has to "a set of backends"). The
  entry is an in-app transition, not a page load: the click is intercepted,
  `pushState`d, and the panel re-shown. Dashboard now means the
  dashboard: clicking it, or any other rail entry, pushes the real route into the
  address bar and hands the content area back to NIM. The panel appears only on
  this URL, and Back returns to it.
* **Two frames, NIM's real chrome.** `index.html` frames `/ui/overview/dashboard`
  and pins an opaque panel onto NIM's content rectangle (measured at runtime:
  rail width 264, top bar 68), so the sidebar, top bar, breadcrumb and icons are
  the installed NIM version's own — no re-implementation to drift. Nothing is
  injected into NIM's DOM, so React re-renders cannot erase it. Navigating the
  rail away from the dashboard hides the panel so NIM's page is usable, and it
  returns with the route. `standalone.html` is the page without the shell.
* **Matches NIM's own UI.** Typeface, colours, rail width, card and table
  styling are copied from the running Instance Manager (measured, not eyeballed):
  Inter, `#0f1e57` on `#f7f8fa`, 264px `#f3f4f9` rail, 18px/500 titles, 4px cards
  with NIM's layered shadow, 12px/700 table heads. The rail links to NIM's real
  routes (`/ui/overview/dashboard`, `/ui/manage/instances`, …).
* **No build, CSP-safe.** One ES module, no eval, no CDN — NIM's apigw sets a
  strict `Content-Security-Policy` on `/ui/` and there is no npm on the host.

## Install on a NIM host

Two layouts exist and the steps differ. Both are one command, both only *add*
files, and neither edits anything that already exists. Check which one you have:

```bash
# host nginx and /var/www/nms on the filesystem?
ls /var/www/nms /etc/nms/nginx/locations
# or is NIM a container?
docker ps --format '{{.Names}} {{.Image}}' | grep -i nim
```

Then use **Install (bare metal)** or **Install (docker compose)** below.

### Install (NIM on a host/VM, systemd)

One command on the NIM host itself:

```bash
sudo ./install.sh            # or: sudo ./install.sh --check | --uninstall
```

It installs the page to `/var/www/nms/ui/overview/upstreams/`, drops the location
into `/etc/nms/nginx/locations/`, runs `nginx -t`, reloads, and then verifies that
nginx actually loaded the location. `--check` runs the same preflight (nginx
present, `/var/www/nms` present, the `locations/*.conf` include present) without
changing anything; it refuses to install into a layout it does not recognise.

`test/install-vm.sh` exercises this path for real against a NIM-shaped nginx in a
container: preflight, install, the served page and its assets, the redirect from
the old path, 404 for an unknown child, and `--uninstall` leaving nginx healthy.

### Why it goes there (both layouts)

NIM's apigw server block already ends with:

```nginx
include /etc/nms/nginx/locations/*.conf;
```

That directory is where NIM's own modules add locations. A file there is included
*inside* the existing server block, so it inherits `root /var/www/nms`, TLS and the
server-level headers — and unlike `nms-http.conf` it is not rewritten on install.

The files themselves go under the UI root, so the URL is a UI route:

```
/var/www/nms/ui/overview/upstreams/{index.html, standalone.html, app.js, app.css, fonts/, img/}
/etc/nms/nginx/locations/zz-upstreams-status.conf
```

Page: `https://<nim-host>/ui/overview/upstreams/` (older paths 301 here)

### A throwaway NIM for testing

`install-compose.sh` accepts `NIM_HOST=local` when the compose stack runs on the
machine you are calling from — useful for a scratch instance:

```bash
NIM_HOST=local NIM_CONTAINER=nim-test-nim-1 ./install-compose.sh
```

It cannot be used to run NIM on an Apple-silicon Mac: the image is **amd64-only**
and NIM's core uses dqlite, which calls `io_setup(2)`. Under QEMU emulation that
syscall is unimplemented, so core dies with:

```
initializing repositories: failed setting up dqlite store: create node:
raft_init(): io: probe Async I/O: io_setup: function not implemented
```

The UI still serves (nginx does not need dqlite), which is a misleading 200 —
only the API is dead. Use an amd64 host (a VM, or a second compose stack on an
amd64 machine on a spare port) for a scratch NIM.

### Install (docker compose)

The `nms/nim-standalone-compose` image has no host nginx: `/var/www/nms` and
`/etc/nms/nginx/locations` exist only inside the container.

```bash
NIM_HOST=nim.example.com ./install-compose.sh          # one command
NIM_HOST=… ./install-compose.sh --check                  # preflight only
NIM_HOST=… ./install-compose.sh --uninstall              # remove everything
```

**No manual steps, and nothing that already exists is edited.** The installer
only *adds* files, and it fails before changing anything if the assumptions do
not hold (docker present, container running, `/var/www/nms` and the locations
directory present, and NIM still including `locations/*.conf`).

The container itself is resolved from its image — anything matching
`nim-standalone-compose` — because the compose project name is whatever directory
you ran it from. `NIM_CONTAINER=<name>` skips detection; the resolved name is
written into the unit as `Environment=NIM_CONTAINER=` so the re-apply service does
not have to guess on every start.

What it adds:

| Path | Purpose |
|---|---|
| `/var/lib/nim-upstreams-status/` | staged copy — the source of truth for re-applying |
| `/usr/local/lib/nim-upstreams-status/apply.sh` | copy + `nginx -t` + reload, idempotent |
| `/etc/systemd/system/nim-upstreams-status.service` | runs apply.sh, then watches `docker events` |
| *(container)* `/var/www/nms/ui/overview/upstreams/` | the page |
| *(container)* `/etc/nms/nginx/locations/zz-upstreams-status.conf` | the location |

What it deliberately does **not** touch: `docker-compose.yaml`, `nms-http.conf`,
the Helm chart, or any file the image ships. The location file goes into the
directory NIM already includes — the documented place for extra locations.

Why a service rather than a bind mount: `docker cp` writes into the container's
writable layer, so a recreate (`docker compose up --force-recreate`, a watchtower
image update, a reboot) would drop the page. A bind mount would fix that but means
editing compose. Instead the unit re-applies on every container start and keeps
watching, so the page comes back on its own:

```
$ sudo docker restart <nim-container>
$ systemctl status nim-upstreams-status
  apply.sh: nim-upstreams-status: applied 2026-12-07T13:51:49+00:00
  apply.sh: nim-upstreams-status: applied 2026-12-07T13:52:35+00:00   ← container start
```

### Authentication

The page is inert static content and is served **without** auth, exactly like
NIM's own `/ui/` assets. Its `/api` calls are authenticated by whatever the
deployment already uses:

* **Bare-metal NIM (HTTP Basic).** The first `fetch` gets 401 with
  `WWW-Authenticate: Basic`, so the browser prompts once and then sends the
  credential on every poll. To avoid the prompt, open `/ui/` and log in first.
* **Behind the plus-ic ingress (OIDC).** `/api` accepts either the OIDC session
  cookie or a bearer token; the page runs same-origin so the cookie is sent and
  nothing else is needed.

Do **not** add `auth_basic` to the location. It would break the OIDC deployment,
where the ingress has already authenticated the request, and it protects nothing
(a static file with no secrets).

### Kubernetes-hosted NIM

The reference deployment runs apigw from the NIM chart, so the same two paths
have to come from ConfigMaps. This is **not applied** by anything in this repo —
it is the shape of the change if you want it there:

```yaml
# 1. page files
apiVersion: v1
kind: ConfigMap
metadata: { name: nim-upstreams-status, namespace: nim }
data:
  index.html: |  # ...contents of site/index.html
  app.js: |
  app.css: |
---
# 2. location snippet
apiVersion: v1
kind: ConfigMap
metadata: { name: nim-upstreams-status-conf, namespace: nim }
data:
  zz-upstreams-status.conf: |  # ...contents of nginx/upstreams-status.conf
```

Then add both volumes to the `apigw` Deployment (a kustomize patch in the
HelmRelease `postRenderers`, the way `nim-extra-conf` is already mounted):

```yaml
        volumeMounts:
          - { name: upstreams-status, mountPath: /var/www/nms/upstreams-status, readOnly: true }
          - { name: upstreams-status-conf, mountPath: /etc/nms/nginx/locations/zz-upstreams-status.conf, subPath: zz-upstreams-status.conf, readOnly: true }
      volumes:
        - { name: upstreams-status, configMap: { name: nim-upstreams-status } }
        - { name: upstreams-status-conf, configMap: { name: nim-upstreams-status-conf } }
```

A mounted config is immutable, so this needs a rollout — `nginx -s reload` alone
will not pick up a new ConfigMap.

## Testing

```bash
./test/all.sh                          # everything, no NIM and no credentials
NIM_URL=https://nim.example.com ./test/all.sh --with-live   # also hit a real NIM
```

`./test/all.sh` needs nothing: the browser steps point `test/serve.mjs` at
`NIM_URL=mock`, which answers `/api` from `test/fixtures/k3s-live.json`. That makes
the run deterministic instead of "passes when the lab happens to be up".
`--with-live` requires a real `NIM_URL` and fails with a usage message without
one.

| Check | What it proves |
|---|---|
| `node --test test/` | Parsing, state precedence, worst-first sorting, staleness, formatters, error messages — against fixtures captured from two real NIMs. Plus the CLI's output contracts (`test/cli.test.mjs`): 20 CSV columns, RFC 4180 quoting, header on an empty result, and the shell twin's column list. No network, no DOM. |
| `./test/nginx.sh` | The snippet is valid nginx *and* serves the page: recreates NIM's `root /var/www/nms` + `include locations/*.conf` in `nginx:alpine`, then checks redirect, content types, `no-cache`, 404 for a missing asset, and blocked traversal. |
| `node test/browser.mjs` | Real Chrome over the DevTools Protocol (no npm): renders through `test/serve.mjs` — the captured fixture by default, a live NIM when `NIM_URL` is set — asserts data or an explicit empty state, distinct state colours, no horizontal overflow, nothing clipped, no overlapping blocks, no console errors. Screenshots to `test/out/`. |
| `node test/live.mjs` | The same query the page sends, against a real NIM, with a summary table. Also asserts `timestamps.length === values.length` for every series. |
| `REMOTE_URL=… node test/browser.mjs` | The same browser checks against a **deployed** instance: real TLS, real Basic auth (header injected over CDP), no local server. Use this after `install-compose.sh`. |

`test/serve.mjs` proxies `/api` to a NIM with the credentials added **server
side**, so a browser test needs no CORS and the password never reaches the page.
`NIM_URL=mock` answers `/api` from the captured fixture instead, with no NIM at
all:

```bash
NIM_URL=mock node test/serve.mjs                       # replay the fixture
NIM_URL=https://nim.example.com node test/serve.mjs    # proxy to a NIM
curl -s "http://127.0.0.1:8899/api/platform/v1/analytics/metrics?names=plus.http.upstream.peers.state.up&startTime=-5m" | head -c 200
```

Credentials come from `~/.config/nimctl/admin.pw` (the file nimctl uses) unless
`NIM_PASSWORD` is set. Nothing secret lives in this repository.

### Testing against a live NIM

Every live test takes `NIM_URL`; nothing has a baked-in host.

```bash
NIM_URL=https://nim.example.com node test/live.mjs                 # 200 + a summary
NIM_URL=https://nim.example.com NIM_WINDOW=-7d node test/live.mjs  # older window
REMOTE_URL=https://nim.example.com/ui/overview/upstreams/ node test/browser.mjs
```

Two behaviours these are designed to survive:

* **An empty answer is a valid answer.** A NIM whose instances have not reported
  in the window returns `200` with `{"metrics": []}`. The page shows "No upstream
  peer metrics in the last …" and `live.mjs` says so explicitly; neither treats it
  as an error.
* **Metrics can be days old.** A peer whose newest sample is older than three
  scrapes is marked `stale` and dimmed, which is different from "state unknown".
  `--window=-7d` is how you go looking for history.

To exercise the healthy path against a NIM that is currently scraping, point the
harness at its API. If the apigw has its own Basic auth turned off (the chart
deployment does, and trusts identity headers injected by an ingress), inject the
identity the same way:

```bash
kubectl -n <namespace> port-forward svc/apigw 18443:443 &
NIM_URL=https://127.0.0.1:18443 NIM_IDENTITY_USER=admin@example.com \
  PAGE_PATH='/?window=-5m' node test/browser.mjs
```

### Two deployment shapes

NIM ships two ways and the installer differs. Identify which you have:

```bash
ls /var/www/nms /etc/nms/nginx/locations      # on the box? → systemd/VM layout
docker ps --format '{{.Names}} {{.Image}}' | grep -i nim   # → container layout
```

| Shape | Installer | Where the files go |
|---|---|---|
| systemd / VM, nginx on the host | `install.sh` | host paths |
| `nim-standalone-compose` container | `install-compose.sh` | inside the container, re-applied by a systemd unit |

What catches people out in the container shape: the host has **no** nginx serving
NIM, so `/var/www/nms` exists only inside the container, and anything copied in
with `docker cp` disappears on the next `docker compose up --force-recreate`.
There is usually also a separate host `nginx.service` unrelated to NIM — do not
install the snippet there, it has no `/var/www/nms`.

## Command line

Three ways in. `nimctl` already has the query; the two scripts print what the
page prints, and the node one imports the page's own parser so they cannot drift.

**`nimctl`** — a separate project, not required by this one — already answers
most of this:

```bash
uv run nimctl --context example upstreams list            # all peers, one table
uv run nimctl --context example upstreams list -u t2 --start-time -1h
uv run nimctl --context example metrics query --names plus.http.upstream.peers.state.up
```

Its table has **no hostname column**, so on a NIM with several instances the same
upstream/peer pair from different instances collapses into one row. Contexts live
in `~/.config/nimctl/config.toml`, e.g. one per NIM host:

```toml
[contexts.example]
host = "https://nim.example.com"
user = "admin"
password_file = "~/.config/nimctl/example.pw"
insecure = true
```

**`bin/nim-upstreams.mjs`** prints what the page prints — grouped by instance,
worst state first, staleness marked — and imports `parseMetrics` from
`site/app.js`, so it cannot drift from the page:

```bash
./bin/nim-upstreams.mjs --context example                     # or --url / NIM_URL
./bin/nim-upstreams.mjs --context example --state down,unhealthy
./bin/nim-upstreams.mjs --context example --window=-1h --json | jq
./bin/nim-upstreams.mjs --context example --strict            # exit 1 if anything is unhealthy
```

### Output formats

`--format table|json|csv|tsv|ndjson` (default `table`); `--json`, `--csv` and
`--tsv` are shorthands, and `--delimiter ';'` changes the CSV separator (Excel
in a comma-decimal locale).

| Format | Shape | Use |
|---|---|---|
| `table` | grouped by instance, worst first | reading |
| `csv` / `tsv` | **one row per peer**, 20 columns, RFC 4180 quoting | spreadsheets, `cut`, `awk` |
| `json` | nested instances → upstreams → peers | `jq`, same shape as the page |
| `ndjson` | one object per peer per line | streaming, log pipelines |

CSV values are **raw** (`response_time_ms: 144`, `hc_checks: 12`), never the
display forms (`144ms`, `0/12`) the table uses, so a consumer can parse them.
An empty result still prints the header, so a script never has to special-case a
zero-byte file:

```bash
./bin/nim-upstreams.mjs --context example --format csv > peers.csv
./bin/nim-upstreams.mjs --context example --format csv --state down | awk -F, 'NR>1 {print $4, $9, $11}'
```

`--input payload.json` formats a saved payload with no NIM and no credentials —
that is how the CSV rules are tested.

### curl + jq version (no node, no python)

`bin/nim-upstreams.sh` is the same tool for hosts that only have `curl` and `jq`:

```bash
./bin/nim-upstreams.sh --context example --format csv > peers.csv
./bin/nim-upstreams.sh --url https://nim.example.com --user admin --password-file ~/.nim.pw
./bin/nim-upstreams.sh --context example --state down,unhealthy --strict
```

It reads the nimctl context file with `awk`, does the reshaping and the
per-instance rollups in `jq`, and emits **the same 20 columns with the same
values** as the node version (asserted by a test: identical header, and a diff of
both CSVs against the same NIM shows no differences). Formats: `table`, `csv`,
`tsv`, `json` — no `ndjson`, since `jq -c '.[]'` covers it.

Both are installed as commands:

```bash
ln -sf "$PWD/bin/nim-upstreams.mjs" ~/.local/bin/nim-upstreams
ln -sf "$PWD/bin/nim-upstreams.sh"  ~/.local/bin/nim-upstreams-sh
```

> **jq and `.`** — the `jq` shipped by some distros differs in `fromdateiso8601`
> support for fractional seconds; the shell version normalises timestamps to
> `.000Z` so both produce the same `last_seen`.

It reads credentials from the nimctl context (or `--user` / `--password-file` /
`NIM_PASSWORD`), writes nothing, and `--strict` makes it usable from cron or a
probe. Both scripts accept `--url`/`--user`/`--password-file` for a one-off NIM
that has no nimctl context.

## Where this fits

```
browser ──GET /ui/overview/upstreams/────────► NIM apigw :8443
        └─GET /api/platform/v1/analytics/metrics
              └─► core ──► ClickHouse nms.metrics (32d retention)
```

The page adds no moving parts: no sidecar, no exporter, no dashboard JSON. What
it cannot show is an instance that reported nothing at all — `/instances` returns
only `displayName`/`uid`, so there is no hostname to join metrics onto. Those
instances appear in NIM's own `/ui/` instance list, not here.
