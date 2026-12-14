// Finding how far a piece of the image moved between two frames: the math
// behind "Align" (see align-after-paste.js), with no DOM and no app, so that
// test/align-test.mjs can drive it with made-up images.
//
// The image around an annotation in the frame it was copied from is compared
// with the frame it was pasted onto, at every whole-pixel shift within
// SEARCH_RADIUS_PIXELS, and the best of those is then refined to a fraction of
// a pixel. Three things make that hold up on real footage:
//
//  - Pixels that disagree strongly all count the same (a truncated
//    difference), so something that moved in front of the annotation in one of
//    the two frames, like a player, doesn't drag the match along with it.
//  - Both images are first reduced to their fine detail (a narrow blur minus a
//    wide one), so a change in brightness doesn't matter.
//  - A match that is poor, or hardly better than one elsewhere, is refused
//    rather than guessed at: a plain patch looks the same wherever it goes.
//
// The margin, the preference for small shifts and the refusal thresholds were
// chosen on table tennis courts copied between frames of about 15 videos and
// adjusted by hand.
//
// Positions are video pixels with integers at pixel corners, as everywhere in
// the app: pixel k spans [k, k + 1), and its center is k + 0.5.

/** How far around an annotation the image is compared, in pixels. */
export const REGION_MARGIN_PIXELS = 30;
/** The largest shift looked for along x or y, in pixels. */
export const SEARCH_RADIUS_PIXELS = 10;

const NARROW_BLUR_PIXELS = 0.8;
const WIDE_BLUR_PIXELS = 6;
// How much of the image beyond the compared pixels the blurs (and the
// refinement's last steps) reach, so callers know how much of it to read.
const FILTER_REACH_PIXELS = 22;
/** How far around the annotation to read the frame it was copied from. */
export const SOURCE_READ_MARGIN_PIXELS = REGION_MARGIN_PIXELS + FILTER_REACH_PIXELS;
/** How far around the pasted annotation to read the frame it is on. */
export const TARGET_READ_MARGIN_PIXELS = SOURCE_READ_MARGIN_PIXELS + SEARCH_RADIUS_PIXELS;

const MINIMUM_REGION_PIXELS = 60;
// More pixels than these add time, not accuracy; larger regions are sampled.
const MAXIMUM_SEARCH_SAMPLES = 10000;
const MAXIMUM_REFINEMENT_SAMPLES = 60000;
// The difference (in luminance, 0 to 255) beyond which pixels count as simply
// different, at least; more where the image has strong contrast.
const MINIMUM_TRUNCATION = 4;
// What each pixel of shift costs, as a fraction of the truncation: enough to
// settle near-ties in favor of the smaller shift.
const SHIFT_PENALTY_PER_PIXEL = 0.01;
// The smallest fraction of the region that must be inside the frame.
const MINIMUM_OVERLAP = 0.7;
// Refusal thresholds, as fractions of the truncation: how good the match must
// be, and how much better than any shift over RIVAL_DISTANCE_PIXELS from it.
const MINIMUM_MATCH = 0.5;
const MINIMUM_DISTINCTNESS = 0.03;
/** MINIMUM_DISTINCTNESS for neighboring frames, where a match near the
    expected position is likely the right one: a table seen from the side looks
    much the same a few pixels along its edges, for instance. */
export const NEIGHBORING_FRAME_DISTINCTNESS = 0.01;
const RIVAL_DISTANCE_PIXELS = 2.5;

const MAXIMUM_REFINEMENT_STEPS = 30;
const MAXIMUM_REFINEMENT_PIXELS = 2;
const REFINEMENT_TOLERANCE_PIXELS = 0.003;
// Below this ratio of weakest to strongest gradient direction, the image says
// nothing usable about the weak direction, which then keeps its whole-pixel
// shift.
const MINIMUM_GRADIENT_RATIO = 0.005;

function gaussianKernel(sigma) {
  const radius = Math.ceil(3 * sigma);
  const kernel = new Float32Array(2 * radius + 1);
  let total = 0;
  for (let offset = -radius; offset <= radius; offset++) {
    kernel[offset + radius] = Math.exp(-(offset * offset) / (2 * sigma * sigma));
    total += kernel[offset + radius];
  }
  return kernel.map((value) => value / total);
}

/** Blur a width × height image, repeating its border pixels beyond it. */
function blur(image, width, height, sigma) {
  const kernel = gaussianKernel(sigma);
  const taps = kernel.length;
  const radius = (taps - 1) / 2;
  const acrossRows = new Float32Array(image.length);
  const padded = new Float32Array(width + 2 * radius);
  for (let row = 0; row < height; row++) {
    const start = row * width;
    padded.fill(image[start], 0, radius);
    padded.set(image.subarray(start, start + width), radius);
    padded.fill(image[start + width - 1], radius + width);
    for (let column = 0; column < width; column++) {
      // The kernel is symmetric, so its weights are each used twice.
      let sum = padded[column + radius] * kernel[radius];
      for (let left = column, right = column + taps - 1, tap = 0; left < right; left++, right--, tap++) {
        sum += (padded[left] + padded[right]) * kernel[tap];
      }
      acrossRows[start + column] = sum;
    }
  }
  // Whole rows at a time, which reads memory in order.
  const blurred = new Float32Array(image.length);
  for (let row = 0; row < height; row++) {
    const start = row * width;
    for (let column = 0; column < width; column++) blurred[start + column] = acrossRows[start + column] * kernel[radius];
    for (let offset = 1; offset <= radius; offset++) {
      const above = Math.max(0, row - offset) * width;
      const below = Math.min(height - 1, row + offset) * width;
      const weight = kernel[radius + offset];
      for (let column = 0; column < width; column++) {
        blurred[start + column] += (acrossRows[above + column] + acrossRows[below + column]) * weight;
      }
    }
  }
  return blurred;
}

/**
 * Reduce a luminance patch to its fine detail, ready for findShift.
 * @param {{left, top, width, height, luminance: Float32Array}} patch  As
 *   readFrameLuminancePatch returns it.
 * @returns {{left, top, width, height, detail: Float32Array}}
 */
export function detailOfPatch({ left, top, width, height, luminance }) {
  const narrow = blur(luminance, width, height, NARROW_BLUR_PIXELS);
  const wide = blur(narrow, width, height, WIDE_BLUR_PIXELS);
  return { left, top, width, height, detail: narrow.map((value, index) => value - wide[index]) };
}

/** The part of a detail image within the margin of `paths` (each a list of
    [x, y] joined by straight lines; a single one is a spot), as the column,
    row and value of every pixel. */
function regionPixels(source, paths) {
  const { left, top, width, height, detail } = source;
  const inRegion = new Uint8Array(width * height);
  const reach = REGION_MARGIN_PIXELS;
  for (const path of paths) {
    for (let index = 0; index < Math.max(1, path.length - 1); index++) {
      const [startX, startY] = path[index];
      const [endX, endY] = path[index + 1] ?? path[index];
      const alongX = endX - startX;
      const alongY = endY - startY;
      const lengthSquared = alongX * alongX + alongY * alongY;
      const firstRow = Math.max(0, Math.floor(Math.min(startY, endY) - reach - top));
      const lastRow = Math.min(height - 1, Math.ceil(Math.max(startY, endY) + reach - top));
      const firstColumn = Math.max(0, Math.floor(Math.min(startX, endX) - reach - left));
      const lastColumn = Math.min(width - 1, Math.ceil(Math.max(startX, endX) + reach - left));
      for (let row = firstRow; row <= lastRow; row++) {
        for (let column = firstColumn; column <= lastColumn; column++) {
          const fromStartX = left + column + 0.5 - startX;
          const fromStartY = top + row + 0.5 - startY;
          const along = lengthSquared === 0 ? 0
            : Math.min(1, Math.max(0, (fromStartX * alongX + fromStartY * alongY) / lengthSquared));
          const awayX = fromStartX - along * alongX;
          const awayY = fromStartY - along * alongY;
          if (awayX * awayX + awayY * awayY <= reach * reach) inRegion[row * width + column] = 1;
        }
      }
    }
  }
  const indexes = [];
  for (let index = 0; index < inRegion.length; index++) if (inRegion[index]) indexes.push(index);
  return {
    columns: Int32Array.from(indexes, (index) => index % width),
    rows: Int32Array.from(indexes, (index) => Math.floor(index / width)),
    values: Float32Array.from(indexes, (index) => detail[index]),
  };
}

/** At most `maximum` of the region's pixels, spread evenly but not regularly
    (a regular step could line up with the image's rows). */
function sampled(region, maximum) {
  const count = region.values.length;
  if (count <= maximum) return region;
  const picks = Int32Array.from({ length: maximum }, (_, index) =>
    Math.min(count - 1, Math.floor((index + (index * 0.6180339887) % 1) * count / maximum)));
  return {
    columns: picks.map((pick) => region.columns[pick]),
    rows: picks.map((pick) => region.rows[pick]),
    values: Float32Array.from(picks, (pick) => region.values[pick]),
  };
}

function standardDeviation(values) {
  let sum = 0;
  for (const value of values) sum += value;
  const mean = sum / values.length;
  let squares = 0;
  for (const value of values) squares += (value - mean) * (value - mean);
  return Math.sqrt(squares / values.length);
}

/**
 * The image around an annotation, ready to look for on other frames.
 *
 * @param {object} source  detailOfPatch of the frame `paths` were drawn on,
 *   read SOURCE_READ_MARGIN_PIXELS around them.
 * @param {Array<Array<[number, number]>>} paths  The annotation, in video
 *   pixels on that frame: lists of positions joined by straight lines.
 */
export function regionAround(source, paths) {
  const region = regionPixels(source, paths);
  return {
    left: source.left,
    top: source.top,
    isEmpty: region.values.length < MINIMUM_REGION_PIXELS,
    truncation: Math.max(MINIMUM_TRUNCATION, standardDeviation(region.values)),
    search: sampled(region, MAXIMUM_SEARCH_SAMPLES),
    refinement: sampled(region, MAXIMUM_REFINEMENT_SAMPLES),
  };
}

/**
 * Find how far the image around an annotation moved from its frame to another.
 *
 * @param {object} region  What regionAround returned.
 * @param {object} target  detailOfPatch of the other frame, read
 *   TARGET_READ_MARGIN_PIXELS around where `startShift` puts the annotation.
 * @param {[number, number]} startShift  The shift to search around.
 * @param {number} minimumDistinctness  How much better the match must be than
 *   any other, from 0 to 1.
 * @returns {{shift: [number, number]} | {refusal: string}}  The shift that
 *   takes positions on the annotation's frame to the other one, or why none
 *   was found, worded to follow "because".
 */
export function findShift(region, target, startShift = [0, 0], minimumDistinctness = MINIMUM_DISTINCTNESS) {
  if (region.isEmpty) return { refusal: 'it is outside the frame' };
  const { search, refinement, truncation } = region;

  /* ---- Every whole-pixel shift ---- */

  const centerX = Math.round(startShift[0]);
  const centerY = Math.round(startShift[1]);
  // From the region's columns and rows to the target patch's.
  const columnOffset = region.left - target.left;
  const rowOffset = region.top - target.top;
  const radius = SEARCH_RADIUS_PIXELS;
  const side = 2 * radius + 1;
  const costs = new Float64Array(side * side).fill(Infinity);
  let best = null;
  for (let stepY = -radius; stepY <= radius; stepY++) {
    for (let stepX = -radius; stepX <= radius; stepX++) {
      let total = 0;
      let counted = 0;
      for (let index = 0; index < search.values.length; index++) {
        const column = search.columns[index] + columnOffset + centerX + stepX;
        const row = search.rows[index] + rowOffset + centerY + stepY;
        if (column < 0 || row < 0 || column >= target.width || row >= target.height) continue;
        const difference = Math.abs(target.detail[row * target.width + column] - search.values[index]);
        total += difference < truncation ? difference : truncation;
        counted += 1;
      }
      if (counted < MINIMUM_OVERLAP * search.values.length) continue;
      const cost = total / counted / truncation;
      costs[(stepY + radius) * side + stepX + radius] = cost;
      const penalized = cost + SHIFT_PENALTY_PER_PIXEL * Math.hypot(stepX, stepY);
      if (!best || penalized < best.penalized) best = { stepX, stepY, cost, penalized };
    }
  }
  if (!best) return { refusal: 'too much of it is outside the frame' };
  let rivalCost = Infinity;
  for (let stepY = -radius; stepY <= radius; stepY++) {
    for (let stepX = -radius; stepX <= radius; stepX++) {
      if (Math.hypot(stepX - best.stepX, stepY - best.stepY) <= RIVAL_DISTANCE_PIXELS) continue;
      rivalCost = Math.min(rivalCost, costs[(stepY + radius) * side + stepX + radius]);
    }
  }
  if (1 - best.cost < MINIMUM_MATCH) return { refusal: 'the image around it changed too much' };
  if (Math.max(Math.abs(best.stepX), Math.abs(best.stepY)) >= radius) {
    return { refusal: `the image around it seems to have moved ${radius} pixels or more` };
  }
  if (rivalCost - best.cost < minimumDistinctness) {
    return { refusal: 'the image around it is too plain to tell where it went' };
  }

  /* ---- A fraction of a pixel ---- */

  // Gauss-Newton steps down the weighted squared difference, where a pixel's
  // weight falls to zero as its difference reaches the truncation.
  const { detail, width, height } = target;
  const startX = centerX + best.stepX;
  const startY = centerY + best.stepY;
  let shiftX = startX;
  let shiftY = startY;
  for (let step = 0; step < MAXIMUM_REFINEMENT_STEPS; step++) {
    let xx = 0, xy = 0, yy = 0, towardX = 0, towardY = 0;
    for (let index = 0; index < refinement.values.length; index++) {
      const x = refinement.columns[index] + columnOffset + shiftX;
      const y = refinement.rows[index] + rowOffset + shiftY;
      const column = Math.floor(x);
      const row = Math.floor(y);
      // One pixel of room on each side, for the gradient.
      if (column < 1 || row < 1 || column >= width - 2 || row >= height - 2) continue;
      const fractionX = x - column;
      const fractionY = y - row;
      const corner = row * width + column;
      const weightTopLeft = (1 - fractionX) * (1 - fractionY);
      const weightTopRight = fractionX * (1 - fractionY);
      const weightBottomLeft = (1 - fractionX) * fractionY;
      const weightBottomRight = fractionX * fractionY;
      const difference = weightTopLeft * detail[corner] + weightTopRight * detail[corner + 1]
        + weightBottomLeft * detail[corner + width] + weightBottomRight * detail[corner + width + 1]
        - refinement.values[index];
      const ratio = difference / truncation;
      if (ratio <= -1 || ratio >= 1) continue;
      const gradientX = (weightTopLeft * (detail[corner + 1] - detail[corner - 1])
        + weightTopRight * (detail[corner + 2] - detail[corner])
        + weightBottomLeft * (detail[corner + width + 1] - detail[corner + width - 1])
        + weightBottomRight * (detail[corner + width + 2] - detail[corner + width])) / 2;
      const gradientY = (weightTopLeft * (detail[corner + width] - detail[corner - width])
        + weightTopRight * (detail[corner + width + 1] - detail[corner - width + 1])
        + weightBottomLeft * (detail[corner + 2 * width] - detail[corner])
        + weightBottomRight * (detail[corner + 2 * width + 1] - detail[corner + 1])) / 2;
      const weight = (1 - ratio * ratio) ** 2;
      xx += weight * gradientX * gradientX;
      xy += weight * gradientX * gradientY;
      yy += weight * gradientY * gradientY;
      towardX -= weight * gradientX * difference;
      towardY -= weight * gradientY * difference;
    }
    // Solve the 2 × 2 system along its two eigenvectors, so that a direction
    // without detail can be left alone.
    const middle = (xx + yy) / 2;
    const spread = Math.hypot((xx - yy) / 2, xy);
    const strong = middle + spread;
    const weak = middle - spread;
    if (!(strong > 0)) break;
    const angle = Math.atan2(2 * xy, xx - yy) / 2;
    const strongX = Math.cos(angle);
    const strongY = Math.sin(angle);
    const alongStrong = (strongX * towardX + strongY * towardY) / strong;
    const alongWeak = weak > MINIMUM_GRADIENT_RATIO * strong
      ? (-strongY * towardX + strongX * towardY) / weak : 0;
    let deltaX = strongX * alongStrong - strongY * alongWeak;
    let deltaY = strongY * alongStrong + strongX * alongWeak;
    const length = Math.hypot(deltaX, deltaY);
    if (length > 1) { deltaX /= length; deltaY /= length; }
    shiftX += deltaX;
    shiftY += deltaY;
    if (Math.hypot(shiftX - startX, shiftY - startY) > MAXIMUM_REFINEMENT_PIXELS) {
      return { refusal: 'the image around it is too plain to tell where it went' };
    }
    if (length < REFINEMENT_TOLERANCE_PIXELS) break;
  }
  return { shift: [shiftX, shiftY] };
}
