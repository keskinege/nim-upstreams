// Upstream / peer status page for NGINX Instance Manager (NIM).
//
// Everything here talks to NIM's analytics API from the page's own origin, so
// there is no CORS, no token handling and no proxy: a browser that can load
// this page can already call /api on the same host. On a bare-metal NIM that is
// HTTP Basic auth; behind the plus-ic ingress it is the OIDC session cookie.
//
// API facts that are easy to get wrong (all verified against NIM 2.24):
//   * the path is /api/platform/v1/analytics/metrics -- /api/platform/v1/metrics
//     answers 502 "Upstream Unavailable" and looks like a NIM outage;
//   * passing `groupBy` without an aggregated metric (name:agg) is rejected with
//     code 2015, and dimensions come back anyway, so `groupBy` is not sent;
//   * a series carries two parallel arrays: `timestamps` (ISO strings) and
//     `values` (numbers). The sample is values.at(-1), not timestamps.at(-1).value;
//   * `hostname` is the pod name for Kubernetes-hosted instances, so the useful
//     grouping key is instance_group -> hostname;
//   * only one state metric is 1 at a time, except that an unhealthy peer can be
//     both up and unhealthy, which is why "unhealthy" outranks "up".

export const STATE_METRICS = ['up', 'unhealthy', 'unavail', 'draining', 'checking', 'down'];

// Worst first; used both for resolving a peer's state and for sorting.
export const STATE_RANK = {
  down: 0,
  unhealthy: 1,
  unavail: 2,
  draining: 3,
  checking: 4,
  up: 5,
  unknown: 6,
};

export const STATE_LABEL = {
  down: 'down',
  unhealthy: 'unhealthy',
  unavail: 'unavailable',
  draining: 'draining',
  checking: 'checking',
  up: 'up',
  unknown: 'no state',
};

// Diagnostics are cumulative-or-averaged over the query window, so the labels
// say so in the UI; they are not instantaneous rates.
const DIAGNOSTICS = {
  'request.count': 'requests',
  'response.count': 'responses',
  fails: 'fails',
  'response.time': 'responseTime',
  'conn.active': 'connActive',
  'health_checks.checks': 'hcChecks',
  'health_checks.fails': 'hcFails',
};

const PREFIX = 'plus.http.upstream.peers.';

// NIM scrapes every 60s by default; three missed scrapes means the instance
// stopped reporting, not that the state is briefly unknown.
export const DEFAULT_STALE_AFTER_MS = 180_000;

export function metricNames() {
  return [
    ...STATE_METRICS.map((state) => `${PREFIX}state.${state}`),
    ...Object.keys(DIAGNOSTICS).map((field) => `${PREFIX}${field}`),
  ].join(',');
}

export function buildQuery({ window = '-5m' } = {}) {
  // startTime accepts relative shorthand ("-5m", "now-2m") and ISO-8601. The
  // window is deliberately wider than the scrape interval so one missed scrape
  // does not empty the page.
  return new URLSearchParams({ names: metricNames(), startTime: window });
}

function sample(series) {
  const values = series?.values;
  if (!Array.isArray(values) || values.length === 0) return undefined;
  const last = values[values.length - 1];
  return typeof last === 'number' && Number.isFinite(last) ? last : undefined;
}

function lastTimestamp(series) {
  const timestamps = series?.timestamps;
  if (!Array.isArray(timestamps) || timestamps.length === 0) return undefined;
  const parsed = Date.parse(timestamps[timestamps.length - 1]);
  return Number.isNaN(parsed) ? undefined : parsed;
}

// An unhealthy peer keeps serving, so nginx reports up=1 and unhealthy=1 at the
// same time. Report the state that needs attention.
const RESOLVE_ORDER = ['down', 'unhealthy', 'unavail', 'draining', 'checking'];

export function resolveState(states) {
  for (const state of RESOLVE_ORDER) {
    if (states[state] === 1) return state;
  }
  return states.up === 1 ? 'up' : 'unknown';
}

export function stateRank(state) {
  return state in STATE_RANK ? STATE_RANK[state] : STATE_RANK.unknown;
}

export function worstRank(peers) {
  let worst = STATE_RANK.unknown;
  for (const peer of peers) worst = Math.min(worst, peer.rank);
  return worst;
}

function stateForRank(rank) {
  for (const [state, value] of Object.entries(STATE_RANK)) {
    if (value === rank) return state;
  }
  return 'unknown';
}

/**
 * Turn a NIM metrics payload into a sorted, renderable model.
 * Pure: no DOM, and the only clock read is the injected `now`.
 */
export function parseMetrics(
  payload,
  { now = Date.now(), window = '-5m', staleAfter = DEFAULT_STALE_AFTER_MS } = {},
) {
  const metrics = Array.isArray(payload?.metrics) ? payload.metrics : [];
  const peers = new Map();

  for (const metric of metrics) {
    const name = String(metric?.name ?? '');
    const suffix = name.startsWith(PREFIX) ? name.slice(PREFIX.length) : name;
    const isState = suffix.startsWith('state.');
    const state = isState ? suffix.slice('state.'.length) : null;
    // `undefined`, not `null`: an unknown metric name must be skipped rather
    // than create a peer row with no state and no diagnostics.
    const diagField = isState ? null : DIAGNOSTICS[suffix];
    if (state === null && diagField === undefined) continue;

    for (const series of metric.series ?? []) {
      const dims = series?.dimensions ?? {};
      const instanceGroup = dims.instance_group || '';
      const hostname = dims.hostname || dims.instance || '(unknown instance)';
      const upstream = dims.upstream || dims.upstream_zone || '(unknown upstream)';
      const peerName = dims['peer.name'] || '';
      const peerAddress = dims['peer.address'] || '';
      if (!peerName && !peerAddress) continue;

      const key = [instanceGroup, hostname, upstream, peerAddress || peerName].join('\u0000');
      let peer = peers.get(key);
      if (!peer) {
        peer = {
          group: instanceGroup,
          hostname,
          upstream,
          name: peerName || peerAddress,
          address: peerAddress,
          states: {},
          diag: {},
          lastSeen: 0,
        };
        peers.set(key, peer);
      }

      const value = sample(series);
      if (value === undefined) continue;
      if (isState) peer.states[state] = value;
      else peer.diag[diagField] = value;

      const timestamp = lastTimestamp(series);
      if (timestamp !== undefined && timestamp > peer.lastSeen) peer.lastSeen = timestamp;
    }
  }

  const rows = [...peers.values()].map((peer) => {
    const state = resolveState(peer.states);
    const ageMs = peer.lastSeen ? Math.max(0, now - peer.lastSeen) : undefined;
    return { ...peer, state, rank: stateRank(state), ageMs, stale: ageMs === undefined || ageMs > staleAfter };
  });

  const instances = groupRows(rows);
  return { instances, summary: summarise(instances), query: { window, now } };
}

function groupRows(rows) {
  const byInstance = new Map();
  for (const row of rows) {
    const key = `${row.group}\u0000${row.hostname}`;
    if (!byInstance.has(key)) {
      byInstance.set(key, { group: row.group, hostname: row.hostname, peers: [], upstreams: [] });
    }
    byInstance.get(key).peers.push(row);
  }

  const instances = [];
  for (const instance of byInstance.values()) {
    const byUpstream = new Map();
    for (const peer of instance.peers) {
      if (!byUpstream.has(peer.upstream)) byUpstream.set(peer.upstream, []);
      byUpstream.get(peer.upstream).push(peer);
    }

    instance.upstreams = [...byUpstream.entries()]
      .map(([name, peers]) => ({
        name,
        peers: peers.slice().sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name)),
        rank: worstRank(peers),
      }))
      .sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name));

    const lastSeen = Math.max(0, ...instance.peers.map((peer) => peer.lastSeen || 0));
    instance.peerCount = instance.peers.length;
    instance.lastSeen = lastSeen || undefined;
    instance.rank = worstRank(instance.peers);
    instance.worst = stateForRank(instance.rank);
    // Stale only when nothing the instance reported is fresh: one fresh peer
    // series is enough to prove the agent is still scraping.
    instance.stale = instance.peers.every((peer) => peer.stale);
    instance.states = countStates(instance.peers);
    instances.push(instance);
  }

  return instances.sort((a, b) => a.rank - b.rank || a.hostname.localeCompare(b.hostname));
}

function countStates(peers) {
  const counts = { up: 0, unhealthy: 0, unavail: 0, draining: 0, checking: 0, down: 0, unknown: 0 };
  for (const peer of peers) counts[peer.state] = (counts[peer.state] ?? 0) + 1;
  return counts;
}

function summarise(instances) {
  const byState = { up: 0, unhealthy: 0, unavail: 0, draining: 0, checking: 0, down: 0, unknown: 0 };
  let peers = 0;
  let upstreams = 0;
  for (const instance of instances) {
    peers += instance.peerCount;
    upstreams += instance.upstreams.length;
    for (const [state, count] of Object.entries(instance.states)) {
      byState[state] = (byState[state] ?? 0) + count;
    }
  }
  return {
    instances: instances.length,
    upstreams,
    peers,
    byState,
    staleInstances: instances.filter((instance) => instance.stale).length,
    unhealthyPeers: byState.down + byState.unhealthy + byState.unavail,
  };
}

// States in the order the filter chips are shown: worst first, "unknown" last.
export const FILTER_STATES = ['down', 'unhealthy', 'unavail', 'draining', 'checking', 'up', 'unknown'];

/**
 * Parse the `states` URL parameter into a set of states.
 * Missing/blank -> everything selected. Unknown tokens are ignored, and a value
 * with no valid token falls back to "everything" so a typo cannot silently
 * render an empty page.
 */
export function parseStates(value) {
  const tokens = String(value ?? '')
    .toLowerCase()
    .split(',')
    .map((token) => token.trim())
    .filter(Boolean);
  if (tokens.length === 0) return new Set(FILTER_STATES);
  const valid = tokens.filter((token) => FILTER_STATES.includes(token));
  return new Set(valid.length > 0 ? valid : FILTER_STATES);
}

export function serialiseStates(states) {
  return FILTER_STATES.filter((state) => states.has(state)).join(',');
}

export function allStatesSelected(states) {
  return FILTER_STATES.every((state) => states.has(state));
}

/**
 * Apply the text and state filters to a parsed model, pruning peers, then
 * upstreams, then instances that end up empty. Pure, so the filtering rules are
 * unit-tested rather than eyeballed.
 */
export function applyFilters(model, { states = new Set(FILTER_STATES), text = '' } = {}) {
  const needle = String(text ?? '').trim().toLowerCase();
  const matchesText = (values) =>
    needle === '' || values.some((value) => String(value ?? '').toLowerCase().includes(needle));

  let peers = 0;
  const instances = [];
  for (const instance of model?.instances ?? []) {
    const upstreams = [];
    for (const upstream of instance.upstreams ?? []) {
      const matching = upstream.peers.filter(
        (peer) =>
          states.has(peer.state) &&
          matchesText([instance.hostname, instance.group, upstream.name, peer.name, peer.address]),
      );
      if (matching.length > 0) {
        upstreams.push({ ...upstream, peers: matching });
        peers += matching.length;
      }
    }
    if (upstreams.length > 0) instances.push({ ...instance, upstreams });
  }

  return {
    instances,
    peers,
    totalPeers: model?.summary?.peers ?? 0,
    filtered: !allStatesSelected(states) || needle !== '',
  };
}

export function formatAge(ms) {
  if (ms === undefined) return 'never';
  if (ms < 1000) return 'now';
  const seconds = Math.round(ms / 1000);
  if (seconds < 90) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

export function formatNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  if (Math.abs(value) >= 10_000) return `${Math.round(value / 1000)}k`;
  if (Number.isInteger(value)) return String(value);
  return value.toFixed(value < 10 ? 1 : 0);
}

export function errorText(status, body) {
  const message =
    (body && typeof body === 'object' && (body.message || body.error)) ||
    (typeof body === 'string' ? body.trim().slice(0, 200) : '');
  const detail = message ? ` ${message}` : '';
  if (status === 401) return 'HTTP 401 — not signed in. Open /ui/, log in, then reload this page.';
  if (status === 403) {
    return `HTTP 403 — signed in, but the API refused the request.${detail}`;
  }
  if (status === 502) {
    return "HTTP 502 — NIM's analytics backend is unavailable. Check `kubectl -n nim get pods` (core, ingestion, clickhouse)." + detail;
  }
  return `HTTP ${status}${message ? ` — ${message}` : ''}`;
}

// ---------------------------------------------------------------------------
// Browser wiring, kept apart from the pure functions so `node --test` can
// import this module without a DOM.
// ---------------------------------------------------------------------------

export function createApp(doc, win = globalThis) {
  const state = {
    text: '',
    states: parseStates(''),
    data: null,
    timer: null,
    inflight: null,
    window: '-5m',
    refreshMs: 30_000,
  };

  const el = {
    content: doc.getElementById('content'),
    summary: doc.getElementById('summary'),
    status: doc.getElementById('status'),
    error: doc.getElementById('error'),
    origin: doc.getElementById('origin'),
    window: doc.getElementById('window'),
    filter: doc.getElementById('filter'),
    refresh: doc.getElementById('refresh'),
    auto: doc.getElementById('auto'),
    legend: doc.getElementById('legend'),
    windowSelect: doc.getElementById('window-select'),
  };

  function chip(stateName, text) {
    const span = doc.createElement('span');
    span.className = `chip state-${stateName}`;
    span.textContent = text ?? STATE_LABEL[stateName] ?? stateName;
    return span;
  }

  function renderSummary(summary) {
    el.summary.replaceChildren();
    const add = (label, value, modifier) => {
      const box = doc.createElement('div');
      box.className = `stat${modifier ? ` ${modifier}` : ''}`;
      const strong = doc.createElement('strong');
      strong.textContent = String(value);
      const caption = doc.createElement('span');
      caption.textContent = label;
      box.append(strong, caption);
      el.summary.append(box);
    };
    add('instances', summary.instances);
    add('upstreams', summary.upstreams);
    add('peers', summary.peers);
    for (const stateName of ['down', 'unhealthy', 'unavail', 'draining', 'checking', 'unknown']) {
      if (summary.byState[stateName]) add(STATE_LABEL[stateName], summary.byState[stateName], `stat-${stateName}`);
    }
    if (summary.staleInstances) add('stale instances', summary.staleInstances, 'stat-stale');
  }

  function cell(text, className) {
    const td = doc.createElement('td');
    if (className) td.className = className;
    td.textContent = text;
    return td;
  }

  function renderUpstreamTable(instance, upstream) {
    const table = doc.createElement('table');
    const caption = doc.createElement('caption');
    caption.textContent = upstream.name;
    if (upstream.rank !== STATE_RANK.up) caption.className = `state-${stateForRank(upstream.rank)}`;
    table.append(caption);

    const head = doc.createElement('thead');
    const headRow = doc.createElement('tr');
    // Every column says what it counts on hover: "hc 0/80" is meaningless
    // without knowing it is failed/total active health checks in the window.
    const columns = [
      ['peer', 'Peer name as configured, with the address nginx actually connects to'],
      ['state', 'From plus.http.upstream.peers.state.*, worst first: down > unhealthy > unavail > draining > checking > up'],
      ['req', 'Requests sent to this peer in the window'],
      ['fails', 'Unsuccessful attempts in the window (passive max_fails accounting)'],
      ['resp', 'Mean response time over the responses in the window; — when the peer answered nothing'],
      ['hc', 'Active health checks: failed/total in the window (Plus health_check directive)'],
      ['seen', 'Age of this peer’s newest sample'],
    ];
    for (const [label, title] of columns) {
      const th = doc.createElement('th');
      th.textContent = label;
      th.title = title;
      if (label === 'hc') th.setAttribute('aria-label', 'active health checks, failed over total');
      headRow.append(th);
    }
    head.append(headRow);
    table.append(head);

    const body = doc.createElement('tbody');
    for (const peer of upstream.peers) {
      const tr = doc.createElement('tr');
      tr.className = `peer state-${peer.state}${peer.stale ? ' stale' : ''}`;

      const peerCell = doc.createElement('td');
      peerCell.className = 'peer-name';
      peerCell.textContent = peer.name;
      if (peer.address && peer.address !== peer.name) {
        const address = doc.createElement('small');
        address.textContent = peer.address;
        peerCell.append(address);
      }
      tr.append(peerCell);

      const stateCell = doc.createElement('td');
      stateCell.append(chip(peer.state));
      tr.append(stateCell);

      tr.append(cell(formatNumber(peer.diag.requests), 'num'));
      tr.append(cell(formatNumber(peer.diag.fails), 'num'));
      // response.time is the average over responses, so it is 0 (not "fast")
      // when the peer answered nothing in the window -- show "—" instead.
      const responded = typeof peer.diag.responses === 'number' && peer.diag.responses > 0;
      tr.append(cell(
        responded && typeof peer.diag.responseTime === 'number'
          ? `${Math.round(peer.diag.responseTime)}ms`
          : '—',
        'num',
      ));
      tr.append(cell(
        typeof peer.diag.hcChecks === 'number' && peer.diag.hcChecks > 0
          ? `${formatNumber(peer.diag.hcFails ?? 0)}/${formatNumber(peer.diag.hcChecks)}`
          : '—',
        'num',
      ));
      tr.append(cell(formatAge(peer.ageMs), 'num muted'));
      body.append(tr);
    }

    if (body.childElementCount === 0) return null;
    table.append(body);
    return table;
  }

  function renderInstances() {
    el.content.replaceChildren();
    if (!state.data) return;

    const result = applyFilters(state.data, { states: state.states, text: state.text });
    if (result.instances.length === 0) {
      const p = doc.createElement('p');
      p.className = 'empty';
      if (state.data.summary.peers === 0) {
        p.textContent =
          `No upstream peer metrics in the last ${state.window.replace(/^-/, '')}. ` +
          'The instances may not be reporting — check Instances in /ui/.';
      } else {
        p.textContent = describeFilters(result);
      }
      el.content.append(p);
      return;
    }

    for (const instance of result.instances) {
      const section = doc.createElement('section');
      section.className = `instance state-${instance.worst}`;

      const header = doc.createElement('header');
      const title = doc.createElement('h2');
      title.textContent = instance.hostname;
      header.append(title);

      const meta = doc.createElement('div');
      meta.className = 'instance-meta';
      if (instance.group && instance.group !== instance.hostname) {
        const group = doc.createElement('span');
        group.className = 'group';
        group.textContent = instance.group;
        meta.append(group);
      }
      const counts = doc.createElement('span');
      counts.textContent =
        `${instance.upstreams.length} upstream${instance.upstreams.length === 1 ? '' : 's'}, ` +
        `${instance.peerCount} peer${instance.peerCount === 1 ? '' : 's'}`;
      meta.append(counts);

      for (const peerState of ['down', 'unhealthy', 'unavail', 'draining', 'checking', 'unknown']) {
        const count = instance.states[peerState];
        if (count) meta.append(chip(peerState, `${count} ${STATE_LABEL[peerState]}`));
      }
      if (instance.stale) {
        const stale = doc.createElement('span');
        stale.className = 'chip state-stale';
        stale.textContent =
          `stale · last seen ${instance.lastSeen ? `${formatAge(Date.now() - instance.lastSeen)} ago` : 'never'}`;
        meta.append(stale);
      }
      header.append(meta);
      section.append(header);

      for (const upstream of instance.upstreams) {
        const table = renderUpstreamTable(instance, upstream);
        if (table) section.append(table);
      }
      el.content.append(section);
    }
  }

  // One sentence describing why the page is showing fewer peers than it has.
  function describeFilters(result) {
    const parts = [];
    if (!allStatesSelected(state.states)) {
      const labels = FILTER_STATES.filter((s) => state.states.has(s)).map((s) => STATE_LABEL[s]);
      parts.push(`state ${labels.join(' or ')}`);
    }
    if (state.text) parts.push(`text "${state.text}"`);
    const what = parts.length > 0 ? parts.join(' and ') : 'filters';
    return `No peers match ${what}. ${result.totalPeers} peer(s) are reporting; clear the filters to see them.`;
  }

  function setStatus(text, kind = '') {
    el.status.textContent = text;
    el.status.className = `status ${kind}`.trim();
  }

  function renderFailure(message) {
    // No previous data to fall back on: show why, instead of an eternal
    // "Loading…". With data already on screen we keep it and let the banner
    // explain that it is now stale -- last-known state beats a blank page.
    el.summary.replaceChildren();
    el.content.replaceChildren();
    const p = doc.createElement('p');
    p.className = 'empty failing';
    p.textContent = message;
    el.content.append(p);
  }

  async function load() {
    if (state.inflight) state.inflight.abort();
    const controller = new win.AbortController();
    state.inflight = controller;
    setStatus('loading…');
    try {
      const query = buildQuery({ window: state.window });
      const response = await win.fetch(`/api/platform/v1/analytics/metrics?${query}`, {
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      const text = await response.text();
      let body;
      try {
        body = text ? JSON.parse(text) : undefined;
      } catch {
        body = text;
      }
      if (!response.ok) throw new Error(errorText(response.status, body));

      state.data = parseMetrics(body, { window: state.window });
      el.error.hidden = true;
      el.error.textContent = '';
      renderSummary(state.data.summary);
      renderInstances();
      const needsAttention = state.data.summary.unhealthyPeers;
      setStatus(
        `${new Date().toLocaleTimeString()} · ${state.data.summary.peers} peers` +
          `${needsAttention ? ` · ${needsAttention} need attention` : ''}`,
        needsAttention ? 'warn' : 'ok',
      );
    } catch (error) {
      if (error?.name === 'AbortError') return;
      const message = String(error?.message ?? error);
      el.error.hidden = false;
      el.error.textContent = message;
      if (state.data) {
        // Keep the last good table; the banner and the status say the refresh
        // failed, so nobody mistakes it for live data.
        setStatus('refresh failed · showing last good data', 'warn');
      } else {
        renderFailure(message);
        setStatus('failed', 'warn');
      }
    } finally {
      if (state.inflight === controller) state.inflight = null;
    }
  }

  function schedule() {
    if (state.timer) clearInterval(state.timer);
    state.timer = null;
    if (!el.auto.checked) return;
    state.timer = setInterval(() => {
      if (doc.visibilityState === 'visible') load();
    }, state.refreshMs);
  }

  // The legend doubles as the state filter: each chip is a toggle, and clicking
  // its label switches to "only this state". Chips are buttons so they are
  // keyboard reachable, and the selected ones are pressed (aria-pressed).
  function renderLegend() {
    el.legend.replaceChildren();

    const label = doc.createElement('span');
    label.className = 'legend-label';
    label.textContent = 'states';
    el.legend.append(label);

    for (const stateName of FILTER_STATES) {
      const selected = state.states.has(stateName);
      const button = doc.createElement('button');
      button.type = 'button';
      button.className = `chip state-${stateName}${selected ? '' : ' off'}`;
      button.textContent = STATE_LABEL[stateName] ?? stateName;
      button.setAttribute('aria-pressed', String(selected));
      const label = STATE_LABEL[stateName] ?? stateName;
      // Plain click isolates when everything is showing (the common "show me only
      // the down ones"), then toggles within a subset. Shift-click always toggles,
      // for building a set like {down, unhealthy}.
      button.title = allStatesSelected(state.states)
        ? `Show only ${label} peers (shift-click to add or remove)`
        : `${selected ? 'Remove' : 'Add'} ${label} peers (shift-click toggles)`;
      button.addEventListener('click', (event) => {
        const onlyThis = state.states.size === 1 && state.states.has(stateName);
        if (event.shiftKey) {
          if (selected) {
            // Never let the filter become empty -- that reads as "broken".
            state.states = state.states.size === 1 ? new Set(FILTER_STATES) : new Set([...state.states].filter((s) => s !== stateName));
          } else {
            state.states.add(stateName);
          }
        } else if (allStatesSelected(state.states)) {
          state.states = new Set([stateName]);
        } else if (onlyThis) {
          state.states = new Set(FILTER_STATES);
        } else if (selected) {
          state.states.delete(stateName);
        } else {
          state.states.add(stateName);
        }
        renderLegend();
        applyStateToUrl();
        renderInstances();
      });
      el.legend.append(button);
    }

    if (!allStatesSelected(state.states)) {
      const clear = doc.createElement('button');
      clear.type = 'button';
      clear.className = 'chip clear';
      clear.textContent = 'show all';
      clear.addEventListener('click', () => {
        state.states = new Set(FILTER_STATES);
        renderLegend();
        applyStateToUrl();
        renderInstances();
      });
      el.legend.append(clear);
    }
  }

  // The time-range dropdown mirrors NIM's "Last 6 hours". An arbitrary ?window=
  // value gets its own option so it is never silently rewritten.
  function syncWindowSelect() {
    const select = el.windowSelect;
    if (!select) return;
    if (![...select.options].some((option) => option.value === state.window)) {
      const option = doc.createElement('option');
      option.value = state.window;
      option.textContent = `Last ${state.window.replace(/^-/, '')}`;
      select.append(option);
    }
    select.value = state.window;
  }

  // Keep the URL shareable: /?states=down,unhealthy. The full set is omitted so
  // the default URL stays clean.
  //
  // When framed (index.html), the address the user can copy is the *parent's*,
  // so the state is written there; otherwise the inner frame's URL would carry
  // the filters and the visible URL would not.
  function applyStateToUrl() {
    const target = win.parent && win.parent !== win ? win.parent : win;
    let url;
    try {
      url = new URL(target.location.href);
    } catch {
      return;   // framed by another origin: leave the URL alone
    }
    if (allStatesSelected(state.states)) url.searchParams.delete('states');
    else url.searchParams.set('states', serialiseStates(state.states));
    if (state.text) url.searchParams.set('q', state.text);
    else url.searchParams.delete('q');
    if (state.window !== '-5m') url.searchParams.set('window', state.window);
    else url.searchParams.delete('window');
    try {
      target.history.replaceState(null, '', url);
    } catch { /* ignore */ }
  }

  function init() {
    // Framed by index.html: that shell already shows NIM's real sidebar and top
    // bar, so ours would be chrome inside chrome.
    if (win.parent && win.parent !== win) doc.body.classList.add('embedded');

    const params = new URLSearchParams(win.location.search);
    state.states = parseStates(params.get('states'));
    state.text = (params.get('q') ?? '').trim().toLowerCase();
    if (state.text) el.filter.value = params.get('q');
    state.window = params.get('window') || '-5m';
    const refresh = Number(params.get('refresh'));
    if (Number.isFinite(refresh) && refresh >= 5) state.refreshMs = refresh * 1000;

    el.origin.textContent = win.location.host;
    syncWindowSelect();
    el.windowSelect?.addEventListener('change', () => {
      state.window = el.windowSelect.value;
      applyStateToUrl();
      syncWindowSelect();
      load();
    });
    el.window.textContent = `refresh ${state.refreshMs / 1000}s`;
    el.filter.addEventListener('input', () => {
      state.text = el.filter.value.trim().toLowerCase();
      applyStateToUrl();
      renderInstances();
    });
    el.refresh.addEventListener('click', load);
    el.auto.addEventListener('change', () => {
      schedule();
      if (el.auto.checked) load();
    });
    doc.addEventListener('visibilitychange', () => {
      if (doc.visibilityState === 'visible' && el.auto.checked) load();
    });

    renderLegend();
    applyStateToUrl();

    load();
    schedule();
  }

  return { init, load, state };
}

if (typeof document !== 'undefined') {
  createApp(document).init();
}
