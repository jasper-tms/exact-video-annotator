// Pasting a file copied to the system clipboard:
//
//  1. A real image on the clipboard, pasted with the keyboard onto a blank page
//     (Command+V on a Mac, where Control+V pastes nothing).
//  2. Video and annotation files (as synthetic paste events, because a page
//     cannot put those on the clipboard), and pastes that must be ignored.
//  3. Whichever of a file and an annotation was copied last is pasted.
//  4. Web addresses, from a server that streams, one that does not, and
//     addresses that cannot be opened.
//
// Run:  node test/paste-file-test.mjs

import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const { chromium } = await import(
  '/Users/jasper/repos/jasper-tms/exact-video-engine.js/node_modules/playwright/index.mjs');

const repositoryRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const port = 8879;

const server = spawn('python3', ['-m', 'http.server', String(port), '--bind', '127.0.0.1'],
  { cwd: repositoryRoot, stdio: 'ignore' });
await new Promise((resolve) => setTimeout(resolve, 800));

// Another website: /streams/ answers range requests, /whole/ ignores them, and
// /private/ does not allow other sites' pages to read it.
const videoBytes = await readFile(path.join(repositoryRoot, 'test', 'shifting_texture.mp4'));
const pictureBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const otherWebsite = createServer((request, response) => {
  const { pathname } = new URL(request.url, 'http://localhost');
  if (!pathname.startsWith('/private/')) {
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Access-Control-Allow-Headers', 'Range');
    response.setHeader('Access-Control-Expose-Headers', 'Content-Range');
  }
  if (request.method === 'OPTIONS') { response.end(); return; }
  if (pathname === '/page') { response.setHeader('Content-Type', 'text/html'); response.end('<p>Page'); return; }
  if (pathname === '/missing.mp4') { response.statusCode = 404; response.end(); return; }
  const isPicture = pathname.endsWith('/picture');
  const bytes = isPicture ? pictureBytes : videoBytes;
  response.setHeader('Content-Type', isPicture ? 'image/png' : 'video/mp4');
  const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '');
  if (!range || !pathname.startsWith('/streams/')) { response.end(bytes); return; }
  const start = Number(range[1]);
  const end = Math.min(range[2] ? Number(range[2]) : Infinity, bytes.length - 1);
  response.statusCode = 206;
  response.setHeader('Content-Range', `bytes ${start}-${end}/${bytes.length}`);
  response.end(bytes.subarray(start, end + 1));
});
await new Promise((resolve) => otherWebsite.listen(0, '127.0.0.1', resolve));
const fileServer = `http://127.0.0.1:${otherWebsite.address().port}`;

const failures = [];
function check(condition, description) {
  if (condition) console.log(`  ok: ${description}`);
  else { console.error(`FAIL: ${description}`); failures.push(description); }
}

const browser = await chromium.launch();
const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
const page = await context.newPage();
page.setDefaultTimeout(10000);
const pageErrors = [];
page.on('pageerror', (error) => pageErrors.push(String(error)));

try {
  const openBlankPage = async () => {
    await page.goto(`http://127.0.0.1:${port}/index.html`);
    await page.waitForFunction(() => window.exactVideoAnnotator?.annotationLayers);
  };
  const mediaTypes = () => page.evaluate(() =>
    window.exactVideoAnnotator.mediaLayers.map((layer) => layer.type).join());
  const waitForMedia = (count) => page.waitForFunction((expected) =>
    window.exactVideoAnnotator.mediaLayers.length === expected, count, { timeout: 20000 });
  const itemCount = () => page.evaluate(() =>
    window.exactVideoAnnotator.annotationLayers.reduce((total, layer) => total + layer.items.length, 0));
  const copyImage = () => page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 40;
    canvas.height = 30;
    canvas.getContext('2d').fillRect(0, 0, 40, 30);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
  });
  const pasteFile = (name, type, bytes, targetSelector = 'body') => page.evaluate((file) => {
    const clipboardData = new DataTransfer();
    const contents = Uint8Array.from(atob(file.base64), (character) => character.charCodeAt(0));
    clipboardData.items.add(new File([contents], file.name, { type: file.type }));
    document.querySelector(file.targetSelector).dispatchEvent(
      new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  }, { name, type, base64: Buffer.from(bytes).toString('base64'), targetSelector });
  const addAndCopyPoint = async () => {
    await page.evaluate(() => {
      const app = window.exactVideoAnnotator;
      const layer = app.targetLayerForType('coordinates');
      layer.items.push({ id: 'point', frame: null, kind: 'point', vertices: [[10, 10]],
        classId: null, name: '', metadata: {} });
      app.setSelection({ layerId: layer.id, itemId: 'point', vertexIndex: null });
    });
    await page.keyboard.press('ControlOrMeta+c');
  };

  const copyText = (text) => page.evaluate((value) => navigator.clipboard.writeText(value), text);

  /* ================= 1. An image on the real clipboard ================= */

  await openBlankPage();
  await copyImage();
  await page.keyboard.press('ControlOrMeta+v');
  await waitForMedia(1);
  check(await mediaTypes() === 'image', 'the paste shortcut on a blank page opens a copied image');

  /* ================= 2. Other files ================= */

  await openBlankPage();
  await page.evaluate(() => {
    const input = document.createElement('input');
    input.id = 'typing-target';
    document.body.append(input);
  });
  await pasteFile('clip.mp4', 'video/mp4', videoBytes, '#typing-target');
  await page.waitForTimeout(500);
  check(await mediaTypes() === '', 'a paste into a text box opens nothing');
  await pasteFile('clip.mp4', 'video/mp4', videoBytes);
  await page.waitForFunction(() => window.exactVideoAnnotator.engine?.numFrames === 5);
  check(await page.evaluate(() => window.exactVideoAnnotator.mediaInformation.name) === 'clip.mp4',
    'pasting a video file opens it under its own name');
  await pasteFile('clip.mp4', 'video/mp4', videoBytes);
  await page.waitForSelector('dialog[open]');
  await pasteFile('clip.mp4', 'video/mp4', videoBytes);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
  check(await mediaTypes() === 'video', 'a second paste asks what to do, and canceling opens nothing');
  await pasteFile('broken.json', 'application/json', Buffer.from('not json'));
  await page.getByText('Could not import broken.json').waitFor();
  check(true, 'a pasted .json file is imported as annotations');

  /* ================= 3. A file or an annotation ================= */

  await openBlankPage();
  await copyImage();
  await page.keyboard.press('ControlOrMeta+v');
  await waitForMedia(1);
  await addAndCopyPoint();
  await page.waitForTimeout(300);
  await page.keyboard.press('ControlOrMeta+v');
  await page.waitForTimeout(500);
  check(await itemCount() === 2 && await page.locator('dialog[open]').count() === 0,
    'an annotation copied after an image is what gets pasted');
  await copyImage();
  await page.keyboard.press('ControlOrMeta+v');
  await page.waitForSelector('dialog[open]');
  check(await itemCount() === 2, 'an image copied after an annotation is what gets pasted');
  await page.keyboard.press('Escape');
  await copyText('some text');
  await page.keyboard.press('ControlOrMeta+v');
  await page.waitForTimeout(300);
  check(await itemCount() === 3, 'other text on the clipboard does not stop an annotation from being pasted');

  await page.evaluate(() => { navigator.clipboard.writeText = () => Promise.reject(new Error('refused')); });
  await copyImage();
  await page.keyboard.press('ControlOrMeta+c');
  await page.waitForTimeout(300);
  await page.keyboard.press('ControlOrMeta+v');
  await page.waitForTimeout(500);
  check(await itemCount() === 4 && await page.locator('dialog[open]').count() === 0,
    'an annotation is still pasted if the browser refuses to put it on the clipboard');

  /* ================= 4. Web addresses ================= */

  const pasteAddress = async (address) => {
    await openBlankPage();
    await copyText(address);
    await page.keyboard.press('ControlOrMeta+v');
  };
  for (const folder of ['streams', 'whole']) {
    await pasteAddress(`${fileServer}/${folder}/a%20clip.mp4?token=1`);
    await page.waitForFunction(() => window.exactVideoAnnotator.engine?.numFrames === 5);
    const opened = await page.evaluate(() => {
      const [layer] = window.exactVideoAnnotator.mediaLayers;
      return `${layer.mediaInformation.name} ${typeof layer.mediaSource}`;
    });
    check(opened === `a clip.mp4 ${folder === 'streams' ? 'string' : 'object'}`,
      `a video address opens, from a server that ${folder === 'streams' ? 'streams' : 'only sends whole files'}`);
    await pasteAddress(`${fileServer}/${folder}/picture`);
    await waitForMedia(1);
    check(await mediaTypes() === 'image', 'and an image address, known by its type');
  }
  for (const [address, message] of [
    [`${fileServer}/page`, 'That address is a web page'],
    [`${fileServer}/missing.mp4`, 'answered with error 404'],
    [`${fileServer}/private/clip.mp4`, 'does not let other pages read its files'],
    ['blob:https://example.com/1234', 'only works inside the page'],
  ]) {
    await pasteAddress(address);
    await page.getByText(message).waitFor();
    check(await mediaTypes() === '', `an address that cannot be opened says so: "${message}"`);
  }

  check(pageErrors.length === 0, `no page errors${pageErrors.length ? `: ${pageErrors.join(' | ')}` : ''}`);
} finally {
  await browser.close();
  server.kill();
  otherWebsite.close();
  otherWebsite.closeAllConnections();
}

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed.`);
  process.exit(1);
}
console.log('\nAll checks passed.');
