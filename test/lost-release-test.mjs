// A drag ends even if the page never hears that the mouse button was released:
// moving or resizing a floating window, and dragging the sliding panel. Without
// that, merely passing the cursor over a window goes on resizing it.
//
// Run:  node test/lost-release-test.mjs

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const playwrightPath =
  '/Users/jasper/repos/jasper-tms/exact-video-engine.js/node_modules/playwright/index.mjs';
const { chromium } = await import(playwrightPath);

const repositoryRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const port = 8877;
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

/** Keep the page's own code from hearing the given kinds of event. */
const swallowEvents = (types) => page.evaluate((swallowed) => { window.swallowedEvents = swallowed; }, types);

/** The middle of an element, or of its first match, in browser coordinates. */
async function middleOf(selector) {
  const box = await page.locator(selector).first().boundingBox();
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

const windowBox = () => page.locator('.floating-window').boundingBox();
const boxesMatch = (first, second) =>
  ['x', 'y', 'width', 'height'].every((key) => Math.abs(first[key] - second[key]) < 0.5);
const savedPlacementCount = () => page.evaluate(() => window.savedPlacements.length);

/** Press at `start`, drag by `offset`, and release, with the given events lost. */
async function dragWithLostEvents(start, offset, lostEvents, button = 'left') {
  await page.mouse.move(start.x, start.y);
  await page.mouse.down({ button });
  await page.mouse.move(start.x + offset.x, start.y + offset.y, { steps: 4 });
  await swallowEvents(lostEvents);
  await page.mouse.up({ button });
  await swallowEvents([]);
}

const lostEventCases = [
  [[], 'an ordinary release'],
  [['pointerup'], 'a lost release'],
  // Nothing at all says the drag is over, except that no button is pressed.
  [['pointerup', 'lostpointercapture'], 'a lost release and a lost end of capture'],
];

try {
  await page.goto(`http://127.0.0.1:${port}/index.html`);
  await page.waitForFunction(() => window.exactVideoAnnotator !== undefined);
  await page.evaluate(async () => {
    window.swallowedEvents = [];
    for (const type of ['pointerup', 'lostpointercapture']) {
      window.addEventListener(type, (event) => {
        if (window.swallowedEvents.includes(type)) event.stopImmediatePropagation();
      }, { capture: true });
    }
    const { createFloatingWindow } = await import('/js/ui/floating-window.js');
    const app = window.exactVideoAnnotator;
    const topLeft = app.viewer.worldFromStagePoint({ x: 200, y: 80 });
    const right = app.viewer.worldFromStagePoint({ x: 440, y: 80 });
    window.savedPlacements = [];
    createFloatingWindow(app, {
      title: 'Test window',
      content: document.createElement('div'),
      worldRect: { x: topLeft.x, y: topLeft.y, width: right.x - topLeft.x },
      onWorldRectChanged: (worldRect) => window.savedPlacements.push(worldRect),
    });
  });

  for (const [handle, action] of [
    ['.floating-window-resize-grip', 'resizing'],
    ['.floating-window-title', 'moving'],
  ]) {
    for (const [lostEvents, description] of lostEventCases) {
      const before = await windowBox();
      const savedBefore = await savedPlacementCount();
      await dragWithLostEvents(await middleOf(handle), { x: 30, y: 30 }, lostEvents);
      const released = await windowBox();
      check(!boxesMatch(before, released), `${action} a window works, with ${description}`);

      // Pass the cursor leftward through the window's right edge.
      const y = released.y + released.height / 2;
      await page.mouse.move(released.x + released.width + 20, y);
      await page.mouse.move(released.x + released.width - 60, y, { steps: 16 });
      check(boxesMatch(released, await windowBox()), `${action} a window stops after ${description}`);
      check(await savedPlacementCount() === savedBefore + 1,
        `${action} a window saves its placement once, with ${description}`);
    }

    const before = await windowBox();
    await dragWithLostEvents(await middleOf(handle), { x: 30, y: 30 }, [], 'right');
    check(boxesMatch(before, await windowBox()), `the right button does not start ${action} a window`);
  }

  const scrollTop = () => page.evaluate(() => window.scrollY);
  for (const [lostEvents, description] of lostEventCases) {
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    const start = await middleOf('.transport-readout');
    await dragWithLostEvents(start, { x: 0, y: -60 }, lostEvents);
    const released = await scrollTop();
    check(released > 0, `dragging the sliding panel works, with ${description}`);
    const readout = await middleOf('.transport-readout');
    await page.mouse.move(readout.x, readout.y - 4);
    await page.mouse.move(readout.x, readout.y + 4, { steps: 4 });
    check(await scrollTop() === released, `dragging the sliding panel stops after ${description}`);
  }

  check(pageErrors.length === 0, `there are no page errors (${pageErrors.join('; ')})`);
} finally {
  await browser.close();
  server.kill();
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed.`);
  process.exit(1);
}
console.log('\nAll lost release checks passed.');
