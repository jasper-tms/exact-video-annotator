// Tracking mode, on the video align-test.mjs uses, whose frames are one texture
// shifted by known amounts (SHIFTS below) with a plain right part:
//
//  1. Starting and stopping it, and what can't be tracked.
//  2. Copies follow the image, one undo step each, and frames that have the
//     annotation are left alone.
//  3. Undoing a copy, deleting one, and correcting one.
//  4. Losing track: pausing, accepting and correcting.
//  5. Quick and held arrow keys, scrubbing and playing.
//
// Run:  node test/track-test.mjs

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';

const { chromium } = await import(
  '/Users/jasper/repos/jasper-tms/exact-video-engine.js/node_modules/playwright/index.mjs');

const repositoryRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const port = 8875;
const SHIFTS = [[0, 0], [1.4, -0.7], [-2.3, 0.6], [3, 2], [1.4, -0.7]];
const LINE = [[120, 120], [330, 210]];

const server = spawn('python3', ['-m', 'http.server', String(port), '--bind', '127.0.0.1'],
  { cwd: repositoryRoot, stdio: 'ignore' });
await new Promise((resolve) => setTimeout(resolve, 800));

const failures = [];
function check(condition, description) {
  if (condition) console.log(`  ok: ${description}`);
  else { console.error(`FAIL: ${description}`); failures.push(description); }
}

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
page.setDefaultTimeout(10000);
const pageErrors = [];
page.on('pageerror', (error) => pageErrors.push(String(error)));
page.on('console', (message) => { if (message.type() === 'error') pageErrors.push(message.text()); });

try {
  await page.goto(`http://127.0.0.1:${port}/index.html`);
  await page.setInputFiles('#media-file-input', path.join(repositoryRoot, 'test', 'shifting_texture.mp4'));
  await page.waitForFunction(() => window.exactVideoAnnotator.engine?.numFrames === 5, undefined, { timeout: 20000 });
  await page.evaluate(() => {
    const app = window.exactVideoAnnotator;
    window.messages = [];
    const showToast = app.showToast;
    app.showToast = (message, options) => { window.messages.push(message); return showToast(message, options); };
    app.setActiveLayer(app.targetLayerForType('coordinates').id);
  });

  const settle = async (frame) => {
    await page.waitForFunction((target) => {
      const app = window.exactVideoAnnotator;
      return app.currentFrame === target && !app.isSeekPending;
    }, frame);
    // Longer than tracking takes to deal with a frame here.
    await page.waitForTimeout(250);
  };
  const goTo = async (frame) => {
    await page.evaluate((target) => window.exactVideoAnnotator.seekToFrame(target), frame);
    await settle(frame);
  };
  const step = async (key, frame) => { await page.keyboard.press(key); await settle(frame); };
  const bar = () => page.locator('.tracking-bar-message').textContent();
  const isTracking = async () => await page.locator('.tracking-bar').count() === 1;
  const lastMessage = () => page.evaluate(() => window.messages.at(-1) ?? '');
  const itemsOn = (frame) => page.evaluate((target) => structuredClone(
    window.exactVideoAnnotator.activeLayer.items.filter((item) => item.frame === target)), frame);
  /** Start over with one annotation on frame 0, tracked unless told not to. */
  const startOver = async ({ kind = 'line', vertices = LINE, fractional = true, frame = 0, track = true } = {}) => {
    if (await isTracking()) await page.keyboard.press('Escape');
    await goTo(0);
    await page.evaluate((options) => {
      const app = window.exactVideoAnnotator;
      const layer = app.activeLayer;
      layer.setAllowFractionalCoordinates(options.fractional);
      layer.items.length = 0;
      layer.items.push({ id: 'original', frame: options.frame, kind: options.kind, vertices: options.vertices,
        classId: null, name: 'net', metadata: { note: 'kept' } });
      app.undoHistory.clear();
      app.setSelection({ layerId: layer.id, itemId: 'original', vertexIndex: null });
    }, { kind, vertices, fractional, frame });
    if (track) { await page.keyboard.press('t'); await page.waitForTimeout(200); }
  };
  // How far the frame's copy is from where the texture took the original,
  // moved by `offset` on top.
  const errorOn = async (frame, { original = LINE, offset = [0, 0] } = {}) => {
    const items = await itemsOn(frame);
    if (items.length !== 1) return Infinity;
    return Math.max(...items[0].vertices.map(([x, y], index) => Math.hypot(
      x - original[index][0] - SHIFTS[frame][0] - offset[0], y - original[index][1] - SHIFTS[frame][1] - offset[1])));
  };

  /* ================= 1. Starting and stopping ================= */

  const button = page.locator('#tracking-toggle');
  const hasClass = (name) => button.evaluate((element, className) => element.classList.contains(className), name);
  check(await hasClass('rail-button-unavailable'), 'the button is dimmed with nothing selected');
  await page.keyboard.press('t');
  check(!await isTracking() && (await lastMessage()).startsWith('Select an annotation'), 'and T asks for a selection');
  await startOver({ track: false });
  check(!await hasClass('rail-button-unavailable'), 'selecting a line makes it available');
  await button.click();
  check(await isTracking() && await hasClass('mode-active') && await bar() === 'Tracking line “net” · 0 frames added',
    `the button starts tracking: "${await bar()}"`);
  check((await page.locator('.tracking-bar .pill-slider-option').allTextContents()).join('|') === 'Whole shape|Each point',
    'the bar offers both ways to align a line');
  await page.keyboard.press('t');
  check(!await isTracking() && !await hasClass('mode-active'), 'T stops it');
  await page.keyboard.press('t');
  await page.keyboard.press('Escape');
  check(!await isTracking() && await page.evaluate(() => window.exactVideoAnnotator.selection !== null),
    'Escape stops it, leaving the selection');
  await startOver({ frame: null });
  check(!await isTracking() && (await lastMessage()).includes('on every frame'), 'an every-frame annotation is refused');
  await startOver({ frame: 3 });
  check(!await isTracking() && (await lastMessage()).includes('own frame (3)'), 'and one whose frame is not on screen');

  /* ================= 2. Following the image ================= */

  await startOver();
  for (const frame of [1, 2, 3, 4]) {
    await step('ArrowRight', frame);
    const error = await errorOn(frame);
    check(error < 0.1, `frame ${frame} gets the line, moved with the image (${error.toFixed(3)} pixels off)`);
  }
  check((await bar()).endsWith('4 frames added'), 'the bar counts them');
  const [copy] = await itemsOn(4);
  const [original] = await itemsOn(0);
  check(copy.name === 'net' && copy.metadata.note === 'kept' && copy.trackId && copy.trackId === original.trackId
    && !('trackId' in copy.metadata), 'copies keep the name and metadata, and share a track identifier');
  check(await page.evaluate((id) => window.exactVideoAnnotator.selection?.itemId === id, copy.id), 'the copy is selected');
  await page.locator('#stage-container').screenshot({ path: path.join(os.tmpdir(), 'tracking-bar.png') });
  await step('ArrowLeft', 3);
  await goTo(0);
  check((await Promise.all([0, 1, 2, 3, 4].map(itemsOn))).every((items) => items.length === 1),
    'frames that have it already get no second one');
  check(await page.evaluate(async () => {
    const { documentFromJson, documentToJson } = await import('./js/document.js');
    const app = window.exactVideoAnnotator;
    const parsed = documentFromJson(JSON.parse(JSON.stringify(documentToJson(app.annotationDocument, app.mediaInformation))));
    const annotationDocument = parsed.annotationDocument ?? parsed;
    const items = annotationDocument.layers.find((layer) => layer.id === app.activeLayer.id).items;
    return items.length === 5 && new Set(items.map((item) => item.trackId)).size === 1 && Boolean(items[0].trackId);
  }), 'the track identifier survives saving and opening');
  await page.keyboard.press('t');
  for (let count = 0; count < 4; count++) await page.keyboard.press('Control+z');
  check((await itemsOn(0)).length === 1 && !('trackId' in (await itemsOn(0))[0])
    && (await page.evaluate(() => window.exactVideoAnnotator.activeLayer.items.length)) === 1,
  'one undo per frame takes everything back');

  await startOver({ track: false });
  await page.keyboard.press('t');
  await page.evaluate(() => window.exactVideoAnnotator.seekToFrame(3));
  await settle(3);
  check(await errorOn(3) < 0.1, 'jumping to another frame right after starting works too');

  const polyline = [[100, 100], [300, 120], [250, 280], [100, 100]];
  await startOver({ kind: 'polyline', vertices: polyline });
  await page.locator('.tracking-bar .pill-slider-option').nth(1).click();
  await step('ArrowRight', 1);
  await step('ArrowRight', 2);
  check(await errorOn(2, { original: polyline }) < 0.15, 'each point of a polyline can follow the image by itself');
  const [closed] = await itemsOn(2);
  check(closed.vertices[0].join() === closed.vertices[3].join(), 'and a closed one stays closed');

  // Rounded from frame 0 every time: -2.3 becomes -2. Going from frame 1's
  // rounded position instead would add up to -3.
  await startOver({ kind: 'point', vertices: [[200, 150]], fractional: false });
  check(await page.locator('.tracking-bar .pill-slider').count() === 0, 'a point has only one way to align, so no switch');
  await step('ArrowRight', 1);
  await step('ArrowRight', 2);
  check((await itemsOn(2))[0]?.vertices[0].join() === '198,151', 'errors do not add up from frame to frame');

  /* ================= 3. Undoing, deleting, correcting ================= */

  await startOver();
  await step('ArrowRight', 1);
  await step('ArrowRight', 2);
  const selectedFrame = () => page.evaluate(() => {
    const app = window.exactVideoAnnotator;
    return app.activeLayer.getItem(app.selection?.itemId)?.frame;
  });
  await step('Control+z', 1);
  check((await itemsOn(2)).length === 0 && (await bar()).endsWith('1 frame added') && await selectedFrame() === 1,
    'undo takes the copy back, and returns to the frame before with its annotation selected');
  await step('Control+Shift+z', 2);
  check(await errorOn(2) < 0.1 && await selectedFrame() === 2, 'redo goes forward to the copy again');
  await page.keyboard.press('Control+z');
  await step('Control+z', 0);
  check((await itemsOn(1)).length === 0 && await selectedFrame() === 0, 'undoing twice quickly goes back two frames');
  await step('ArrowRight', 1);
  await step('ArrowRight', 2);
  check(await errorOn(1) < 0.1 && await errorOn(2) < 0.1, 'and frames visited again get their copies again');
  for (let count = 0; count < 3; count++) await page.keyboard.press('Shift+ArrowRight');
  await step('Control+z', 2);
  check((await itemsOn(2)).length === 1, 'undoing a correction stays on its frame');

  await startOver();
  await step('ArrowRight', 1);
  for (let count = 0; count < 3; count++) await page.keyboard.press('Shift+ArrowRight');
  await step('ArrowRight', 2);
  check(await errorOn(2, { offset: [3, 0] }) < 0.1, 'a correction carries over to the next frame');
  for (let count = 0; count < 5; count++) await page.keyboard.press('Shift+ArrowDown');
  await page.keyboard.press('Delete');
  check((await itemsOn(2)).length === 0 && await isTracking(), 'deleting a copy leaves tracking on');
  await step('ArrowRight', 3);
  check(await errorOn(3, { offset: [3, 0] }) < 0.1, 'and the next frame starts from the one before the deleted copy');
  await step('ArrowLeft', 2);
  check((await itemsOn(2)).length === 0 && (await bar()).includes('as you deleted it'),
    `a frame it was deleted from does not get it again: "${await bar()}"`);
  await step('ArrowRight', 3);
  await step('ArrowRight', 4);
  check(await errorOn(4, { offset: [3, 0] }) < 0.1, 'and tracking goes on past it');
  await page.keyboard.press('Control+z');   // frame 4's copy
  await page.keyboard.press('Control+z');   // frame 3's copy
  await page.keyboard.press('Control+z');   // the deletion
  check((await itemsOn(2)).length === 1, 'undoing the deletion brings the copy back');

  /* ================= 4. Losing track ================= */

  const plain = { kind: 'point', vertices: [[580, 200]] };
  await startOver(plain);
  await step('ArrowRight', 1);
  check((await itemsOn(1))[0]?.vertices[0].join() === '580,200' && (await bar()).startsWith('No clear match on frame 1')
    && await hasClass('mode-paused'), `without a match the copy stays put and tracking pauses: "${await bar()}"`);
  await page.locator('#stage-container').screenshot({ path: path.join(os.tmpdir(), 'tracking-bar-paused.png') });
  await step('ArrowRight', 2);
  check((await itemsOn(2)).length === 0, 'while paused, other frames get nothing');
  await step('ArrowLeft', 1);
  await step('Control+z', 0);
  check((await itemsOn(1)).length === 0 && await isTracking() && !await hasClass('mode-paused'),
    'undoing the copy it paused on goes back too, and ends the pause');
  await step('ArrowRight', 1);
  await step('ArrowRight', 2);
  await page.keyboard.press('t');
  await settle(2);
  check((await itemsOn(2)).length === 1 && (await bar()).startsWith('No clear match on frame 2'),
    'T accepts it and goes on with the frame on screen');
  await page.keyboard.press('Shift+ArrowRight');
  check(await isTracking() && !await hasClass('mode-paused'), 'correcting the copy goes on too');
  await step('ArrowRight', 3);
  check((await itemsOn(3))[0]?.vertices[0].join() === '581,200', 'from where it was corrected to');
  await page.click('.tracking-bar-accept');
  check(await isTracking() && !await hasClass('mode-paused'), 'and so does the Accept button');
  await page.click('.tracking-bar-stop');
  check(!await isTracking(), 'the cross stops tracking');

  /* ================= 5. Quick keys, scrubbing, playing ================= */

  const everyFrameHasIt = async () => (await Promise.all([1, 2, 3, 4].map((frame) => errorOn(frame))))
    .every((error) => error < 0.1);
  await startOver();
  for (let count = 0; count < 6; count++) await page.keyboard.press('ArrowRight');
  await page.waitForFunction(() => window.exactVideoAnnotator.currentFrame === 4);
  await settle(4);
  check(await everyFrameHasIt(), 'pressing the arrow key quickly skips no frame');
  await step('ArrowLeft', 3);
  check(true, 'and presses past the last frame are forgotten');

  const hold = (milliseconds) => page.evaluate(async (duration) => {
    const press = (repeat) => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', repeat, bubbles: true }));
    press(false);
    const end = performance.now() + duration;
    while (performance.now() < end) {
      await new Promise((resolve) => { setTimeout(resolve, 8); });
      press(true);
    }
  }, milliseconds);
  await startOver();
  await hold(1500);
  await settle(4);
  check(await everyFrameHasIt(), 'holding it skips none either');
  await startOver(plain);
  await hold(800);
  await settle(1);
  check((await bar()).startsWith('No clear match on frame 1'), 'holding it stops where tracking pauses');

  await startOver();
  await page.evaluate(() => {
    window.exactVideoAnnotator.setScrubDragActive(true);
    window.exactVideoAnnotator.seekToFrame(2);
  });
  await settle(2);
  check((await itemsOn(2)).length === 0, 'nothing is added while the scrubber is held');
  await page.evaluate(() => window.exactVideoAnnotator.setScrubDragActive(false));
  await settle(2);
  check(await errorOn(2) < 0.1, 'but on the frame where it is let go');

  await startOver();
  await page.keyboard.press('Space');
  await page.waitForTimeout(700);
  const whilePlaying = await page.evaluate(() => window.exactVideoAnnotator.activeLayer.items.length);
  await page.keyboard.press('Space');
  await page.waitForTimeout(400);
  const stoppedAt = await page.evaluate(() => window.exactVideoAnnotator.currentFrame);
  check(whilePlaying === 1 && (await itemsOn(stoppedAt)).length === 1, `playing adds nothing until it stops (on frame ${stoppedAt})`);

  check(pageErrors.length === 0, `no page errors${pageErrors.length ? `: ${pageErrors.join(' | ')}` : ''}`);
} finally {
  await browser.close();
  server.kill();
}
console.log(failures.length ? `\n${failures.length} check(s) failed.` : '\nAll tracking checks passed.');
process.exit(failures.length ? 1 : 0);
