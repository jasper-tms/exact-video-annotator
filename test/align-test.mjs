// Copying, pasting and aligning annotations:
//
//  1. Copy and paste of a point, a line and a closed polyline: the class, name
//     and metadata come along, and undo takes the paste back.
//  2. The align box: one per paste, with the layer's buttons; its timer, which
//     stops and turns into a cross under the pointer; and what makes it leave.
//  3. Aligning, against a video whose frames are one texture shifted by known
//     amounts (SHIFTS below), with a plain right part that can't be aligned
//     to, and on the last frame something in front of the texture.
//
// Run:  node test/align-test.mjs

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';

const { chromium } = await import(
  '/Users/jasper/repos/jasper-tms/exact-video-engine.js/node_modules/playwright/index.mjs');

const repositoryRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const port = 8874;
// How far each frame of shifting_texture.mp4 is shifted, in pixels.
const SHIFTS = [[0, 0], [1.4, -0.7], [-2.3, 0.6], [3, 2], [1.4, -0.7]];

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
    const layer = app.targetLayerForType('coordinates');
    app.setActiveLayer(layer.id);
    layer.setAllowFractionalCoordinates(true);
    layer.classes.push({ id: 'test-class', name: 'corner', color: '#ff0000' });
    const add = (id, kind, vertices) => layer.items.push(
      { id, frame: 0, kind, vertices, classId: 'test-class', name: `${id} name`, metadata: { note: id } });
    add('point', 'point', [[200, 150]]);
    add('line', 'line', [[120, 120], [330, 210]]);
    add('polyline', 'polyline', [[100, 100], [300, 120], [250, 280], [100, 100]]);
    add('plain', 'point', [[580, 200]]);
    app.markDocumentChanged();
  });

  const goTo = async (frame) => {
    await page.evaluate((target) => window.exactVideoAnnotator.seekToFrame(target), frame);
    await page.waitForFunction((target) => {
      const app = window.exactVideoAnnotator;
      return app.currentFrame === target && !app.isSeekPending;
    }, frame);
  };
  const copy = async (itemId) => {
    await goTo(0);
    await page.evaluate((id) => {
      const app = window.exactVideoAnnotator;
      app.setSelection({ layerId: app.activeLayer.id, itemId: id, vertexIndex: null });
    }, itemId);
    await page.keyboard.press('Control+c');
  };
  const itemsOn = (frame) => page.evaluate((target) => structuredClone(
    window.exactVideoAnnotator.activeLayer.items.filter((item) => item.frame === target)), frame);
  const lastMessage = () => page.evaluate(() => window.messages.at(-1) ?? '');
  const boxButtons = () => page.locator('.align-box-buttons button').allTextContents();
  const boxGone = () => page.waitForSelector('.align-box', { state: 'detached', timeout: 10000 });
  // The largest distance of the vertices from where the texture took them.
  const largestError = (vertices, original, [shiftX, shiftY]) => Math.max(...vertices.map(([x, y], index) =>
    Math.hypot(x - original[index][0] - shiftX, y - original[index][1] - shiftY)));
  const clear = (frame) => page.evaluate((target) => {
    const app = window.exactVideoAnnotator;
    for (let index = app.activeLayer.items.length - 1; index >= 0; index--) {
      if (app.activeLayer.items[index].frame === target) app.activeLayer.items.splice(index, 1);
    }
    app.markDocumentChanged();
  }, frame);

  /* ================= 1. Copy and paste ================= */

  await page.keyboard.press('Control+v');
  check((await itemsOn(0)).length === 4, 'pasting with nothing copied does nothing');
  await copy('point');
  check((await lastMessage()) === 'Copied the point from frame 0.', 'Control+C copies the selected point and says so');
  await page.keyboard.press('Control+v');
  check((await itemsOn(0)).length === 5 && await page.locator('.align-box').count() === 0,
    'pasting onto the same frame adds a copy, with nothing to align');
  await page.keyboard.press('Control+z');
  await goTo(1);
  await page.keyboard.press('Control+v');
  let [pasted] = await itemsOn(1);
  check(pasted?.kind === 'point' && pasted.vertices[0].join() === '200,150' && pasted.classId === 'test-class'
    && pasted.name === 'point name' && pasted.metadata.note === 'point' && pasted.id !== 'point',
  'Control+V pastes it at the same place, with its class, name and metadata');
  check(await page.evaluate((id) => window.exactVideoAnnotator.selection?.itemId === id, pasted.id),
    'the pasted annotation is selected');

  /* ================= 2. The box ================= */

  check((await boxButtons()).join('|') === 'AlignCtrl+A', 'a pasted point offers one way to align');
  const geometry = await page.evaluate(() => {
    const app = window.exactVideoAnnotator;
    const box = document.querySelector('.align-box').getBoundingClientRect();
    const canvas = app.viewer.stageCanvas.getBoundingClientRect();
    const point = app.viewer.stageFromWorldPoint({ x: 200, y: 150 });
    return { middle: box.left + box.width / 2 - canvas.left, bottom: box.bottom - canvas.top, point };
  });
  check(Math.abs(geometry.middle - geometry.point.x) < 2 && geometry.bottom < geometry.point.y
    && geometry.bottom > geometry.point.y - 40, 'the box floats just above the point');
  await page.keyboard.press('Control+z');
  check(await page.locator('.align-box').count() === 0 && (await itemsOn(1)).length === 0,
    'undoing the paste removes the annotation and the box');
  await page.keyboard.press('Control+v');
  await goTo(2);
  check(await page.locator('.align-box').count() === 0, 'changing frame closes the box');
  await page.keyboard.press('Control+v');
  await page.keyboard.press('Control+v');
  check(await page.locator('.align-box').count() === 1, 'a second paste replaces the box');

  await page.hover('.align-box');
  check(await page.locator('.align-box-cross').isVisible() && !await page.locator('.align-box-timer').isVisible(),
    'under the pointer the timer turns into a cross');
  await page.waitForTimeout(5600);
  check(await page.locator('.align-box').count() === 1, 'and the box stays past its time');
  await page.mouse.move(5, 5);
  check(await page.locator('.align-box-timer').isVisible(), 'the timer comes back when the pointer leaves');
  await page.waitForTimeout(4000);
  check(await page.locator('.align-box').count() === 1, 'with its full time again');
  await boxGone();
  check(true, 'and then the box closes by itself');
  await page.keyboard.press('Control+v');
  await page.hover('.align-box');
  await page.click('.align-box-close');
  check(await page.locator('.align-box').count() === 0, 'the cross closes the box');
  await page.mouse.move(5, 5);
  await clear(1);
  await clear(2);

  /* ================= 3. Aligning ================= */

  for (const frame of [1, 2, 3, 4]) {
    await copy('point');
    await goTo(frame);
    await page.keyboard.press('Control+v');
    await page.keyboard.press('Control+a');
    await boxGone();
    [pasted] = await itemsOn(frame);
    const error = largestError(pasted.vertices, [[200, 150]], SHIFTS[frame]);
    check(error < 0.1, `Control+A moves a point with the image on frame ${frame}`
      + `${frame === 4 ? ', with something in front of part of it' : ''} (${error.toFixed(3)} pixels off)`);
  }
  check(/^Aligned: moved 1\.[56]\d pixels\.$/.test(await lastMessage()), `and says how far: "${await lastMessage()}"`);
  await page.keyboard.press('Control+z');
  [pasted] = await itemsOn(4);
  check(pasted?.vertices[0].join() === '200,150', 'undo takes back the alignment but not the paste');
  for (const frame of [1, 2, 3, 4]) await clear(frame);

  const lineVertices = [[120, 120], [330, 210]];
  await copy('line');
  await goTo(2);
  await page.keyboard.press('Control+v');
  check((await boxButtons()).join('|') === 'Align whole shapeCtrl+A|Align each point',
    'a line offers to align whole or point by point');
  await page.locator('#stage-container').screenshot({ path: path.join(os.tmpdir(), 'align-box.png') });
  await page.hover('.align-box-close');
  await page.locator('.align-box').screenshot({ path: path.join(os.tmpdir(), 'align-box-held.png') });
  await page.click('.align-box-buttons button:nth-child(1)');
  await boxGone();
  [pasted] = await itemsOn(2);
  check(largestError(pasted.vertices, lineVertices, SHIFTS[2]) < 0.1
    && Math.abs(pasted.vertices[1][0] - pasted.vertices[0][0] - 210) < 1e-9, 'the whole line moves with the image');
  await page.mouse.move(5, 5);
  await clear(2);

  const polylineVertices = [[100, 100], [300, 120], [250, 280], [100, 100]];
  await copy('polyline');
  await goTo(3);
  await page.keyboard.press('Control+v');
  await page.click('.align-box-buttons button:nth-child(2)');
  await boxGone();
  [pasted] = await itemsOn(3);
  check(largestError(pasted.vertices, polylineVertices, SHIFTS[3]) < 0.15, 'each point of a polyline moves with the image');
  check(pasted.vertices[0].join() === pasted.vertices[3].join(), 'and a closed polyline stays closed');
  check((await lastMessage()).startsWith('Aligned all 3 points: moved up to 3.6'), `"${await lastMessage()}"`);
  await page.mouse.move(5, 5);
  await clear(3);

  // A shape the user moved before pressing the button: aligning starts from there.
  await copy('line');
  await goTo(1);
  await page.keyboard.press('Control+v');
  await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.press('Control+a');
  await boxGone();
  [pasted] = await itemsOn(1);
  check(largestError(pasted.vertices, lineVertices, SHIFTS[1]) < 0.1, 'a line nudged before aligning ends up in the same place');
  await clear(1);

  await copy('plain');
  await goTo(1);
  await page.keyboard.press('Control+v');
  await page.keyboard.press('Control+a');
  await boxGone();
  [pasted] = await itemsOn(1);
  check(pasted.vertices[0].join() === '580,200' && (await lastMessage()).startsWith('Not aligned, because'),
    `a plain part of the image is refused: "${await lastMessage()}"`);
  await clear(1);

  // On the whole-pixel grid: (1.4, -0.7) becomes (1, -1), not (1, -0.7) or (1, 0).
  await page.evaluate(() => window.exactVideoAnnotator.activeLayer.setAllowFractionalCoordinates(false));
  await copy('point');
  await goTo(1);
  await page.keyboard.press('Control+v');
  await page.keyboard.press('Control+a');
  await boxGone();
  [pasted] = await itemsOn(1);
  check(pasted.vertices[0].join() === '201,149', 'without fractional coordinates it moves by the nearest whole pixels');
  await page.evaluate(() => window.exactVideoAnnotator.activeLayer.setAllowFractionalCoordinates(true));
  await clear(1);

  // Pressing the keys without waiting for the frames to be on screen.
  await copy('point');
  await page.evaluate(() => window.exactVideoAnnotator.seekToFrame(3));
  await page.keyboard.press('Control+v');
  await page.keyboard.press('Control+a');
  await boxGone();
  [pasted] = await itemsOn(3);
  check(largestError(pasted.vertices, [[200, 150]], SHIFTS[3]) < 0.1, 'aligning waits for the frame to be on screen');
  await clear(3);

  await goTo(1);
  await page.evaluate(() => {
    const app = window.exactVideoAnnotator;
    app.setSelection({ layerId: app.activeLayer.id, itemId: 'point', vertexIndex: null });
  });
  await page.keyboard.press('Control+c');
  check((await lastMessage()).includes("because frame 0 wasn't on screen"),
    "copying another frame's annotation says it can't be aligned");
  await goTo(2);
  await page.keyboard.press('Control+v');
  check((await itemsOn(2)).length === 1 && await page.locator('.align-box').count() === 0,
    'and pastes it without a box');

  check(pageErrors.length === 0, `no page errors${pageErrors.length ? `: ${pageErrors.join(' | ')}` : ''}`);
} finally {
  await browser.close();
  server.kill();
}
console.log(failures.length ? `\n${failures.length} check(s) failed.` : '\nAll alignment checks passed.');
process.exit(failures.length ? 1 : 0);
