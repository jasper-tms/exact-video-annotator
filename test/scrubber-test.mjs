// Dragging the scrubber moves through the video in every browser, and leaves
// the arrow keys to the app's own frame stepping afterwards.
//
// Run:  node test/scrubber-test.mjs

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const playwright = await import(
  '/Users/jasper/repos/jasper-tms/exact-video-engine.js/node_modules/playwright/index.mjs');

const repositoryRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const port = 8881;
const server = spawn('python3', ['-m', 'http.server', String(port), '--bind', '127.0.0.1'],
  { cwd: repositoryRoot, stdio: 'ignore' });
await new Promise((resolve) => setTimeout(resolve, 800));

const failures = [];
function check(condition, description) {
  if (condition) console.log(`  ok: ${description}`);
  else { console.error(`FAIL: ${description}`); failures.push(description); }
}

try {
  for (const browserName of ['chromium', 'firefox', 'webkit']) {
    const browser = await playwright[browserName].launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
      await page.goto(`http://127.0.0.1:${port}/index.html`);
      await page.setInputFiles('#media-file-input', path.join(repositoryRoot, 'test', 'shifting_texture.mp4'));
      await page.waitForFunction(() => window.exactVideoAnnotator?.engine?.numFrames === 5, undefined, { timeout: 20000 });

      const currentFrame = () => page.evaluate(() => window.exactVideoAnnotator.currentFrame);
      const isFocused = () => page.evaluate(
        () => document.activeElement === document.querySelector('.transport-scrubber'));
      const box = await page.locator('.transport-scrubber').boundingBox();
      const y = box.y + box.height / 2;

      // From the thumb, on frame 0, to the middle of the track and then its end.
      await page.mouse.move(box.x + 8, y);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2, y, { steps: 4 });
      await page.waitForTimeout(200);
      check(await currentFrame() === 2, `${browserName}: dragging the thumb halfway goes to the middle frame`);
      await page.mouse.move(box.x + box.width - 4, y, { steps: 4 });
      await page.waitForTimeout(200);
      check(await currentFrame() === 4, `${browserName}: and dragging it on goes to the last frame`);
      await page.mouse.up();
      await page.waitForTimeout(200);
      check(await currentFrame() === 4, `${browserName}: which stays when it is let go`);
      check(!await isFocused(), `${browserName}: the scrubber does not keep the focus`);
      await page.keyboard.press('ArrowLeft');
      await page.waitForTimeout(200);
      check(await currentFrame() === 3, `${browserName}: an arrow key then steps by one frame`);
    } finally {
      await browser.close();
    }
  }
} finally {
  server.kill();
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed.`);
  process.exit(1);
}
console.log('\nAll scrubber checks passed.');
