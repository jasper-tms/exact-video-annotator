// Undo and redo going to the frame of the annotation they affected and
// selecting it, and the menu that right-clicking another frame's annotation
// opens, on the 5-frame video align-test.mjs uses:
//
//  1. Undoing and redoing a nudge, a delete, and a change to an every-frame
//     annotation; making a change does not move the timeline.
//  2. Several annotations at once, frame events, and undoing while playing.
//  3. The right-click menu: "Go to frame" and "Delete", and when it opens.
//
// Run:  node test/undo-navigation-test.mjs

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const { chromium } = await import(
  '/Users/jasper/repos/jasper-tms/exact-video-engine.js/node_modules/playwright/index.mjs');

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
    app.setActiveLayer(app.targetLayerForType('coordinates').id);
  });

  const settle = async (frame) => {
    await page.waitForFunction((target) => {
      const app = window.exactVideoAnnotator;
      return app.currentFrame === target && !app.isSeekPending;
    }, frame);
    await page.waitForTimeout(100);
  };
  const goTo = async (frame) => {
    await page.evaluate((target) => window.exactVideoAnnotator.seekToFrame(target), frame);
    await settle(frame);
  };
  const frame = () => page.evaluate(() => window.exactVideoAnnotator.currentFrame);
  const selectedId = () => page.evaluate(() => window.exactVideoAnnotator.selection?.itemId ?? null);
  const select = (itemId) => page.evaluate((id) => {
    const app = window.exactVideoAnnotator;
    app.setSelection(id === null ? null : { layerId: app.activeLayer.id, itemId: id, vertexIndex: null });
  }, itemId);
  const item = (itemId) => page.evaluate((id) =>
    structuredClone(window.exactVideoAnnotator.activeLayer.getItem(id)), itemId);
  const undo = () => page.keyboard.press('Control+z');
  const redo = () => page.keyboard.press('Control+Shift+z');
  /** Start over with a point on frame 3, one on frame 1, and one on every frame. */
  const startOver = async () => {
    await goTo(0);
    await page.evaluate(() => {
      const app = window.exactVideoAnnotator;
      const layer = app.activeLayer;
      layer.items.length = 0;
      const point = (id, frame, x, y) => ({ id, frame, kind: 'point', vertices: [[x, y]],
        classId: null, name: id, metadata: {} });
      layer.items.push(point('on3', 3, 100, 100), point('on1', 1, 200, 200), point('every', null, 300, 120));
      app.undoHistory.clear();
      app.setSelection(null);
      app.markDocumentChanged();
    });
  };

  /* ================= 1. One annotation ================= */

  await startOver();
  await goTo(3);
  await select('on3');
  await page.evaluate(() => window.exactVideoAnnotator.nudgeSelection(5, 0));
  await goTo(0);
  await select(null);
  await undo();
  await settle(3);
  check(await selectedId() === 'on3' && (await item('on3')).vertices[0][0] === 100,
    'undoing a nudge goes to its frame and selects the point');
  await goTo(0);
  await select('on1');
  await redo();
  await settle(3);
  check(await selectedId() === 'on3' && (await item('on3')).vertices[0][0] === 105,
    'redoing it does too, replacing the selection');

  await goTo(1);
  await select('on1');
  await page.keyboard.press('Delete');
  check(await item('on1') === null, 'Delete deletes the selected point');
  await goTo(4);
  await undo();
  await settle(1);
  check(await selectedId() === 'on1', 'undoing a delete goes to its frame and selects the point again');
  await goTo(4);
  await redo();
  await settle(1);
  check(await item('on1') === null && await selectedId() === null,
    'redoing the delete goes there too, and leaves nothing selected');

  await goTo(2);
  await select('every');
  await page.evaluate(() => window.exactVideoAnnotator.nudgeSelection(0, 5));
  await goTo(4);
  await select(null);
  await undo();
  await page.waitForTimeout(200);
  check(await frame() === 4 && await selectedId() === 'every',
    'undoing a change to an every-frame point stays on the frame and selects it');

  await goTo(0);
  await page.evaluate(() => {
    const app = window.exactVideoAnnotator;
    const layer = app.activeLayer;
    const added = { id: 'added', frame: 2, kind: 'point', vertices: [[50, 50]], classId: null, name: null, metadata: {} };
    app.undoHistory.execute({
      label: 'Add point',
      apply: () => layer.items.push(added),
      revert: () => layer.items.splice(layer.items.indexOf(added), 1),
    });
  });
  await page.waitForTimeout(200);
  check(await frame() === 0, 'making a change does not move the timeline');
  await select('added');
  await undo();
  await settle(2);
  check(await selectedId() === null, 'undoing an add goes to its frame and clears the selection of what is gone');

  /* ================= 2. Several at once, events, playing ================= */

  await startOver();
  await goTo(2);
  await page.evaluate(() => window.exactVideoAnnotator.clearAnnotations());
  await select(null);
  await undo();
  await settle(1);
  check(await selectedId() === null,
    'undoing a change to several goes to the nearest of their frames, selecting nothing');
  await goTo(3);
  await page.evaluate(() => window.exactVideoAnnotator.clearAnnotations());
  await undo();
  await page.waitForTimeout(200);
  check(await frame() === 3, 'and stays when the frame on screen is one of theirs');

  await page.evaluate(() => {
    const app = window.exactVideoAnnotator;
    const layer = app.targetLayerForType('frames');
    const event = { id: 'event', eventTypeId: null, startFrame: 4, endFrame: 4, metadata: {} };
    app.undoHistory.execute({
      label: 'Add event',
      apply: () => layer.items.push(event),
      revert: () => layer.items.splice(layer.items.indexOf(event), 1),
    });
  });
  await goTo(0);
  await undo();
  await settle(4);
  check(await selectedId() === null, 'undoing an event goes to its first frame');

  await startOver();
  await goTo(3);
  await select('on3');
  await page.evaluate(() => window.exactVideoAnnotator.nudgeSelection(5, 0));
  await goTo(0);
  await page.evaluate(() => window.exactVideoAnnotator.startPlayback());
  await undo();
  await settle(3);
  check(!await page.evaluate(() => window.exactVideoAnnotator.isPlaying) && await selectedId() === 'on3',
    'undoing while playing pauses, then goes there');

  // A range event marked with its hotkey, from frame 0 to frame 4.
  await page.evaluate(() => {
    const app = window.exactVideoAnnotator;
    const layer = app.targetLayerForType('frames');
    layer.items.length = 0;
    layer.eventTypes.push({ id: 'rally', name: 'rally', kind: 'range', color: '#ff0000',
      addHotkey: 'g', removeHotkey: null });
    app.setActiveLayer(layer.id);
  });
  await goTo(0);
  await page.keyboard.press('g');
  await goTo(4);
  await page.keyboard.press('g');
  const rangeEnd = () => page.evaluate(() =>
    window.exactVideoAnnotator.findAnnotationLayerForType('frames').items[0]?.endFrame ?? null);
  check(await rangeEnd() === 4, 'the event key marks a range from frame 0 to frame 4');
  await undo();
  await page.waitForTimeout(200);
  check(await frame() === 4 && await rangeEnd() === null,
    'undoing the end of a range stays on the frame where it ended');
  await goTo(2);
  await redo();
  await page.waitForTimeout(200);
  check(await frame() === 2, 'and redoing it from inside the range stays there');
  await page.evaluate(() => {
    const app = window.exactVideoAnnotator;
    app.setActiveLayer(app.findAnnotationLayerForType('coordinates').id);
  });

  // Undo going to a frame that lacks the annotation being tracked.
  await startOver();
  await page.evaluate(() => {
    const app = window.exactVideoAnnotator;
    const layer = app.activeLayer;
    const line = { id: 'line', frame: 0, kind: 'line', vertices: [[120, 120], [330, 210]],
      classId: null, name: 'net', metadata: {} };
    layer.items.push(line);
    app.markDocumentChanged();
    app.setSelection({ layerId: layer.id, itemId: 'line', vertexIndex: null });
  });
  await goTo(4);
  await select('on3');
  await page.evaluate(() => window.exactVideoAnnotator.nudgeSelection(5, 0));
  await goTo(0);
  await select('line');
  await page.keyboard.press('t');
  await page.waitForTimeout(300);
  await goTo(1);
  await page.waitForTimeout(300);
  const linesOn = (target) => page.evaluate((frameIndex) => window.exactVideoAnnotator.activeLayer.items
    .filter((item) => item.kind === 'line' && item.frame === frameIndex).length, target);
  check(await linesOn(1) === 1, 'tracking copies the line onto frame 1');
  await undo();
  await settle(0);
  await undo();
  await settle(3);
  await page.waitForTimeout(400);
  check(await page.evaluate(() => window.exactVideoAnnotator.undoHistory.canRedo),
    'undoing onto a frame that lacks the tracked line keeps what can be redone');
  check(await linesOn(3) === 0, 'and tracking adds no copy there');
  await page.keyboard.press('Escape');

  /* ================= 3. The right-click menu ================= */

  await startOver();
  await goTo(0);
  /** Where a point's vertex is on the page. */
  const pagePosition = (itemId) => page.evaluate((id) => {
    const app = window.exactVideoAnnotator;
    const layer = app.activeLayer;
    const [x, y] = layer.getItem(id).vertices[0];
    const transform = app.viewer.stageTransformForLayer(layer);
    const rectangle = app.viewer.stageCanvas.getBoundingClientRect();
    return { x: rectangle.left + x * transform.scaleX + transform.offsetX,
             y: rectangle.top + y * transform.scaleY + transform.offsetY };
  }, itemId);
  const rightClick = async (position) => {
    await page.mouse.click(position.x, position.y, { button: 'right' });
    await page.waitForTimeout(100);
  };
  const menu = page.locator('.annotation-context-menu');

  await rightClick(await pagePosition('on3'));
  check((await menu.locator('button').allTextContents()).join('|') === 'Go to frame|Delete',
    'right-clicking another frame\'s point opens the menu');
  await page.keyboard.press('Escape');
  check(await menu.count() === 0, 'Escape closes it');
  await rightClick(await pagePosition('on3'));
  await menu.getByText('Go to frame').click();
  await settle(3);
  check(await menu.count() === 0 && await selectedId() === 'on3', '"Go to frame" goes there and selects the point');

  await rightClick(await pagePosition('on3'));
  check(await menu.count() === 0, 'right-clicking a point on the frame on screen opens no menu');
  await rightClick(await pagePosition('every'));
  check(await menu.count() === 0, 'nor does an every-frame point');
  await rightClick({ x: (await pagePosition('on3')).x + 60, y: (await pagePosition('on3')).y + 60 });
  check(await menu.count() === 0, 'nor empty canvas');

  await goTo(0);
  await rightClick(await pagePosition('on1'));
  await menu.getByText('Delete').click();
  await page.waitForTimeout(100);
  check(await menu.count() === 0 && await item('on1') === null && await frame() === 0,
    '"Delete" deletes it without leaving the frame');
  await undo();
  await settle(1);
  check(await selectedId() === 'on1', 'and undoing that goes to it');

  await goTo(0);
  const position = await pagePosition('on3');
  await page.keyboard.down('Control');
  await page.mouse.click(position.x, position.y);
  await page.keyboard.up('Control');
  await page.waitForTimeout(100);
  check(await menu.count() === 1 && (await item('on3')).vertices[0][0] === 100 && await frame() === 0,
    'Control-click opens it too, moving nothing');
  await page.keyboard.press('Escape');

  await rightClick(await pagePosition('on3'));
  await page.mouse.click(5, 5);
  check(await menu.count() === 0, 'clicking elsewhere closes the menu');

  check(pageErrors.length === 0, `no page errors${pageErrors.length ? `: ${pageErrors.join(' | ')}` : ''}`);
} finally {
  await browser.close();
  server.kill();
}

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed.`);
  process.exit(1);
}
console.log('\nAll checks passed.');
