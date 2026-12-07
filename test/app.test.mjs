// Pure-logic tests: no DOM, no network. Fixtures are real NIM payloads captured
// from two deployments, so the shapes under test are the shapes in production.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import test from 'node:test';

import {
  DEFAULT_STALE_AFTER_MS,
  FILTER_STATES,
  STATE_METRICS,
  allStatesSelected,
  applyFilters,
  buildQuery,
  errorText,
  formatAge,
  formatNumber,
  metricNames,
  parseMetrics,
  parseStates,
  serialiseStates,
  resolveState,
  stateRank,
} from '../site/app.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name) => JSON.parse(readFileSync(join(here, 'fixtures', name), 'utf8'));

const k3s = fixture('k3s-live.json');
const ovh = fixture('stale-week.json');

// Captured at 2026-12-07T09:33:52Z; ovh's newest sample is 2026-12-03T05:43:46Z.
// k3s NOW is derived from the payload itself: the fixture ages as the repo
// ages, and a hardcoded clock would turn a stable fixture into a stale one.
const NOW = Date.parse('2026-12-07T09:40:00Z');

function newestTimestamp(payload) {
  let newest = 0;
  for (const metric of payload.metrics ?? []) {
    for (const series of metric.series ?? []) {
      const last = series.timestamps?.at(-1);
      const parsed = last ? Date.parse(last) : NaN;
      if (parsed > newest) newest = parsed;
    }
  }
  return newest;
}

// "Now" is the newest k3s sample plus a few seconds, so freshness assertions
// test the threshold rather than how long the fixture has sat in git.
const K3S_NOW = newestTimestamp(k3s) + 5_000;

test('metric names cover every state plus diagnostics', () => {
  const names = metricNames().split(',');
  for (const state of STATE_METRICS) {
    assert.ok(names.includes(`plus.http.upstream.peers.state.${state}`), `missing state.${state}`);
  }
  assert.ok(names.includes('plus.http.upstream.peers.request.count'));
  assert.ok(names.includes('plus.http.upstream.peers.health_checks.fails'));
});

test('query omits groupBy, which NIM rejects unless a metric is aggregated', () => {
  const query = buildQuery({ window: '-5m' });
  assert.equal(query.get('groupBy'), null);
  assert.equal(query.get('startTime'), '-5m');
  assert.equal(query.get('names'), metricNames());
});

test('state resolution prefers the state that needs attention', () => {
  // Healthy.
  assert.equal(resolveState({ up: 1, down: 0 }), 'up');
  // An unhealthy peer still serves, so it is up=1 *and* unhealthy=1.
  assert.equal(resolveState({ up: 1, unhealthy: 1 }), 'unhealthy');
  assert.equal(resolveState({ up: 0, down: 1 }), 'down');
  assert.equal(resolveState({ up: 0, unavail: 1, draining: 1 }), 'unavail');
  assert.equal(resolveState({ up: 0, draining: 1 }), 'draining');
  assert.equal(resolveState({ up: 0, checking: 1 }), 'checking');
  // Nothing reported at all.
  assert.equal(resolveState({}), 'unknown');
  assert.equal(resolveState({ up: 0, down: 0 }), 'unknown');
});

test('worst state sorts first', () => {
  assert.ok(stateRank('down') < stateRank('unhealthy'));
  assert.ok(stateRank('unhealthy') < stateRank('unavail'));
  assert.ok(stateRank('unavail') < stateRank('draining'));
  assert.ok(stateRank('draining') < stateRank('checking'));
  assert.ok(stateRank('checking') < stateRank('up'));
  assert.ok(stateRank('up') < stateRank('unknown'));
  assert.equal(stateRank('not-a-state'), stateRank('unknown'));
});

test('parses the k8s fixture into instances, upstreams and peers', () => {
  const model = parseMetrics(k3s, { now: K3S_NOW });

  assert.equal(model.summary.instances, 3);
  assert.equal(model.summary.peers, 3);
  assert.equal(model.summary.upstreams, 3);
  assert.equal(model.summary.unhealthyPeers, 0);
  assert.equal(model.summary.staleInstances, 0, 'k3s fixture is fresh relative to its own newest sample');

  const instance = model.instances.find((i) => i.hostname.startsWith('nginx-ingress-demo-controller'));
  assert.ok(instance, 'expected the demo controller instance');
  assert.equal(instance.group, 'nginx-ingress-demo-controller');
  assert.equal(instance.upstreams[0].name, 'vs_default_vs-demo-waf_demo-waf-demo');
  assert.equal(instance.upstreams[0].peers[0].address, '10.52.7.46:8080');
  assert.equal(instance.upstreams[0].peers[0].state, 'up');
});

test('diagnostics are attached to the right peer', () => {
  const model = parseMetrics(k3s, { now: K3S_NOW });
  const peer = model.instances
    .flatMap((i) => i.upstreams)
    .flatMap((u) => u.peers)
    .find((p) => p.address === '10.52.7.46:8080');
  assert.ok(peer, 'expected the demo peer');
  assert.equal(typeof peer.diag.requests, 'number');
  assert.equal(typeof peer.diag.hcChecks, 'number');
  assert.equal(peer.diag.requests >= 0, true);
});

test('parallel timestamps/values arrays: the sample is values, not timestamps', () => {
  const payload = {
    metrics: [
      {
        name: 'plus.http.upstream.peers.state.up',
        series: [
          {
            dimensions: { instance_group: 'g', hostname: 'h', upstream: 'u', 'peer.name': 'p:80', 'peer.address': 'p:80' },
            // timestamps are ISO strings; values are numbers. A regression that
            // reads timestamps.at(-1).value would yield undefined here.
            timestamps: ['2026-12-07T09:00:00Z', '2026-12-07T09:01:00Z'],
            values: [1, 1],
          },
        ],
      },
    ],
  };
  const model = parseMetrics(payload, { now: Date.parse('2026-12-07T09:02:00Z') });
  assert.equal(model.instances[0].upstreams[0].peers[0].state, 'up');
  assert.equal(model.instances[0].upstreams[0].peers[0].ageMs, 60_000);
});

test('an instance whose newest sample is days old is stale', () => {
  const model = parseMetrics(ovh, { now: NOW });
  assert.ok(model.summary.instances > 0, 'ovh fixture has history');
  assert.equal(model.summary.staleInstances, model.summary.instances, 'every ovh instance is stale');
  for (const instance of model.instances) {
    assert.equal(instance.stale, true);
    assert.ok(instance.lastSeen < NOW - DEFAULT_STALE_AFTER_MS);
  }
});

test('stale threshold is three scrape intervals', () => {
  assert.equal(DEFAULT_STALE_AFTER_MS, 180_000);
});

test('empty payload renders an empty model instead of throwing', () => {
  for (const payload of [{}, { metrics: [] }, undefined, null]) {
    const model = parseMetrics(payload, { now: NOW });
    assert.deepEqual(model.instances, []);
    assert.equal(model.summary.peers, 0);
  }
});

test('series without peer dimensions are ignored', () => {
  const payload = {
    metrics: [
      {
        name: 'plus.http.upstream.peers.state.up',
        series: [{ dimensions: { hostname: 'h', upstream: 'u' }, timestamps: ['2026-12-07T09:00:00Z'], values: [1] }],
      },
    ],
  };
  assert.equal(parseMetrics(payload, { now: NOW }).summary.peers, 0);
});

test('unknown metric names do not leak into the peer model', () => {
  const payload = {
    metrics: [
      {
        name: 'plus.http.upstream.peers.something.new',
        series: [{ dimensions: { hostname: 'h', upstream: 'u', 'peer.name': 'p:80' }, timestamps: ['2026-12-07T09:00:00Z'], values: [7] }],
      },
    ],
  };
  assert.equal(parseMetrics(payload, { now: NOW }).summary.peers, 0);
});

test('one peer appearing in several state metrics yields a single row', () => {
  const dims = { instance_group: 'g', hostname: 'h', upstream: 'u', 'peer.name': 'p:80', 'peer.address': 'p:80' };
  const series = (values) => [{ dimensions: dims, timestamps: ['2026-12-07T09:00:00Z'], values }];
  const payload = {
    metrics: [
      { name: 'plus.http.upstream.peers.state.up', series: series([0]) },
      { name: 'plus.http.upstream.peers.state.down', series: series([1]) },
      { name: 'plus.http.upstream.peers.state.unhealthy', series: series([0]) },
    ],
  };
  const model = parseMetrics(payload, { now: NOW });
  assert.equal(model.summary.peers, 1);
  assert.equal(model.instances[0].upstreams[0].peers[0].state, 'down');
});

test('sorting puts the sickest instance and peer first', () => {
  const dims = (host, peer) => ({ instance_group: 'g', hostname: host, upstream: 'u', 'peer.name': peer, 'peer.address': peer });
  const mk = (host, peer, state) => ({
    name: `plus.http.upstream.peers.state.${state}`,
    series: [{ dimensions: dims(host, peer), timestamps: ['2026-12-07T09:00:00Z'], values: [1] }],
  });
  const payload = {
    metrics: [mk('healthy-host', 'p1:80', 'up'), mk('sick-host', 'p2:80', 'down')],
  };
  const model = parseMetrics(payload, { now: NOW });
  assert.equal(model.instances[0].hostname, 'sick-host');
  assert.equal(model.summary.unhealthyPeers, 1);
});

test('formatters stay readable at the edges', () => {
  assert.equal(formatAge(undefined), 'never');
  assert.equal(formatAge(500), 'now');
  assert.equal(formatAge(45_000), '45s');
  assert.equal(formatAge(600_000), '10m');
  assert.equal(formatAge(7_200_000), '2h');
  assert.equal(formatAge(4 * 86_400_000), '4d');

  assert.equal(formatNumber(undefined), '—');
  assert.equal(formatNumber(0), '0');
  assert.equal(formatNumber(1234), '1234');
  assert.equal(formatNumber(12_345), '12k');
  assert.equal(formatNumber(2.25), '2.3');
});

test('errors explain what to do, not just what failed', () => {
  assert.match(errorText(401, {}), /not signed in/);
  assert.match(errorText(403, { message: 'forbidden' }), /forbidden/);
  assert.match(errorText(502, {}), /analytics backend/);
  // The real 502 body from /api/platform/v1/metrics.
  assert.match(errorText(502, { code: 502, message: 'Upstream Unavailable' }), /Upstream Unavailable/);
  // A non-JSON body (HTML error page) must not crash the message.
  assert.match(errorText(500, '<html>oops</html>'), /HTTP 500/);
});


// ---------------------------------------------------------------------------
// State filter
// ---------------------------------------------------------------------------

test('no states parameter means every state is selected', () => {
  for (const value of [undefined, null, '', '   ']) {
    assert.deepEqual([...parseStates(value)].sort(), [...FILTER_STATES].sort());
  }
});

test('a states parameter selects exactly the states named', () => {
  assert.deepEqual([...parseStates('down,unhealthy')].sort(), ['down', 'unhealthy']);
  assert.deepEqual([...parseStates('DOWN, Unhealthy')].sort(), ['down', 'unhealthy']);
});

test('unknown state tokens are ignored, and an all-unknown value falls back to everything', () => {
  // One valid token among junk: keep the valid one.
  assert.deepEqual([...parseStates('down,nonsense')], ['down']);
  // Nothing valid at all: a typo must not blank the page.
  assert.deepEqual([...parseStates('nonsense,also-nonsense')].sort(), [...FILTER_STATES].sort());
});

test('states round-trip through the URL form in a stable order', () => {
  const states = parseStates('up,down');
  assert.equal(serialiseStates(states), 'down,up');
  assert.deepEqual([...parseStates(serialiseStates(states))].sort(), ['down', 'up']);
  assert.equal(serialiseStates(parseStates('')), FILTER_STATES.join(','));
});

test('allStatesSelected compares the full set, not a subset', () => {
  assert.equal(allStatesSelected(parseStates('')), true);
  assert.equal(allStatesSelected(new Set(FILTER_STATES)), true);
  assert.equal(allStatesSelected(new Set(['down'])), false);
});

test('filtering by state prunes peers, then empty upstreams and instances', () => {
  const model = parseMetrics(ovh, { now: NOW });

  const bad = applyFilters(model, { states: parseStates('unavail') });
  assert.equal(bad.peers, 6, 'six unavail peers in the fixture');
  assert.equal(bad.instances.length, 2, 'both instances still have peers');
  assert.equal(bad.totalPeers, 12);
  assert.equal(bad.filtered, true);
  for (const instance of bad.instances) {
    for (const upstream of instance.upstreams) {
      for (const peer of upstream.peers) assert.equal(peer.state, 'unavail');
    }
  }

  // A state that is present in the model but has no peers must empty the page,
  // and report itself as filtered rather than as "no data".
  const down = applyFilters(model, { states: parseStates('down') });
  assert.equal(down.peers, 0);
  assert.equal(down.instances.length, 0);
  assert.equal(down.totalPeers, 12);
  assert.equal(down.filtered, true);
});

test('filtering by every state is the same as not filtering', () => {
  const model = parseMetrics(ovh, { now: NOW });
  const all = applyFilters(model, { states: parseStates('') });
  assert.equal(all.peers, model.summary.peers);
  assert.equal(all.instances.length, model.instances.length);
  assert.equal(all.filtered, false);
});

test('text and state filters combine', () => {
  const model = parseMetrics(ovh, { now: NOW });
  const both = applyFilters(model, { states: parseStates('up'), text: 'httpbin' });
  assert.equal(both.filtered, true);
  assert.ok(both.peers > 0);
  for (const instance of both.instances) {
    for (const upstream of instance.upstreams) {
      for (const peer of upstream.peers) {
        assert.equal(peer.state, 'up');
        assert.match(`${peer.name} ${peer.address}`, /httpbin/);
      }
    }
  }

  // A state filter that excludes everything the text matches yields nothing.
  const empty = applyFilters(model, { states: parseStates('draining'), text: 'httpbin' });
  assert.equal(empty.peers, 0);
});

test('the text filter matches instance and upstream names, not only peers', () => {
  const model = parseMetrics(ovh, { now: NOW });
  const byInstance = applyFilters(model, { text: 'plus-k8s-1' });
  assert.equal(byInstance.instances.length, 1);
  assert.equal(byInstance.instances[0].hostname, 'plus-k8s-1');

  const byUpstream = applyFilters(model, { text: 'httpbin' });
  assert.equal(byUpstream.instances.length, 2);
  assert.equal(byUpstream.peers, 12);
});

test('applyFilters tolerates an empty model', () => {
  const result = applyFilters({ instances: [] }, {});
  assert.deepEqual(result.instances, []);
  assert.equal(result.peers, 0);
  assert.equal(result.totalPeers, 0);
  assert.equal(result.filtered, false);
});
