// When a video fails during playback, the app reloads it and says what really
// happened: "fallback player" only when it is switching to that player.
//
// Run:  node test/playback-failure-message-test.mjs

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const { chromium } = await import(
  '/Users/jasper/repos/jasper-tms/exact-video-engine.js/node_modules/playwright/index.mjs');

const repositoryRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const port = 8882;
const server = spawn('python3', ['-m', 'http.server', String(port), '--bind', '127.0.0.1'],
  { cwd: repositoryRoot, stdio: 'ignore' });
await new Promise((resolve) => setTimeout(resolve, 800));

const failures = [];
function check(condition, description) {
  if (condition) console.log(`  ok: ${description}`);
  else { console.error(`FAIL: ${description}`); failures.push(description); }
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  await page.goto(`http://127.0.0.1:${port}/index.html`);
  await page.waitForFunction(() => window.exactVideoAnnotator !== undefined);
  await page.evaluate(() => {
    window.messages = [];
    const app = window.exactVideoAnnotator;
    const showToast = app.showToast;
    app.showToast = (message, options) => {
      window.messages.push(message);
      return showToast(message, options);
    };
  });
  await page.setInputFiles('#media-file-input', path.join(repositoryRoot, 'test', 'shifting_texture.mp4'));
  await page.waitForFunction(() => window.exactVideoAnnotator.engine?.numFrames === 5);

  /** Fail the current engine the way the real one does, wait for its
      replacement, and return the messages shown meanwhile. */
  const failPlayback = (fields) => page.evaluate(async (failureFields) => {
    const app = window.exactVideoAnnotator;
    const failedEngine = app.engine;
    window.messages.length = 0;
    failedEngine.dispatchEvent(new CustomEvent('errormessage', {
      detail: { message: 'simulated failure', fatal: true, ...failureFields },
    }));
    const deadline = performance.now() + 10000;
    while (app.engine === failedEngine && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return { messages: [...window.messages], replaced: app.engine !== failedEngine, tier: app.engine.tier };
  }, fields);

  check(await page.evaluate(() => window.exactVideoAnnotator.engine.tier) === 'webcodecs',
    'the video starts on the main player');
  const first = await failPlayback({});
  check(first.messages.length === 1 && first.messages[0].includes('switching to the fallback player'),
    `a failed main player announces the switch (${first.messages})`);
  check(first.replaced && first.tier.startsWith('native'), 'and the video moves to the fallback player');

  const second = await failPlayback({ nativeErrorCode: 3 });
  check(second.messages.length === 1 && second.messages[0].includes('this browser failed to play the video'),
    `a failed fallback player blames the browser (${second.messages})`);
  check(!second.messages.join().includes('fallback'), 'and does not announce a switch');
  check(second.replaced, 'and the video is reloaded');

  const repeated = await failPlayback({ nativeErrorCode: 3 });
  check(repeated.messages.length === 0 && repeated.replaced,
    'failing again at once reloads without repeating the message');

  const inexact = await failPlayback({ inexact: true });
  check(inexact.messages.length === 1 && inexact.messages[0].includes('frame numbers stopped matching'),
    `mismatched frame numbers get their own message (${inexact.messages})`);

  // The display keeps up with the reloaded video: the readout follows a seek.
  await page.evaluate(() => window.exactVideoAnnotator.seekToFrame(3));
  await page.waitForTimeout(500);
  const readout = await page.evaluate(() => document.querySelector('.transport-frame-input').value);
  check(readout === '3', `after the reloads, the frame readout follows a seek (${readout})`);
  check(pageErrors.length === 0, `no page errors (${pageErrors.join(' | ')})`);

  await page.evaluate(() => {
    window.createBestEngine = async () => { throw new Error('simulated load failure'); };
    window.messages.length = 0;
    window.exactVideoAnnotator.engine.dispatchEvent(new CustomEvent('errormessage', {
      detail: { message: 'simulated failure', fatal: true, inexact: true },
    }));
  });
  await page.waitForFunction(() => window.messages.some((text) => text.includes('simulated load failure')));
  const unloadable = await page.evaluate(() => window.messages.join());
  check(unloadable.includes('could not be reloaded') && !unloadable.includes('fallback'),
    `a reload that fails says so (${unloadable})`);
} catch (error) {
  console.error(error);
  failures.push(`threw: ${error.message}`);
} finally {
  await browser.close();
  server.kill();
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed.`);
  process.exit(1);
}
console.log('\nAll playback failure message checks passed.');
