#!/usr/bin/env node
// Command-line twin of the upstream status page.
//
// nimctl has `upstreams list`, which answers most of this, but its table has no
// hostname column: on a NIM with several instances the same upstream/peer pair
// from different instances collapses into one row. This prints what the page
// prints instead -- grouped by instance, worst state first -- and reuses the
// page's own parser, so the CLI and the page cannot drift apart.
//
//   ./bin/nim-upstreams.mjs --context lab
//   ./bin/nim-upstreams.mjs --context lab --format csv > peers.csv
//   ./bin/nim-upstreams.mjs --context lab --format csv --delimiter ';'
//   ./bin/nim-upstreams.mjs --context lab --format json | jq '.instances[].hostname'
//   ./bin/nim-upstreams.mjs --context lab --state down,unhealthy --strict
//   ./bin/nim-upstreams.mjs --input payload.json --format csv     # offline
//
// Formats: table (default, for humans), csv, tsv, json (nested model, same shape
// as the page) and ndjson (one object per peer, for streaming).
//
// Credentials come from the nimctl context (~/.config/nimctl/config.toml) or
// from explicit flags / environment. Nothing is written anywhere.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { applyFilters, formatAge, formatNumber, metricNames, parseMetrics, parseStates } from '../site/app.js';

// ---------------------------------------------------------------------------
// formatting (exported so the CSV rules are unit-tested, not eyeballed)
// ---------------------------------------------------------------------------

/** One flat record per peer. Raw values, no `12k`-style shortening: this is data. */
export function flatten(model, { url = '', window = '-5m' } = {}) {
  const rows = [];
  for (const instance of model.instances ?? []) {
    for (const upstream of instance.upstreams ?? []) {
      for (const peer of upstream.peers ?? []) {
        rows.push({
          url,
          window,
          instance_group: instance.group ?? '',
          hostname: instance.hostname,
          instance_state: instance.worst ?? '',
          instance_stale: Boolean(instance.stale),
          last_seen: instance.lastSeen ? new Date(instance.lastSeen).toISOString() : '',
          upstream: upstream.name,
          peer_name: peer.name,
          peer_address: peer.address ?? '',
          peer_state: peer.state,
          peer_stale: Boolean(peer.stale),
          peer_age_seconds: peer.ageMs === undefined ? '' : Math.round(peer.ageMs / 1000),
          requests: peer.diag.requests ?? '',
          responses: peer.diag.responses ?? '',
          fails: peer.diag.fails ?? '',
          response_time_ms: peer.diag.responseTime ?? '',
          conn_active: peer.diag.connActive ?? '',
          hc_checks: peer.diag.hcChecks ?? '',
          hc_fails: peer.diag.hcFails ?? '',
        });
      }
    }
  }
  return rows;
}

/** RFC 4180: quote when the value contains the delimiter, a quote, or a newline. */
export function csvCell(value, delimiter = ',') {
  const text = value === null || value === undefined ? '' : String(value);
  if (text.includes(delimiter) || text.includes('"') || /[\r\n]/.test(text)) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

export function toCsv(rows, { delimiter = ',' } = {}) {
  if (rows.length === 0) {
    return `${[
      'url', 'window', 'instance_group', 'hostname', 'instance_state', 'instance_stale', 'last_seen',
      'upstream', 'peer_name', 'peer_address', 'peer_state', 'peer_stale', 'peer_age_seconds',
      'requests', 'responses', 'fails', 'response_time_ms', 'conn_active', 'hc_checks', 'hc_fails',
    ].join(delimiter)}\n`;
  }
  const columns = Object.keys(rows[0]);
  const lines = [columns.join(delimiter)];
  for (const row of rows) {
    lines.push(columns.map((column) => csvCell(row[column], delimiter)).join(delimiter));
  }
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// arguments
// ---------------------------------------------------------------------------

const argv = process.argv.slice(2);
const flag = (name, fallback = undefined) => {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const next = argv[i + 1];
  return next && !next.startsWith('--') ? next : true;
};

function nimctlContext(name) {
  // Minimal reader for the handful of keys we need; nimctl owns the real parser.
  const path = process.env.NIMCTL_CONFIG ?? join(homedir(), '.config/nimctl/config.toml');
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return {};
  }
  const block = text.split(/^\[/m).find((section) => section.startsWith(`contexts.${name}]`));
  if (!block) throw new Error(`no [contexts.${name}] in ${path}`);
  const get = (key) => block.match(new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`, 'm'))?.[1];
  return {
    host: get('host'),
    user: get('user'),
    passwordFile: get('password_file'),
    insecure: /insecure\s*=\s*true/.test(block),
  };
}

async function fetchPayload({ url, user, password, window }) {
  const headers = { Accept: 'application/json' };
  if (password) headers.Authorization = `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
  const query = new URLSearchParams({ names: metricNames(), startTime: window });
  const response = await fetch(`${url}/api/platform/v1/analytics/metrics?${query}`, { headers });
  const body = await response.json().catch(() => undefined);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${body?.message ?? ''}`.trim());
  }
  return body;
}

function printTable(model, filtered, { url, window }) {
  if (model.summary.peers === 0) {
    console.log(`${url}: no upstream peer metrics in the last ${window.replace(/^-/, '')}`);
    return;
  }
  for (const instance of filtered.instances) {
    const seen = instance.lastSeen ? `${formatAge(Date.now() - instance.lastSeen)} ago` : 'never';
    const counts = Object.entries(instance.states)
      .filter(([state, n]) => n > 0 && state !== 'up')
      .map(([state, n]) => `${n} ${state}`)
      .join(', ');
    console.log(
      `\n${instance.worst.toUpperCase().padEnd(10)} ${instance.hostname}` +
        `${instance.group ? ` (${instance.group})` : ''}  peers=${instance.peerCount} seen=${seen}` +
        `${instance.stale ? '  STALE' : ''}${counts ? `  [${counts}]` : ''}`,
    );
    for (const upstream of instance.upstreams) {
      console.log(`  ${upstream.name}`);
      for (const peer of upstream.peers) {
        const hc = typeof peer.diag.hcChecks === 'number' && peer.diag.hcChecks > 0
          ? `${formatNumber(peer.diag.hcFails ?? 0)}/${formatNumber(peer.diag.hcChecks)}`
          : '—';
        const resp = typeof peer.diag.responseTime === 'number' && (peer.diag.responses ?? 0) > 0
          ? `${Math.round(peer.diag.responseTime)}ms`
          : '—';
        console.log(
          `    ${peer.state.padEnd(10)} ${peer.name.padEnd(42)} ` +
            `req=${formatNumber(peer.diag.requests)} fails=${formatNumber(peer.diag.fails)} ` +
            `resp=${resp} hc=${hc} seen=${formatAge(peer.ageMs)}`,
        );
      }
    }
  }
  console.log(
    `\n${filtered.peers}/${model.summary.peers} peers` +
      `${filtered.peers !== model.summary.peers ? ' (filtered)' : ''}` +
      ` · ${model.summary.instances} instances · ${model.summary.unhealthyPeers} needing attention` +
      ` · ${model.summary.staleInstances} stale · ${url}`,
  );
}

async function main() {
  const contextName = flag('context', process.env.NIMCTL_CONTEXT);
  const context = contextName ? nimctlContext(contextName) : {};

  // Format: --json/--csv/--tsv are aliases for --format.
  let format = flag('format', 'table');
  if (format === true) format = 'table';
  if (argv.includes('--json')) format = 'json';
  if (argv.includes('--csv')) format = 'csv';
  if (argv.includes('--tsv')) format = 'tsv';
  if (!['table', 'json', 'csv', 'tsv', 'ndjson'].includes(format)) {
    console.error(`unknown --format ${format} (table|json|csv|tsv|ndjson)`);
    process.exit(2);
  }

  const input = flag('input');
  const url = (flag('url', process.env.NIM_URL ?? context.host) ?? '').replace(/\/$/, '');
  const window = flag('window', process.env.NIM_WINDOW ?? '-5m');
  const states = parseStates(flag('state', undefined) === true ? '' : flag('state', ''));
  const strict = Boolean(flag('strict', false));
  const delimiter = format === 'tsv' ? '\t' : flag('delimiter', ',') === true ? ',' : flag('delimiter', ',');

  let body;
  if (input && input !== true) {
    body = JSON.parse(readFileSync(input, 'utf8'));
  } else {
    if (!url) {
      console.error('need --context <name>, --url <url>, NIM_URL, or --input <file>');
      process.exit(2);
    }
    const user = flag('user', process.env.NIM_USER ?? context.user ?? 'admin');
    const passwordFile = flag('password-file', process.env.NIM_PW_FILE ??
      context.passwordFile ?? join(homedir(), '.config/nimctl/admin.pw'));
    let password = process.env.NIM_PASSWORD ?? '';
    if (!password) {
      try {
        password = readFileSync(passwordFile, 'utf8').trim();
      } catch {
        // No credentials: the request fails with 401 and says so.
      }
    }
    if (context.insecure || process.env.NIM_VERIFY !== '1') {
      process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    }
    try {
      body = await fetchPayload({ url, user, password, window });
    } catch (error) {
      console.error(`${url}: ${error.message}`);
      process.exit(2);
    }
  }

  const model = parseMetrics(body, { window });
  const filtered = applyFilters(model, { states });

  if (format === 'json') {
    console.log(JSON.stringify({ url, window, ...filtered }, null, 2));
  } else if (format === 'csv' || format === 'tsv') {
    process.stdout.write(toCsv(flatten(filtered, { url, window }), { delimiter: delimiter === '\t' ? '\t' : delimiter }));
  } else if (format === 'ndjson') {
    for (const row of flatten(filtered, { url, window })) console.log(JSON.stringify(row));
  } else {
    printTable(model, filtered, { url, window });
  }

  process.exit(strict && model.summary.unhealthyPeers > 0 ? 1 : 0);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await main();
}
