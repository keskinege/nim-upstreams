#!/usr/bin/env node
// Browser test with no npm dependencies: drives the installed Google Chrome
// over the DevTools Protocol (WebSocket is global in Node 22+), renders the
// page against a real NIM through test/serve.mjs, and asserts what the user
// would actually see -- including layout, which unit tests cannot catch.
//
//   NIM_URL=https://nim.example.com node test/browser.mjs   # local harness, real NIM
//   REMOTE_URL=https://nim.example.com/ui/overview/upstreams/?window=-7d \
//     node test/browser.mjs                      # verify a DEPLOYED instance, no local server
//
// Screenshots land in test/out/ (gitignored): one dark, one light.
import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, 'out');
mkdirSync(outDir, { recursive: true });

const CHROME = process.env.CHROME ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
// REMOTE_URL verifies what is actually deployed on a NIM host: no local
// server, real TLS, real auth. Credentials go in as a request header because
// headless Chrome has no interactive Basic-auth prompt.
const REMOTE_URL = process.env.REMOTE_URL ?? '';
const REMOTE_USER = process.env.REMOTE_USER ?? 'admin';
const PORT = Number(process.env.PORT ?? 8899);
// A fixed port makes two concurrent runs collide on the same browser profile
// (the second attaches to the first's tab and evaluates against the wrong page).
const DEBUG_PORT = Number(process.env.DEBUG_PORT ?? 0) || 9300 + Math.floor(Math.random() * 600);
const PROFILE = `/tmp/nim-status-chrome-${DEBUG_PORT}`;
const PAGE = process.env.PAGE_PATH ?? '/standalone.html?window=-7d';

const failures = [];
const check = (name, ok, detail = '') => {
  console.log(`${ok ? '  ok  ' : '  FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  if (!ok) failures.push(`${name}${detail ? `: ${detail}` : ''}`);
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readPasswordFile() {
  try {
    return readFileSync(
      process.env.NIM_PW_FILE ?? join(homedir(), '.config/nimctl/admin.pw'),
      'utf8',
    ).trim();
  } catch {
    return '';
  }
}


function startServer() {
  const child = spawn(process.execPath, [join(here, 'serve.mjs')], {
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => process.stdout.write(`[serve] ${chunk}`));
  child.stderr.on('data', (chunk) => process.stderr.write(`[serve] ${chunk}`));
  return child;
}

function startChrome() {
  const child = spawn(
    CHROME,
    [
      '--headless=new',
      `--remote-debugging-port=${DEBUG_PORT}`,
      `--user-data-dir=${PROFILE}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--hide-scrollbars',
      ...(REMOTE_URL ? ['--ignore-certificate-errors'] : []),
      `--window-size=1440,1200`,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'ignore'] },
  );
  return child;
}

async function wsUrl() {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const list = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`).then((r) => r.json());
      const page = list.find((t) => t.type === 'page');
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch {
      /* chrome still starting */
    }
    await sleep(250);
  }
  throw new Error('Chrome DevTools endpoint never came up');
}

async function connect(url) {
  const socket = new WebSocket(url);
  const pending = new Map();
  let nextId = 1;
  const events = [];

  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });

  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    } else if (message.method) {
      events.push(message);
    }
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });

  return { send, events, close: () => socket.close() };
}

async function evaluate(cdp, expression) {
  const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (exceptionDetails) {
    // exceptionDetails.text is only "Uncaught"; the useful part is the
    // description of the thrown value.
    const detail =
      exceptionDetails.exception?.description ??
      exceptionDetails.exception?.value ??
      exceptionDetails.text;
    throw new Error(`evaluation failed: ${detail}`);
  }
  return result.value;
}


// Exercises the state filter the way a user would: click a legend chip, check the
// table shrinks and the URL becomes shareable, then click "show all".
const EXERCISE_FILTER = `(() => {
  const rows = () => document.querySelectorAll('tbody tr').length;
  const buttons = () => [...document.querySelectorAll('.legend button.chip')];
  const find = (label) => buttons().find((b) => b.textContent.trim().toLowerCase().startsWith(label));
  const before = rows();
  const nonUp = [...document.querySelectorAll('tbody tr')].filter((tr) => !tr.classList.contains('state-up')).length;
  const up = find('up');
  if (!up) return JSON.stringify({ skipped: 'no state chips on the page' });
  up.click();
  const afterUp = rows();
  const urlAfterUp = location.search;
  const offAfterUp = document.querySelectorAll('.legend button.chip[aria-pressed="false"]').length;
  const clear = buttons().find((b) => b.textContent.trim().toLowerCase() === 'show all');
  clear?.click();
  // Now isolate a state that may have no peers at all (down in a healthy lab):
  // the page must explain the filter, not look broken.
  const down = find('down');
  down?.click();
  const downRows = rows();
  const downEmpty = document.querySelector('.empty')?.textContent ?? '';
  buttons().find((b) => b.textContent.trim().toLowerCase() === 'show all')?.click();
  return JSON.stringify({
    before, afterUp, nonUp, urlAfterUp, offAfterUp,
    hadShowAll: Boolean(clear),
    afterClear: rows(),
    urlAfterClear: location.search,
    downRows, downEmpty,
  });
})()`;

const READ_PROBE = `(() => {
  const q = (s) => [...document.querySelectorAll(s)];
  const rect = (el) => el.getBoundingClientRect();
  const color = (s) => {
    const el = q(s)[0];
    return el ? getComputedStyle(el).color : null;
  };
  const errorEl = document.getElementById('error');
  const wide = [...document.querySelectorAll('section, table, td, th, h2, .chip')]
    .filter((el) => {
      const r = rect(el);
      return r.width > 0 && (r.right > window.innerWidth + 1 || r.left < -1);
    })
    .map((el) => el.tagName + '.' + el.className);
  return JSON.stringify({
    status: document.getElementById('status')?.textContent ?? '(no #status -- page did not load)',
    errorVisible: errorEl ? !errorEl.hidden : null,
    title: document.title,
    errorText: errorEl ? errorEl.textContent : '',
    sections: q('section.instance').length,
    tables: q('table').length,
    rows: q('tbody tr').length,
    chips: q('.chip').length,
    summaryTiles: q('.stat').length,
    upColor: color('.chip.state-up'),
    downColor: color('.chip.state-down'),
    staleChips: q('.chip.state-stale').length,
    overflowX: document.documentElement.scrollWidth - window.innerWidth,
    overflowing: wide.slice(0, 5),
    firstHeader: q('section.instance h2')[0]?.textContent ?? null,
    firstCaption: q('table caption')[0]?.textContent ?? null,
    legendButtons: q('.legend button.chip').length,
    pressedButtons: q('.legend button.chip[aria-pressed="true"]').length,
    offButtons: q('.legend button.chip[aria-pressed="false"]').length,
    emptyText: q('.empty')[0]?.textContent ?? '',
    // Layout facts that a text-only test cannot see: rows collapsed to nothing,
    // or a table sliding under its section header.
    minRowHeight: Math.min(...q('tbody tr').map((tr) => Math.round(rect(tr).height)), 999),
    minChipHeight: Math.min(...q('.chip').map((el) => Math.round(rect(el).height)), 999),
    overlaps: q('section.instance').reduce((total, section) => {
      const kids = [...section.children].map(rect);
      let n = 0;
      for (let i = 1; i < kids.length; i += 1) {
        if (kids[i - 1].bottom - kids[i].top > 1) n += 1;
      }
      return total + n;
    }, 0),
  });
})()`;

async function waitForData(cdp, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const probe = JSON.parse(await evaluate(cdp, READ_PROBE));
    const settled =
      !/loading|starting|did not load/.test(probe.status) || probe.errorVisible === true;
    const painted = probe.sections > 0 || probe.errorVisible || probe.emptyText.length > 0;
    if (settled && painted) return probe;
    await sleep(300);
  }
  throw new Error('page never left the loading state');
}

const server = REMOTE_URL ? null : startServer();
const chrome = startChrome();
let cdp;
try {
  cdp = await connect(await wsUrl());
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');

  if (REMOTE_URL) {
    const password = process.env.REMOTE_PASSWORD || readPasswordFile();
    const headers = password
      ? { Authorization: `Basic ${Buffer.from(`${REMOTE_USER}:${password}`).toString('base64')}` }
      : {};
    await cdp.send('Network.enable');
    // Only the origin gets the credential; a wildcard would leak it to any
    // third-party request the page might make.
    await cdp.send('Network.setExtraHTTPHeaders', { headers });
    console.log(`remote: ${REMOTE_URL} (auth ${password ? 'basic' : 'none'})`);
  }
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 1200,
    deviceScaleFactor: 1,
    mobile: false,
  });

  for (const scheme of ['dark', 'light']) {
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: scheme }],
    });
    await cdp.send('Page.navigate', {
      url: REMOTE_URL || `http://127.0.0.1:${PORT}${PAGE}`,
    });
    await sleep(500);

    const probe = await waitForData(cdp);
    const expectError = process.env.EXPECT_ERROR === '1';
    console.log(`\n${scheme} · ${probe.status}`);
    check(
      'summary tiles rendered',
      probe.summaryTiles > 0 || probe.sections === 0,
      `${probe.summaryTiles} tiles`,
    );
    check(
      expectError ? 'error banner shown (expected)' : 'no error banner',
      probe.errorVisible === expectError,
      probe.errorText || 'hidden',
    );
    check(
      'data rendered or an explicit empty state',
      probe.sections > 0 || probe.emptyText.length > 0,
      probe.sections > 0
        ? `${probe.sections} sections, ${probe.tables} tables, ${probe.rows} rows`
        : probe.emptyText.slice(0, 90),
    );
    check('state chips use distinct colours', probe.upColor !== probe.downColor, `${probe.upColor} vs ${probe.downColor}`);
    check('no horizontal overflow', probe.overflowX <= 0, `overflowX=${probe.overflowX}`);
    check('nothing escapes the viewport', probe.overflowing.length === 0, probe.overflowing.join(', '));
    check('table rows keep their height', probe.minRowHeight >= 18, `min row ${probe.minRowHeight}px`);
    check('chips keep their height', probe.minChipHeight >= 14, `min chip ${probe.minChipHeight}px`);
    check('no overlapping blocks', probe.overlaps === 0, `${probe.overlaps} overlaps`);

    if (scheme === 'dark') {
      const filter = JSON.parse(await evaluate(cdp, EXERCISE_FILTER));
      if (filter.skipped) {
        check('state filter present', false, filter.skipped);
      } else {
        check('legend is a state filter', probe.legendButtons >= 7, `${probe.legendButtons} chips`);
        check('all states selected by default', probe.offButtons === 0, `${probe.offButtons} off`);
        check('filter shows "show all" once narrowed', filter.hadShowAll, filter.urlAfterUp);
        check('clicking a state narrows the table',
          filter.nonUp > 0 ? filter.afterUp < filter.before : filter.afterUp === filter.before,
          `${filter.before} -> ${filter.afterUp} rows (${filter.nonUp} non-up)`);
        check('first click isolates that state', /[?&]states=up(&|$)/.test(filter.urlAfterUp), filter.urlAfterUp);
        check('filtered view is shareable via ?states=', filter.urlAfterUp.includes('states='), filter.urlAfterUp);
        check('"show all" restores every row', filter.afterClear === filter.before,
          `${filter.afterUp} -> ${filter.afterClear}`);
        check('clear removes ?states=', !filter.urlAfterClear.includes('states='), filter.urlAfterClear);
        check('chips reflect selection in aria-pressed', filter.offAfterUp > 0, `${filter.offAfterUp} off`);
        check(
          'an empty filter result explains itself',
          filter.downRows > 0 || /No peers match/i.test(filter.downEmpty),
          `${filter.downRows} rows, "${filter.downEmpty.slice(0, 70)}"`,
        );
      }
    }

    const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    const file = join(outDir, `upstreams-${REMOTE_URL ? 'remote-' : ''}${scheme}.png`);
    writeFileSync(file, Buffer.from(shot.data, 'base64'));
    console.log(`  screenshot -> ${file}  (${probe.firstHeader ?? 'no instances'} / ${probe.firstCaption ?? 'no upstream'})`);

    // Console errors and failed requests are what a unit test can never see.
    // A 401/403 on the API is the scenario under test when EXPECT_ERROR=1;
    // the browser logs those as network errors and that is not a page bug.
    const bad = cdp.events.filter((event) => {
      if (event.method === 'Runtime.exceptionThrown') return true;
      if (event.method !== 'Log.entryAdded' || event.params.entry.level !== 'error') return false;
      const text = event.params.entry.text ?? '';
      return !(expectError && /40[13]/.test(text));
    });
    check('no console errors or exceptions', bad.length === 0, bad.map((e) => JSON.stringify(e.params).slice(0, 160)).join(' | '));
    cdp.events.length = 0;
  }
} catch (error) {
  console.error(`\nFAIL: ${error.message}`);
  failures.push(error.message);
} finally {
  cdp?.close();
  chrome.kill();
  server?.kill();
  try {
    rmSync(PROFILE, { recursive: true, force: true });
  } catch {
    /* profile may still be locked; harmless */
  }
}

console.log(`\n${failures.length === 0 ? 'PASS' : `FAIL (${failures.length})`}`);
for (const failure of failures) console.log(` - ${failure}`);
process.exit(failures.length === 0 ? 0 : 1);
