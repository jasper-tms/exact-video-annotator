// Aligning a pasted annotation with the image.
//
// An annotation copied from one frame and pasted onto another is often a pixel
// or two off, because the camera moved slightly. After such a paste, one small
// box floats above the pasted annotation offering to align it: pressing a
// button compares the image around the annotation in the two frames
// (find-shift.js) and moves the annotation along with the image.
//
// What can be aligned depends on the annotation, so the box's buttons come
// from the layer (`alignmentChoices`, see ARCHITECTURE.md): a line offers to
// move as a whole or point by point, say. Only the frame on screen can be
// read, so the image around the annotation is kept when it is copied
// (captureForAlignment), and compared with the frame it was pasted onto once
// a button is pressed (offerAlignment).

import {
  boundsOfPoints, frontmostVideoLayer, layerPointFromVideoPixel, readFrameLuminancePatch,
  videoPixelFromLayerPoint,
} from '../plugins/frame-pixels.js';
import {
  detailOfPatch, findShift, regionAround, SOURCE_READ_MARGIN_PIXELS, TARGET_READ_MARGIN_PIXELS,
} from './find-shift.js';

const OFFER_MILLISECONDS = 5000;
// How long to wait for a frame that was just seeked to to be on screen.
const FRAME_WAIT_MILLISECONDS = 3000;
// On-screen distances of the box from the annotation and the canvas's edges.
const BOX_GAP = 18;
const BOX_EDGE_MARGIN = 6;

/** The box on screen, or null: there is never more than one. */
let currentOffer = null;

/* ---------- Reading the frames ---------- */

/** Whether the frontmost video's picture on screen is the current frame, not
    one that a seek has yet to replace or that playback is about to. */
export function isFrameOnScreen(app, videoLayer) {
  const { engine } = videoLayer;
  if (app.isPlaying || app.isSeekPending) return false;
  return typeof engine.presentedFrame !== 'number' || engine.presentedFrame === engine.currentFrame;
}

/** Resolves to whether the frame came on screen while `stillWanted()`. */
async function waitForFrameOnScreen(app, videoLayer, stillWanted) {
  const deadline = performance.now() + FRAME_WAIT_MILLISECONDS;
  while (stillWanted() && performance.now() < deadline) {
    if (isFrameOnScreen(app, videoLayer)) return true;
    await new Promise((resolve) => { setTimeout(resolve, 15); });
  }
  return false;
}

/** The part of a luminance patch within a margin of some positions. */
function cropPatch(patch, positions, marginPixels) {
  const bounds = boundsOfPoints(positions);
  const left = Math.max(patch.left, Math.floor(bounds.minX - marginPixels));
  const top = Math.max(patch.top, Math.floor(bounds.minY - marginPixels));
  const width = Math.min(patch.left + patch.width, Math.ceil(bounds.maxX + marginPixels)) - left;
  const height = Math.min(patch.top + patch.height, Math.ceil(bounds.maxY + marginPixels)) - top;
  if (width <= 0 || height <= 0) return null;
  const luminance = new Float32Array(width * height);
  for (let row = 0; row < height; row++) {
    const start = (top - patch.top + row) * patch.width + left - patch.left;
    luminance.set(patch.luminance.subarray(start, start + width), row * width);
  }
  return { left, top, width, height, luminance };
}

/**
 * Keep the image around an annotation that is being copied, to align it with
 * after it is pasted onto another frame.
 *
 * @param {object} layer  The layer the annotation is on.
 * @param {Array<[number, number]>} positions  The annotation's positions, in
 *   the layer's coordinates.
 * @param {number | null} frame  The frame it is on (null for every frame).
 * @returns {{problem: string | null}}  For offerAlignment. `problem` says why
 *   the image can't be kept, worded to follow "because", or is null.
 */
export function captureForAlignment(app, layer, positions, frame) {
  if (!app.engine) return { problem: 'no video is open' };
  if (frame !== null && frame !== app.currentFrame) {
    return { problem: `frame ${frame} wasn't on screen when you copied it` };
  }
  if (app.isPlaying) return { problem: 'the video was playing when you copied it' };
  const videoLayer = frontmostVideoLayer(app);
  const copiedFrame = app.currentFrame;
  const bounds = boundsOfPoints(videoPositions(app, layer, positions));
  const capture = { problem: null, frame: copiedFrame, videoLayer, patch: null };
  const read = () => {
    try {
      capture.patch = readFrameLuminancePatch(app, bounds, SOURCE_READ_MARGIN_PIXELS);
    } catch (error) {
      capture.problem = error.message ?? String(error);
    }
  };
  if (isFrameOnScreen(app, videoLayer)) {
    read();
  } else {
    // Copied right after a seek: its frame is still on its way to the screen.
    waitForFrameOnScreen(app, videoLayer, () => app.currentFrame === copiedFrame).then((onScreen) => {
      if (onScreen) read();
      else capture.problem = `frame ${copiedFrame} wasn't on screen yet when you copied it`;
    });
  }
  return capture;
}

/** Positions on a layer as video pixels. */
export function videoPositions(app, layer, positions) {
  return positions.map(([x, y]) => {
    const point = videoPixelFromLayerPoint(app, layer, { x, y });
    return [point.x, point.y];
  });
}

/**
 * A movement in video pixels as one in a layer's units. Layers on the
 * whole-pixel grid move by whole pixels: rounded here, since the layer itself
 * would round each position down.
 */
export function layerMovement(app, layer, [videoX, videoY]) {
  const origin = layerPointFromVideoPixel(app, layer, { x: 0, y: 0 });
  const moved = layerPointFromVideoPixel(app, layer, { x: videoX, y: videoY });
  const precision = layer.allowFractionalCoordinates ? 100 : 1;
  return {
    x: Math.round((moved.x - origin.x) * precision) / precision,
    y: Math.round((moved.y - origin.y) * precision) / precision,
  };
}

/* ---------- Aligning ---------- */

/**
 * Align the pasted annotation in one of the ways offered, as one undo step.
 * Each group moves by the shift of the image around it. A group whose shift
 * can't be told stays where it is.
 */
async function align(app, offer, choice) {
  const { layer, capture } = offer;
  const refuse = (reason) => app.showToast(`Not aligned, because ${reason}.`, { kind: 'warning' });
  const isCurrent = () => app.currentFrame === offer.frame && offer.itemsRemain();
  if (!await waitForFrameOnScreen(app, capture.videoLayer, isCurrent)) {
    if (isCurrent()) refuse('the frame is not on screen yet');
    return;
  }
  if (capture.problem) { refuse(capture.problem); return; }
  if (!capture.patch || frontmostVideoLayer(app) !== capture.videoLayer) {
    refuse('the image it was copied from is not available');
    return;
  }

  const moves = [];
  const refusals = [];
  try {
    for (const group of choice.groups) {
      // How far the group was already moved by hand since it was pasted: the
      // search starts from there, and the hand's changes of shape are kept.
      const displacement = [0, 0];
      const points = group.points.map(({ itemId, vertexIndex }) => ({
        itemId, vertexIndex, position: layer.getItem(itemId)?.vertices[vertexIndex],
      })).filter(({ position }) => position);
      if (points.length === 0) continue;
      for (const point of points) {
        const [now, pasted] = videoPositions(app, layer,
          [point.position, offer.pastedPositions.get(`${point.itemId} ${point.vertexIndex}`)]);
        displacement[0] += (now[0] - pasted[0]) / points.length;
        displacement[1] += (now[1] - pasted[1]) / points.length;
      }
      const paths = group.region.map((path) => videoPositions(app, layer, path));
      const source = cropPatch(capture.patch, paths.flat(), SOURCE_READ_MARGIN_PIXELS);
      const bounds = boundsOfPoints(paths.flat().map(([x, y]) => [x + displacement[0], y + displacement[1]]));
      let result;
      if (!source) {
        result = { refusal: 'it is outside the frame' };
      } else {
        const target = readFrameLuminancePatch(app, bounds, TARGET_READ_MARGIN_PIXELS);
        result = findShift(regionAround(detailOfPatch(source), paths), detailOfPatch(target), displacement);
      }
      if (result.refusal) { refusals.push(result.refusal); continue; }
      const delta = layerMovement(app, layer,
        [result.shift[0] - displacement[0], result.shift[1] - displacement[1]]);
      moves.push({ points, delta });
    }
  } catch (error) {
    refuse(error.message ?? String(error));
    return;
  }

  const movers = moves.filter(({ delta }) => delta.x !== 0 || delta.y !== 0);
  if (movers.length > 0) {
    const itemIds = [...new Set(movers.flatMap(({ points }) => points.map(({ itemId }) => itemId)))];
    const before = itemIds.map((itemId) => layer.snapshotItemGeometry(itemId));
    for (const { points, delta } of movers) {
      for (const { itemId, vertexIndex, position } of points) {
        layer.moveVertexTo(itemId, vertexIndex, { x: position[0] + delta.x, y: position[1] + delta.y });
      }
    }
    const after = itemIds.map((itemId) => layer.snapshotItemGeometry(itemId));
    app.undoHistory.execute({
      label: 'Align',
      apply: () => itemIds.forEach((itemId, index) => layer.restoreItemGeometry(itemId, after[index])),
      revert: () => itemIds.forEach((itemId, index) => layer.restoreItemGeometry(itemId, before[index])),
    });
  }

  /* ---- Saying what happened ---- */

  if (moves.length === 0) {
    const reasons = new Set(refusals);
    refuse(reasons.size === 1 ? [...reasons][0] : 'the image has no clear match');
    return;
  }
  const largest = Math.max(...moves.map(({ delta }) => Math.hypot(delta.x, delta.y)));
  const distance = `${layer.allowFractionalCoordinates ? largest.toFixed(2) : Number(largest.toFixed(1))} `
    + `pixel${largest === 1 ? '' : 's'}`;
  const total = moves.length + refusals.length;
  const several = total > 1;
  const aligned = several
    ? `Aligned ${refusals.length > 0 ? `${moves.length} of ${total}` : `all ${total}`} ${choice.groupsName ?? 'parts'}` : 'Aligned';
  const movement = movers.length === 0 ? 'nothing had to move' : `moved ${several ? 'up to ' : ''}${distance}`;
  const stayed = refusals.length > 0
    ? ' The image around the rest has no clear match, so they stayed where they were.' : '';
  app.showToast(`${aligned}: ${movement}.${stayed}`, { kind: refusals.length > 0 ? 'warning' : 'info' });
}

/* ---------- The box ---------- */

const TIMER_MARKUP = '<svg class="align-box-timer" viewBox="0 0 16 16" aria-hidden="true">'
  + '<circle class="align-box-timer-track" cx="8" cy="8" r="6"/>'
  + '<circle class="align-box-timer-left" cx="8" cy="8" r="6" pathLength="1" transform="rotate(-90 8 8)"/></svg>'
  + '<svg class="align-box-cross" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4 12 12M12 4 4 12"/></svg>';

/**
 * Float a box above a just-pasted annotation, offering to align it with the
 * image. It replaces any box still up, and leaves by itself after a few
 * seconds (but not while the pointer is over it), when the frame changes, or
 * when the annotation goes away. Does nothing when there is nothing to align:
 * pasting onto the frame it was copied from, or without the copied image.
 *
 * @param {object} options
 * @param {object} options.layer  The layer pasted onto.
 * @param {object} options.capture  What captureForAlignment returned.
 * @param {object[]} options.items  The pasted items, where they were copied
 *   from (in world coordinates), already on the layer.
 * @param {object[]} [options.choices]  The ways to align them; by default
 *   what the layer's alignmentChoices(items) returns. See ARCHITECTURE.md.
 */
export function offerAlignment(app, { layer, capture, items, choices = layer.alignmentChoices?.(items) }) {
  currentOffer?.close();
  if (!capture || capture.problem || !choices?.length || capture.frame === app.currentFrame) return;
  if (app.isPlaying || !app.viewer.layers.includes(capture.videoLayer)) return;

  const { viewer } = app;
  const container = viewer.stageCanvas.parentElement;
  const offer = {
    layer, capture, frame: app.currentFrame,
    pastedPositions: new Map(items.flatMap((item) => item.vertices.map(
      ([x, y], index) => [`${item.id} ${index}`, [x, y]]))),
    itemsRemain: () => viewer.layers.includes(layer) && items.every((item) => layer.getItem(item.id)),
  };

  const element = document.createElement('div');
  element.className = 'align-box';
  const buttonList = document.createElement('div');
  buttonList.className = 'align-box-buttons';
  const buttons = choices.map((choice, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = choice.label;
    if (index === 0) {
      const shortcut = document.createElement('kbd');
      shortcut.textContent = 'Ctrl+A';
      button.appendChild(shortcut);
    }
    button.addEventListener('click', () => choose(choice, button));
    buttonList.appendChild(button);
    return button;
  });
  const closeButton = document.createElement('button');
  closeButton.type = 'button';
  closeButton.className = 'align-box-close';
  closeButton.title = 'Close';
  closeButton.setAttribute('aria-label', 'Close');
  closeButton.innerHTML = TIMER_MARKUP;
  closeButton.addEventListener('click', () => close());
  const tail = document.createElement('div');
  tail.className = 'align-box-tail';
  element.append(buttonList, closeButton, tail);
  element.style.setProperty('--align-box-duration', `${OFFER_MILLISECONDS}ms`);
  container.appendChild(element);

  /** Keep the box above the annotation (or below it, without room above),
      at the same size whatever the zoom, and inside the canvas. */
  function place() {
    if (!offer.itemsRemain()) return;
    const corners = boundsOfPoints(items.flatMap((item) => item.vertices.map(([x, y]) => {
      const point = viewer.stageFromWorldPoint(app.worldFromLocal(layer, { x, y }));
      return [point.x, point.y];
    })));
    const { offsetWidth: width, offsetHeight: height } = element;
    const clamp = (value, size, available) =>
      Math.max(BOX_EDGE_MARGIN, Math.min(value, available - size - BOX_EDGE_MARGIN));
    const middle = (corners.minX + corners.maxX) / 2;
    const left = clamp(middle - width / 2, width, container.clientWidth);
    const above = corners.minY - BOX_GAP - height;
    const below = corners.maxY + BOX_GAP;
    const isBelow = above < BOX_EDGE_MARGIN
      && below + height <= container.clientHeight - BOX_EDGE_MARGIN;
    const wanted = isBelow ? below : above;
    const top = clamp(wanted, height, container.clientHeight);
    element.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
    element.classList.toggle('align-box-below', isBelow);
    const tailLeft = middle - left;
    tail.hidden = top !== wanted || tailLeft < 12 || tailLeft > width - 12;
    tail.style.left = `${tailLeft}px`;
  }

  let timer = null;
  let busy = false;
  const stopTimer = () => { clearTimeout(timer); timer = null; };
  const startTimer = () => { stopTimer(); if (!busy) timer = setTimeout(close, OFFER_MILLISECONDS); };
  // The timer's circle starts over by itself when it comes back on display.
  element.addEventListener('pointerenter', () => { stopTimer(); element.classList.add('align-box-held'); });
  element.addEventListener('pointerleave', () => { element.classList.remove('align-box-held'); startTimer(); });
  // Zoom the canvas from over the box too, as if it weren't there.
  element.addEventListener('wheel', (event) => {
    event.preventDefault();
    viewer.stageCanvas.dispatchEvent(new WheelEvent('wheel', event));
  }, { passive: false });

  const onChange = () => {
    if (app.currentFrame !== offer.frame || app.isPlaying || !offer.itemsRemain()) close();
    else place();
  };
  viewer.addEventListener('view-changed', place);
  app.addEventListener('frame-changed', onChange);
  app.addEventListener('document-changed', onChange);
  app.addEventListener('layers-changed', onChange);
  const resizeObserver = new ResizeObserver(place);
  resizeObserver.observe(container);

  function close() {
    stopTimer();
    viewer.removeEventListener('view-changed', place);
    app.removeEventListener('frame-changed', onChange);
    app.removeEventListener('document-changed', onChange);
    app.removeEventListener('layers-changed', onChange);
    resizeObserver.disconnect();
    element.remove();
    if (currentOffer === offer) currentOffer = null;
  }

  async function choose(choice, button) {
    if (busy) return;
    busy = true;
    stopTimer();
    element.classList.add('align-box-busy');
    for (const other of buttons) other.disabled = true;
    button.textContent = 'Aligning…';
    // Let that show first: a large court takes a good part of a second.
    await new Promise((resolve) => { setTimeout(resolve, 30); });
    try {
      await align(app, offer, choice);
    } finally {
      close();
    }
  }

  offer.close = close;
  offer.chooseFirst = () => choose(choices[0], buttons[0]);
  currentOffer = offer;
  place();
  startTimer();
}

/** The Ctrl+A shortcut: press the box's first button. Returns whether there
    was a box; without one, the key stays the browser's. */
export function alignWithShortcut() {
  if (!currentOffer) return false;
  currentOffer.chooseFirst();
  return true;
}
