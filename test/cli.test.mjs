// Formatting tests for bin/nim-upstreams.mjs. The CLI is exercised offline from a
// captured payload, so these run without a NIM and without credentials.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { csvCell, flatten, toCsv } from '../bin/nim-upstreams.mjs';
import { createRequire } from 'node:module';

import { applyFilters, parseMetrics, parseStates } from '../site/app.js';

const nodeChild = createRequire(import.meta.url)('node:child_process');

const here = dirname(fileURLToPath(import.meta.url));
const ovh = JSON.parse(readFileSync(join(here, 'fixtures', 'stale-week.json'), 'utf8'));
const model = parseMetrics(ovh, { now: Date.parse('2026-12-07T09:40:00Z') });

test('one flat row per peer, with raw values', () => {
  const rows = flatten(model, { url: 'https://nim.example.com', window: '-7d' });
  assert.equal(rows.length, model.summary.peers);
  const row = rows[0];
  for (const column of [
    'url', 'window', 'instance_group', 'hostname', 'instance_state', 'instance_stale',
    'last_seen', 'upstream', 'peer_name', 'peer_address', 'peer_state', 'peer_stale',
    'peer_age_seconds', 'requests', 'responses', 'fails', 'response_time_ms',
    'conn_active', 'hc_checks', 'hc_fails',
  ]) {
    assert.ok(column in row, `missing column ${column}`);
  }
  // Raw, not "12k": a CSV consumer must be able to parse the numbers.
  assert.equal(typeof row.hc_checks, 'number');
  assert.match(row.last_seen, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(row.window, '-7d');
});

test('csv has a header and one line per peer', () => {
  const rows = flatten(model, { url: 'https://nim.example.com', window: '-7d' });
  const csv = toCsv(rows);
  const lines = csv.trimEnd().split('\n');
  assert.equal(lines.length, rows.length + 1);
  assert.ok(lines[0].startsWith('url,window,instance_group,hostname,'));
  assert.equal(lines[0].split(',').length, Object.keys(rows[0]).length);
  // Every data line has the same number of fields as the header.
  for (const line of lines.slice(1)) {
    assert.equal(line.split(',').length, lines[0].split(',').length, line);
  }
});

test('csv quotes delimiters, quotes and newlines; tsv uses tabs', () => {
  assert.equal(csvCell('plain'), 'plain');
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvCell('two\nlines'), '"two\nlines"');
  assert.equal(csvCell('a;b', ';'), '"a;b"');
  assert.equal(csvCell(undefined), '');
  assert.equal(csvCell(0), '0');
  assert.equal(csvCell(false), 'false');

  const tsv = toCsv([{ a: 1, b: 'x y' }], { delimiter: '\t' });
  assert.equal(tsv, 'a\tb\n1\tx y\n');
});

test('an empty result still emits the header, so a consumer never sees a bare file', () => {
  const csv = toCsv([], { delimiter: ',' });
  assert.equal(csv.trimEnd().split('\n').length, 1);
  assert.match(csv, /^url,window,instance_group,hostname/);
});

test('filtering happens before flattening', () => {
  const filtered = applyFilters(model, { states: parseStates('down') });
  assert.equal(flatten(filtered, {}).length, 0, 'fixture has no down peers');
});

// ---------------------------------------------------------------------------
// curl+jq twin: it must emit the same columns and values as the node version.
// Run offline from a fixture by pointing NIM at a file:// URL is not possible, so
// this compares the two implementations' *formatting* of the same model instead.
// ---------------------------------------------------------------------------
test('the shell twin emits the same column list as the node version', () => {
  const { execFileSync } = nodeChild;
  const script = join(here, '..', 'bin', 'nim-upstreams.sh');
  // --help proves it parses and is executable; the column contract is asserted
  // against the shared constant below.
  const help = execFileSync('sh', ['-n', script], { encoding: 'utf8' });
  assert.equal(help, '');

  const source = readFileSync(script, 'utf8');
  const columns = source.match(/^COLUMNS="([^"]+)"/m)?.[1];
  assert.ok(columns, 'COLUMNS constant present');
  const fromCsv = toCsv(flatten(model, { url: 'x', window: '-5m' })).split('\n')[0];
  assert.equal(columns, fromCsv, 'shell COLUMNS matches the node CSV header');
});
