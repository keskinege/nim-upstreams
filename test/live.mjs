#!/usr/bin/env node
// Live contract check against a real NIM. This is the script that proves the
// query in app.js is the query NIM actually accepts -- it runs the same names
// and window through the same endpoint.
//
//   NIM_URL=https://nim.example.com node test/live.mjs
//   NIM_URL=https://nim.example.com NIM_USER=admin NIM_PASSWORD=… node test/live.mjs
//
// Credentials come from ~/.config/nimctl/admin.pw by default (the same file
// nimctl uses), never from this repository.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { buildQuery, formatAge, metricNames, parseMetrics } from '../site/app.js';

const url = process.env.NIM_URL;
if (!url) {
  console.error('set NIM_URL (e.g. NIM_URL=https://nim.example.com node test/live.mjs)');
  process.exit(2);
}
const user = process.env.NIM_USER ?? 'admin';
const passwordFile = process.env.NIM_PW_FILE ?? join(homedir(), '.config/nimctl/admin.pw');
const window = process.env.NIM_WINDOW ?? '-5m';
const endpoint = `${url.replace(/\/$/, '')}/api/platform/v1/analytics/metrics`;

function credentials() {
  if (process.env.NIM_PASSWORD) return process.env.NIM_PASSWORD;
  try {
    return readFileSync(passwordFile, 'utf8').trim();
  } catch {
    return null;
  }
}

const password = credentials();
const headers = { Accept: 'application/json' };
if (password) headers.Authorization = `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
// For a NIM whose apigw auth is disabled and which relies on the ingress to
// inject identity (the k3s-gh deployment): set NIM_IDENTITY=1.
if (process.env.NIM_IDENTITY_USER) {
  headers['Nginx-Management-Suite-User'] = process.env.NIM_IDENTITY_USER;
  headers['Nginx-Management-Suite-Username'] = process.env.NIM_IDENTITY_USER.split('@')[0];
  headers['Nginx-Management-Suite-Groups'] = process.env.NIM_IDENTITY_GROUP ?? 'admin';
}

// NIM's apigw serves a self-signed certificate on a bare-metal install.
if (process.env.NIM_VERIFY !== '1') process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const started = Date.now();
const response = await fetch(`${endpoint}?${buildQuery({ window })}`, { headers });
const body = await response.json().catch(() => undefined);
const elapsed = Date.now() - started;

console.log(`${response.status} ${endpoint} (${elapsed}ms, window ${window})`);
console.log(`names: ${metricNames().split(',').length} metrics requested`);

if (!response.ok) {
  console.error(`FAIL: ${JSON.stringify(body)?.slice(0, 400)}`);
  process.exit(1);
}

for (const metric of body.metrics ?? []) {
  if (!Array.isArray(metric.series)) continue;
  for (const series of metric.series) {
    const t = series.timestamps?.length ?? 0;
    const v = series.values?.length ?? 0;
    if (t !== v) {
      console.error(`FAIL: ${metric.name} has ${t} timestamps but ${v} values -- arrays must be parallel`);
      process.exit(1);
    }
  }
}

const model = parseMetrics(body);
console.log(
  `parsed: ${model.summary.instances} instances, ${model.summary.upstreams} upstreams, ` +
    `${model.summary.peers} peers, ${model.summary.unhealthyPeers} needing attention, ` +
    `${model.summary.staleInstances} stale`,
);

for (const instance of model.instances) {
  const age = instance.lastSeen ? `${formatAge(Date.now() - instance.lastSeen)} ago` : 'never';
  console.log(`\n${instance.worst.toUpperCase().padEnd(9)} ${instance.hostname}${instance.group ? ` (${instance.group})` : ''} -- last seen ${age}`);
  for (const upstream of instance.upstreams) {
    console.log(`  ${upstream.name}`);
    for (const peer of upstream.peers) {
      console.log(
        `    ${peer.state.padEnd(9)} ${peer.name.padEnd(28)} req=${peer.diag.requests ?? '—'} ` +
          `fails=${peer.diag.fails ?? '—'} resp=${peer.diag.responseTime ? `${Math.round(peer.diag.responseTime)}ms` : '—'}`,
      );
    }
  }
}

if (model.summary.peers === 0) {
  console.log(`\nNo peer series in the last ${window}. That is a valid answer -- NIM returns` +
    ' 200 with an empty metrics array when no instance reported in the window.');
}
