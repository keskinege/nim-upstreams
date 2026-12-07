#!/usr/bin/env node
// Verifies the NIM-shell framing: index.html must show NIM's own chrome and pin
// the app panel exactly onto NIM's content rectangle, and must yield the content
// area back when the rail navigates away from the dashboard.
//
//   node test/shell.mjs
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';

const URL_ = process.env.SHELL_URL;
if (!URL_) {
  console.error('set SHELL_URL to the deployed page, e.g. SHELL_URL=https://nim.example.com/ui/overview/upstreams/?window=-15m');
  process.exit(2);
}
const NIM_HOME = '/ui/overview/dashboard';
const pw = readFileSync(process.env.NIM_PW_FILE ?? `${homedir()}/.config/nimctl/admin.pw`, 'utf8').trim();
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ['--headless=new', '--remote-debugging-port=9571', '--user-data-dir=/tmp/nim-shell-test',
   '--no-first-run', '--ignore-certificate-errors', '--disable-gpu', '--window-size=1500,1000', 'about:blank'],
  { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const failures = [];
const check = (name, ok, detail = '') => {
  console.log(`${ok ? '  ok  ' : '  FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  if (!ok) failures.push(name);
};

let ws;
for (let i = 0; i < 80 && !ws; i += 1) {
  try {
    const list = await fetch('http://127.0.0.1:9571/json/list').then((r) => r.json());
    ws = list.find((t) => t.type === 'page')?.webSocketDebuggerUrl;
  } catch { /* starting */ }
  await sleep(250);
}
const socket = new WebSocket(ws);
await new Promise((r) => socket.addEventListener('open', r, { once: true }));
let id = 1;
const pending = new Map();
socket.addEventListener('message', (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); }
});
const send = (method, params = {}) => new Promise((resolve) => {
  const i = id++;
  pending.set(i, resolve);
  socket.send(JSON.stringify({ id: i, method, params }));
});
const evaluate = async (expr) =>
  (await send('Runtime.evaluate', { returnByValue: true, awaitPromise: true, expression: expr })).result?.value;

await send('Page.enable');
await send('Runtime.enable');
await send('Network.enable');
await send('Network.setExtraHTTPHeaders', {
  headers: { Authorization: `Basic ${Buffer.from(`admin:${pw}`).toString('base64')}` },
});

const probe = `(() => {
  const slot = document.getElementById('slot');
  const nim = document.getElementById('nim');
  const app = document.getElementById('app');
  let path = null, rail = null, topbar = null, inner = null;
  try { path = nim.contentWindow.location.pathname; } catch {}
  try {
    const d = nim.contentDocument;
    const all = [...d.querySelectorAll('body *')];
    const rl = all.find((el) => {
      const r = el.getBoundingClientRect();
      return r.x <= 2 && r.width >= 150 && r.width <= 420 && r.height > 200 &&
        r.height > d.documentElement.clientHeight * 0.6;
    });
    if (rl) rail = Math.round(rl.getBoundingClientRect().width);
    const tb = all.find((el) => {
      const r = el.getBoundingClientRect();
      return r.y <= 2 && r.height >= 40 && r.height <= 100 &&
        r.width > d.documentElement.clientWidth * 0.5;
    });
    if (tb) topbar = Math.round(tb.getBoundingClientRect().height);
  } catch {}
  try {
    inner = {
      embedded: app.contentDocument.body.classList.contains('embedded'),
      sidebarVisible: !!app.contentDocument.querySelector('.sidebar') &&
        app.contentDocument.querySelector('.sidebar').getBoundingClientRect().width > 0,
      rows: app.contentDocument.querySelectorAll('tbody tr').length,
    };
  } catch {}
  const r = slot.getBoundingClientRect();
  return JSON.stringify({
    visible: !slot.hidden, x: Math.round(r.x), y: Math.round(r.y),
    w: Math.round(r.width), h: Math.round(r.height), path, rail, topbar, inner,
  });
})()`;

const addressBar = `location.pathname + location.search`;

console.log(`shell: ${URL_}`);
await send('Page.navigate', { url: URL_ });
await sleep(9000);

const home = JSON.parse(await evaluate(probe));
check('panel visible on the dashboard route', home.visible, `path=${home.path}`);
check('NIM rail measured', typeof home.rail === 'number', `${home.rail}px`);
check('panel starts at the rail edge', home.x === home.rail, `x=${home.x} rail=${home.rail}`);
check('panel starts below the top bar', home.y === home.topbar, `y=${home.y} topbar=${home.topbar}`);
check('panel fills the content area', home.w > 0 && home.h > 0, `${home.w}x${home.h}`);
check('app is framed without its own chrome', home.inner?.embedded === true && home.inner?.sidebarVisible === false);
check('app rendered data', (home.inner?.rows ?? 0) > 0, `${home.inner?.rows} rows`);

// The rail gains an "Upstreams" entry, styled by cloning a real one.
const menu = JSON.parse(await evaluate(`(() => {
  const d = document.getElementById('nim').contentDocument;
  const el = d.querySelector('a[data-upstreams-nav]');
  if (!el) return JSON.stringify({ present: false });
  const r = el.getBoundingClientRect();
  const dash = [...d.querySelectorAll('a')].find((a) => (a.textContent || '').trim() === 'Dashboard');
  const svg = el.querySelector('svg');
  const sr = svg ? svg.getBoundingClientRect() : null;
  return JSON.stringify({
    present: true, text: el.textContent.trim(), href: el.getAttribute('href'),
    hasIcon: !!svg && !!sr && sr.width > 0,
    iconW: sr ? Math.round(sr.width) : 0, iconH: sr ? Math.round(sr.height) : 0,
    w: Math.round(r.width), h: Math.round(r.height),
    sameStyleAsDashboard: dash ? getComputedStyle(el).fontSize === getComputedStyle(dash).fontSize : null,
  });
})()`));
check('rail gains an Upstreams entry', menu.present === true && menu.text === 'Upstreams', JSON.stringify(menu));
check('entry links to our route', menu.href === '/ui/overview/upstreams/', menu.href);
check('entry carries an icon', menu.hasIcon === true, `icon ${menu.iconW}x${menu.iconH}`);
check('entry inherits the rail typography', menu.sameStyleAsDashboard === true && menu.h > 10, `${menu.w}x${menu.h}`);

// The invariant that makes the shell make sense: the panel is visible exactly
// when the address bar is our route. Everything below navigates like a user and
// re-checks it, rather than hard-coding history depth.
async function invariant(label) {
  const state = JSON.parse(await evaluate(probe));
  const bar = await evaluate(addressBar);
  const ours = bar.startsWith('/ui/overview/upstreams');
  check(`panel matches URL after ${label}`, state.visible === ours, `bar=${bar} visible=${state.visible}`);
  return { state, bar, ours };
}

await evaluate(`window.__shellMarker = 'alive'`);

// 1. Rail -> Instances: NIM page, address bar follows.
await evaluate(`(() => {
  const d = document.getElementById('nim').contentDocument;
  [...d.querySelectorAll('a')].find((el) => (el.textContent || '').trim() === 'Instances'
    && el.getBoundingClientRect().width > 0)?.click();
})()`);
await sleep(5000);
const onInstances = await invariant('clicking Instances');
check('address bar follows the rail', onInstances.bar === '/ui/manage/instances', onInstances.bar);

// 2. Our entry -> back to upstreams, without reloading the shell.
await evaluate(`(() => {
  const d = document.getElementById('nim').contentDocument;
  d.querySelector('a[data-upstreams-nav]')?.click();
})()`);
await sleep(4000);
const onOurs = await invariant('clicking Upstreams');
check('clicking Upstreams is an in-app transition', (await evaluate('window.__shellMarker')) === 'alive');
check('clicking Upstreams restores our URL', onOurs.ours === true, onOurs.bar);

// 3. Dashboard means the dashboard.
await evaluate(`(() => {
  const d = document.getElementById('nim').contentDocument;
  [...d.querySelectorAll('a')].find((el) => (el.textContent || '').trim() === 'Dashboard'
    && el.getBoundingClientRect().width > 0)?.click();
})()`);
await sleep(5000);
const onDash = await invariant('clicking Dashboard');
check('Dashboard shows the dashboard', onDash.bar.startsWith('/ui/overview/dashboard'), onDash.bar);

// 4. Back returns somewhere valid, panel and URL still agreeing.
await evaluate('history.back()');
await sleep(6000);
await invariant('going back');

// 5. A direct visit to our URL is the only thing that means "upstreams".
await send('Page.navigate', { url: URL_ });
await sleep(9000);
const revisit = JSON.parse(await evaluate(probe));
check('our URL shows the panel', revisit.visible === true && revisit.x === revisit.rail, `x=${revisit.x}`);

chrome.kill();
console.log(`\n${failures.length === 0 ? 'PASS' : `FAIL (${failures.length})`}`);
process.exit(failures.length === 0 ? 0 : 1);
