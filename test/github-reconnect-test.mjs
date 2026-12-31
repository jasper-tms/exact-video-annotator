// The box offering to reconnect GitHub when private plugins cannot load.
// GitHub's sign-in page and plugins.examine.video are stand-ins, so nothing
// here contacts either.
//
//  1. An expired connection: the box (not Settings) opens; cancelling the popup
//     keeps it; connecting closes it and loads the plugin.
//  2. A connection never made is worded differently, and "Not now" and Escape
//     close the box.
//  3. A live connection, or no private plugins, shows no box.
//
// Run:  node test/github-reconnect-test.mjs

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const { chromium } = await import(
  '/Users/jasper/repos/jasper-tms/exact-video-engine.js/node_modules/playwright/index.mjs');

const repositoryRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const port = 8883;
const server = spawn('python3', ['-m', 'http.server', String(port), '--bind', '127.0.0.1'],
  { cwd: repositoryRoot, stdio: 'ignore' });
await new Promise((resolve) => setTimeout(resolve, 800));

const failures = [];
function check(condition, description) {
  if (condition) console.log(`  ok: ${description}`);
  else { console.error(`FAIL: ${description}`); failures.push(description); }
}

const pluginId = 'test.private-plugin';
const pluginUrl = 'https://plugins.examine.video/gh/1/someone/plugins/private-plugin/';
const sessionToken = (secondsFromNow) => {
  const payload = { inst: [1], exp: Math.floor(Date.now() / 1000) + secondsFromNow };
  return `${Buffer.from(JSON.stringify(payload)).toString('base64url')}.signature`;
};
const EXPIRED = sessionToken(-60);
const LIVE = sessionToken(3600);

const browser = await chromium.launch();
const pageErrors = [];

/** Open the app with this stored session token and installed plugins list. */
async function openApp({ token, plugins = [pluginUrl] }) {
  const context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
  await context.addInitScript(({ token, plugins, port }) => {
    if (location.port !== String(port)) return;
    localStorage.setItem('exact-video-annotator.installedPlugins', JSON.stringify(plugins));
    if (token) localStorage.setItem('videoExaminer.githubSessionToken', token);
  }, { token, plugins, port });
  // Stays on "GitHub" until the test follows its link, as a person would.
  await context.route('https://github.com/**', (route) => {
    const state = new URL(route.request().url()).searchParams.get('state');
    route.fulfill({ contentType: 'text/html',
      body: `<a href="https://plugins.examine.video/oauth/callback?state=${state}">Authorize</a>` });
  });
  await context.route('https://plugins.examine.video/**', (route) => {
    const url = new URL(route.request().url());
    const headers = { 'Access-Control-Allow-Origin': '*' };
    if (url.pathname === '/oauth/callback') {
      const { origin, nonce } = JSON.parse(Buffer.from(url.searchParams.get('state'), 'base64url'));
      const message = { type: 'video-examiner-github', ok: true, nonce, sessionToken: LIVE, installations: [] };
      return route.fulfill({ contentType: 'text/html',
        body: `<script>opener.postMessage(${JSON.stringify(message)}, ${JSON.stringify(origin)})</script>` });
    }
    if (url.pathname.endsWith('/plugin.json')) {
      return route.fulfill({ headers, json: { manifestVersion: 1, id: pluginId, name: 'Private plugin',
        version: '0.0.0', entry: './index.js', hostApiVersion: 1 } });
    }
    if (url.pathname.endsWith('/index.js')) {
      return route.fulfill({ headers, contentType: 'text/javascript',
        body: `export default (host) => ({ id: '${pluginId}', name: 'Private plugin', layerType: 'coordinates',
          createViewLayer: (documentLayer, app) => new host.layers.CoordinatesLayer(documentLayer, app),
          buildSettings: () => document.createElement('div') });` });
    }
    return route.fulfill({ headers, json: { installations: [] } });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  await page.goto(`http://127.0.0.1:${port}/index.html`);
  await page.waitForFunction(() => window.exactVideoAnnotator?.annotationLayers);
  return { context, page, box: page.locator('.github-reconnect-dialog') };
}
const isPluginLoaded = (page) => page.evaluate(async (id) =>
  Boolean((await import('/js/plugins/registry.js')).findPlugin(id)), pluginId);

try {
  /* ================= 1. An expired connection ================= */

  let { context, page, box } = await openApp({ token: EXPIRED });
  await box.waitFor();
  const text = await box.innerText();
  check(text.includes('Your GitHub connection expired')
    && text.includes('Click to restore access to your private plugins')
    && text.includes('Reconnect GitHub'), 'an expired connection is explained in its own box');
  check(await page.locator('dialog[open]').count() === 1, 'and Settings does not open');
  if (process.argv[2]) await page.screenshot({ path: process.argv[2] });

  const connect = box.locator('.github-reconnect-button');
  let [popup] = await Promise.all([page.waitForEvent('popup'), connect.click()]);
  check(await connect.isDisabled(), 'the button waits while GitHub is open');
  await popup.close();
  await page.waitForFunction(() => !document.querySelector('.github-reconnect-button').disabled);
  check(await box.isVisible() && await connect.innerText() === 'Reconnect GitHub',
    'cancelling at GitHub keeps the box for another try');

  [popup] = await Promise.all([page.waitForEvent('popup'), connect.click()]);
  await popup.getByText('Authorize').click();
  await box.waitFor({ state: 'detached' });
  check(await page.locator('dialog[open]').count() === 0, 'connecting closes the box by itself');
  await page.waitForTimeout(500);
  check(await isPluginLoaded(page), 'and loads the private plugin');
  await context.close();

  /* ================= 2. A connection never made ================= */

  ({ context, page, box } = await openApp({ token: null }));
  await box.waitFor();
  check((await box.innerText()).includes('GitHub is not connected'), 'a connection never made is not called expired');
  await box.getByText('Not now').click();
  await box.waitFor({ state: 'detached' });
  check(true, '"Not now" closes the box');
  await context.close();

  ({ context, page, box } = await openApp({ token: EXPIRED }));
  await box.waitFor();
  await page.keyboard.press('Escape');
  await box.waitFor({ state: 'detached' });
  check(true, 'Escape closes the box');
  await context.close();

  /* ================= 3. Nothing to ask ================= */

  for (const [options, description] of [
    [{ token: LIVE }, 'a live connection'], [{ token: EXPIRED, plugins: [] }, 'no private plugins']]) {
    ({ context, page, box } = await openApp(options));
    await page.waitForTimeout(1000);
    check(await box.count() === 0, `there is no box with ${description}`);
    await context.close();
  }

  check(pageErrors.length === 0, `no page errors${pageErrors.length ? `: ${pageErrors.join(' | ')}` : ''}`);
} finally {
  await browser.close();
  server.kill();
}

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed.`);
  process.exit(1);
}
console.log('\nAll GitHub reconnection checks passed.');
