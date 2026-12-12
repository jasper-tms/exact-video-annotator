// The message about media that could not be opened goes away by itself, with the
// same fade as its close button, once any media does load — and only that
// message: one about something else stays until the user closes it.
//
// Run:  node test/load-failure-message-test.mjs

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const playwrightPath =
  '/Users/jasper/repos/jasper-tms/exact-video-engine.js/node_modules/playwright/index.mjs';
const { chromium } = await import(playwrightPath);

const repositoryRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const port = 8876;
const server = spawn('python3', ['-m', 'http.server', String(port), '--bind', '127.0.0.1'],
  { cwd: repositoryRoot, stdio: 'ignore' });
await new Promise((resolve) => setTimeout(resolve, 800));

const failures = [];
function check(condition, description) {
  if (condition) console.log(`  ok: ${description}`);
  else { console.error(`FAIL: ${description}`); failures.push(description); }
}

const browser = await chromium.launch();
const page = await browser.newPage();
const pageErrors = [];
page.on('pageerror', (error) => pageErrors.push(String(error)));

const unplayableVideo = { name: 'broken.mov', mimeType: 'video/quicktime', buffer: Buffer.from('not a video') };
const undecodableImage = { name: 'broken.png', mimeType: 'image/png', buffer: Buffer.from('not an image') };
const goodVideo = path.join(repositoryRoot, 'test', 'frame_numbered_vfr.mp4');
const goodImage = {
  name: 'good.png',
  mimeType: 'image/png',
  buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'),
};

const openFile = (file) => page.setInputFiles('#media-file-input', file);
const waitForMediaCount = (count) => page.waitForFunction(
  (expected) => window.exactVideoAnnotator.mediaLayers.length === expected, count, { timeout: 20000 });

/** Wait for an error message on screen, and report whether it is sticky. */
async function waitForErrorMessage() {
  const message = page.locator('.toast-error.toast-visible');
  await message.waitFor({ timeout: 20000 });
  return message.evaluate((element) => element.classList.contains('toast-sticky'));
}

/** Whether the error message fades out (rather than vanishing at once) and
    leaves the page, well before an ordinary error's eight-second timer. */
async function errorMessageFadesOut() {
  return page.waitForFunction(() => window.sawErrorMessageFading
    && document.querySelector('.toast-error') === null, undefined, { timeout: 3000 })
    .then(() => true, () => false);
}

try {
  await page.goto(`http://127.0.0.1:${port}/index.html`);
  await page.waitForFunction(() => window.exactVideoAnnotator !== undefined);
  await page.evaluate(async () => {
    // Every file opens as another layer, without asking.
    (await import('/js/second-media-preference.js')).setSecondMediaBehavior('new-layer');
    new MutationObserver(() => {
      if (document.querySelector('.toast-error.toast-leaving')) window.sawErrorMessageFading = true;
    }).observe(document.getElementById('toast-container'),
      { subtree: true, attributes: true, attributeFilter: ['class'] });
    window.exactVideoAnnotator.showToast('An unrelated message', { kind: 'warning', sticky: true });
  });

  let mediaCount = 0;
  for (const [failing, failingDescription, loading, loadingDescription] of [
    [unplayableVideo, 'an unplayable video', goodVideo, 'a video'],
    [unplayableVideo, 'an unplayable video', goodImage, 'an image'],
    [undecodableImage, 'an undecodable image', goodVideo, 'a video'],
  ]) {
    await page.evaluate(() => { window.sawErrorMessageFading = false; });
    await openFile(failing);
    const sticky = await waitForErrorMessage();
    if (failing === unplayableVideo) check(sticky, `the message about ${failingDescription} is sticky`);
    await openFile(loading);
    await waitForMediaCount(++mediaCount);
    check(await errorMessageFadesOut(),
      `the message about ${failingDescription} fades out once ${loadingDescription} loads`);
  }

  // A file the browser is blocked from reading, as a link to another file is.
  await page.evaluate(() => {
    window.sawErrorMessageFading = false;
    window.originalArrayBuffer = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = () => Promise.reject(new DOMException('blocked', 'NotReadableError'));
  });
  await openFile(goodImage);
  check(await waitForErrorMessage(), 'the message about an unreadable image is sticky');
  await page.evaluate(() => { Blob.prototype.arrayBuffer = window.originalArrayBuffer; });

  // Another failure is not a load, so the first message stays beside it.
  await openFile(unplayableVideo);
  await page.waitForFunction(() => document.querySelectorAll('.toast-error.toast-visible').length === 2);
  check(true, 'a second failure leaves the first message up');

  await openFile(goodImage);
  await waitForMediaCount(++mediaCount);
  check(await errorMessageFadesOut(), 'both messages fade out once an image loads');

  check(await page.locator('.toast-visible', { hasText: 'An unrelated message' }).count() === 1,
    'an unrelated sticky message is still up after every load');
  check(pageErrors.length === 0, `there are no page errors (${pageErrors.join('; ')})`);
} finally {
  await browser.close();
  server.kill();
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed.`);
  process.exit(1);
}
console.log('\nAll load failure message checks passed.');
