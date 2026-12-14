// The coordinates layer draws and edits pixel-located annotations: points,
// lines, and polylines, distinguished by each item's `kind`. It is a view over
// a document layer: its `items` array IS that document layer's `items` array
// (same object identity), so it holds no copied geometry. See ARCHITECTURE.md
// ("Annotation-layer editing contract") for the methods the drawing tools rely
// on. A point is simply a `kind: 'point'` item with a single-element
// `vertices` array — there is no separate flat x/y representation — so the
// vertex/segment hit-testing and editing logic below is shared by all three
// kinds without a point-specific branch.
//
// A polyline is closed exactly when its last stored vertex is a literal
// duplicate of its first (see `isClosedPolyline` below) — there is no
// separate flag, and a line is never closed. Because closure is baked into
// the vertex list itself, the closing edge of a closed polyline is just an
// ordinary trailing segment in that list; nothing below needs to special-case
// wrapping the last vertex back to the first.

import { newId } from '../document.js';
import { Layer } from './layer.js';

// All sizes below are on-screen (stage CSS) pixels, constant regardless of
// zoom: marks are drawn and hit-tested in stage space (see draw()).
const POINT_RADIUS_SCREEN_PIXELS = 5;
const POINT_OUTLINE_WIDTH_SCREEN_PIXELS = 1.5;
const SELECTION_RING_GAP_SCREEN_PIXELS = 3;
const SELECTION_RING_WIDTH_SCREEN_PIXELS = 2;
const HOVER_RING_WIDTH_SCREEN_PIXELS = 1.5;

const STROKE_WIDTH_SCREEN_PIXELS = 2;
const VERTEX_HANDLE_SCREEN_PIXELS = 6;
const HIT_TOLERANCE_SCREEN_PIXELS = 8;
const LABEL_FONT_SCREEN_PIXELS = 12;

const FILL_ALPHA = 0.15;
// The opacity of items bound to other frames, unless the layer (or its
// plugin, or its saved document layer) says otherwise. See offFrameOpacity.
export const DEFAULT_OFF_FRAME_OPACITY = 0.25;
const HOVER_STROKE_MULTIPLIER = 1.75;
const ACTIVE_VERTEX_SIZE_MULTIPLIER = 1.4;

const FALLBACK_COLOR = '#4f9cf9';
const POINT_OUTLINE_COLOR = '#101014';
const LABEL_COLOR = '#e8e8ec';
const HANDLE_ACCENT_COLOR = '#ffffff';

export class CoordinatesLayer extends Layer {
  /**
   * @param {object} documentLayer  The `type: 'coordinates'` layer in the document.
   * @param {object} app  The Application instance — kept only to read
   *   `app.annotationDocument.integerCoordinateOffset` for snapLocalPoint.
   */
  constructor(documentLayer, app) {
    super({ id: documentLayer.id, type: 'coordinates', name: documentLayer.name });
    this.visible = documentLayer.visible;
    this.opacity = documentLayer.opacity;
    this.transform = { ...documentLayer.transform };
    this.documentLayer = documentLayer;
    // Same array objects as the document layer: this is a view, not a copy.
    // A document layer made before layers had their own classes gets an empty
    // list here, so the two stay one array.
    documentLayer.classes ??= [];
    this.items = documentLayer.items;
    this.classes = documentLayer.classes;
    // The class newly drawn items on this layer are labelled with, or null.
    // Choosing it is not an edit of the document, so it is not saved.
    this.activeClassId = null;
    this.app = app;
    // Whether items on this layer may hold fractional (x, y) values. When
    // false, every new or moved vertex snaps to whichever grid the document's
    // integer-coordinate convention names — this is a live per-layer toggle,
    // not an undoable command, and never locks (unlike that document setting).
    this.allowFractionalCoordinates = documentLayer.allowFractionalCoordinates ?? false;
    // The opacity of items bound to other frames, from 0 to 1, independent of
    // `opacity`, which is the current frame's (and frame-agnostic items').
    // An item at zero opacity is not drawn and cannot be clicked, hovered or
    // picked with s. A plugin may change the default before the document has
    // saved a value (the court keypoints plugin uses 0).
    this.offFrameOpacity = documentLayer.offFrameOpacity ?? DEFAULT_OFF_FRAME_OPACITY;
  }

  get isEditable() { return true; }

  /** The class entry with this id in this layer's classes, or null. */
  findClass(classId) {
    if (classId === null || classId === undefined) return null;
    return this.classes.find((entry) => entry.id === classId) ?? null;
  }

  /** The color an item of this class is drawn in. */
  colorForClass(classId) {
    return this.findClass(classId)?.color ?? FALLBACK_COLOR;
  }

  /** The class for newly drawn items, forgetting one that has been deleted. */
  get activeClass() {
    return this.findClass(this.activeClassId);
  }

  setOffFrameOpacity(opacity) {
    this.offFrameOpacity = Math.min(1, Math.max(0, opacity));
    this.dispatchEvent(new CustomEvent('layer-changed'));
  }

  /** An item's opacity: `opacity` on the current frame (or frame-agnostic),
      `offFrameOpacity` on any other. */
  opacityForItem(item, frame) {
    return item.frame === null || item.frame === frame ? this.opacity : this.offFrameOpacity;
  }

  /** Whether an item is drawn at all, i.e. its opacity is above zero. Items
      that aren't drawn are never hit-tested or picked. */
  isItemShown(item, frame) {
    return this.opacityForItem(item, frame) > 0;
  }

  /** Other frames' items may still show while the current frame's opacity is
      zero, so the viewer must not skip this layer on `opacity` alone. */
  get hasVisibleContent() {
    return this.opacity > 0 || this.offFrameOpacity > 0;
  }

  setAllowFractionalCoordinates(value) {
    this.allowFractionalCoordinates = value;
    this.dispatchEvent(new CustomEvent('layer-changed'));
  }

  /** Applies this layer's fractional-coordinate policy to a local point: pass
      it through unchanged when fractional coordinates are allowed, otherwise
      floor it (pixel top-left corner convention) or round it (pixel center
      convention), matching the document's integer-coordinate setting. Called
      both by every vertex-creating tool and internally by moveVertexTo /
      moveItemBy / commandInsertVertex, so no coordinate write can bypass it. */
  snapLocalPoint(point) {
    if (this.allowFractionalCoordinates) return point;
    const offset = this.app?.annotationDocument?.integerCoordinateOffset ?? 0;
    const roundFunction = offset === 0.5 ? Math.round : Math.floor;
    return { x: roundFunction(point.x), y: roundFunction(point.y) };
  }

  /* ---------- Drawing ---------- */

  // Every mark is drawn in stage pixels (renderState.drawInStagePixels), at a
  // position mapped from local coordinates by renderState.stageFromLocal. That
  // keeps points round, handles square and strokes even however the local
  // units are stretched on screen (an anamorphic video's pixels are not
  // square), and lets every size below be a plain on-screen pixel count.
  draw(context, renderState) {
    // Each item sets its own opacity (opacityForItem) rather than inheriting
    // the layer opacity the viewer put on the context.
    const baseAlpha = context.globalAlpha;
    renderState.drawInStagePixels(() => {
      for (const item of this.items) {
        if (item.vertices.length === 0 || !this.isItemShown(item, renderState.frame)) continue;
        const stageVertices = item.vertices.map(
          ([x, y]) => renderState.stageFromLocal({ x, y }));
        const itemAlpha = this.opacityForItem(item, renderState.frame);
        if (item.kind === 'point') this.#drawPoint(context, renderState, item, stageVertices[0], itemAlpha);
        else this.#drawPath(context, renderState, item, stageVertices, itemAlpha);
      }
    });
    context.globalAlpha = baseAlpha;
  }

  #drawPoint(context, renderState, item, { x, y }, itemAlpha) {
    const radius = POINT_RADIUS_SCREEN_PIXELS;
    const color = this.colorForClass(item.classId);

    context.globalAlpha = itemAlpha;

    context.beginPath();
    context.arc(x, y, radius, 0, Math.PI * 2);
    context.fillStyle = color;
    context.fill();
    context.lineWidth = POINT_OUTLINE_WIDTH_SCREEN_PIXELS;
    context.strokeStyle = POINT_OUTLINE_COLOR;
    context.stroke();

    const isSelected = matchesItem(renderState.selection, this.id, item.id);
    const isHovered = matchesItem(renderState.hover, this.id, item.id);
    if (isSelected) {
      context.beginPath();
      context.arc(x, y, radius + SELECTION_RING_GAP_SCREEN_PIXELS, 0, Math.PI * 2);
      context.lineWidth = SELECTION_RING_WIDTH_SCREEN_PIXELS;
      context.strokeStyle = '#ffffff';
      context.stroke();
    } else if (isHovered) {
      context.beginPath();
      context.arc(x, y, radius + SELECTION_RING_GAP_SCREEN_PIXELS, 0, Math.PI * 2);
      context.lineWidth = HOVER_RING_WIDTH_SCREEN_PIXELS;
      context.strokeStyle = 'rgba(255, 255, 255, 0.5)';
      context.stroke();
    }

    if (item.name) {
      context.font = `${LABEL_FONT_SCREEN_PIXELS}px system-ui, sans-serif`;
      context.textAlign = 'left';
      context.textBaseline = 'bottom';
      context.fillStyle = LABEL_COLOR;
      context.fillText(item.name, x + radius, y - radius);
    }
  }

  #drawPath(context, renderState, item, stageVertices, itemAlpha) {
    const strokeWidth = STROKE_WIDTH_SCREEN_PIXELS;
    const handleSize = VERTEX_HANDLE_SCREEN_PIXELS;
    const color = this.colorForClass(item.classId);
    const isSelected = matchesItem(renderState.selection, this.id, item.id);
    const isHovered = matchesItem(renderState.hover, this.id, item.id);

    context.save();
    context.lineJoin = 'round';
    context.lineCap = 'round';

    context.beginPath();
    context.moveTo(stageVertices[0].x, stageVertices[0].y);
    for (let index = 1; index < stageVertices.length; index++) {
      context.lineTo(stageVertices[index].x, stageVertices[index].y);
    }
    const closed = isClosedPolyline(item);
    if (closed) context.closePath();

    if (closed) {
      context.globalAlpha = itemAlpha * FILL_ALPHA;
      context.fillStyle = color;
      context.fill();
    }

    context.globalAlpha = itemAlpha;
    context.strokeStyle = color;
    context.lineWidth = isHovered ? strokeWidth * HOVER_STROKE_MULTIPLIER : strokeWidth;
    context.stroke();

    if (isSelected) {
      this.#drawVertexHandles(context, stageVertices, renderState, handleSize, strokeWidth, color, itemAlpha);
    }

    if (item.name) {
      context.globalAlpha = itemAlpha;
      context.fillStyle = color;
      context.font = `${LABEL_FONT_SCREEN_PIXELS}px system-ui, -apple-system, sans-serif`;
      context.textBaseline = 'bottom';
      context.fillText(item.name, stageVertices[0].x + handleSize, stageVertices[0].y - handleSize);
    }

    context.restore();
  }

  #drawVertexHandles(context, stageVertices, renderState, handleSize, strokeWidth, color, itemAlpha) {
    const activeVertexIndex = renderState.selection?.vertexIndex ?? null;
    context.globalAlpha = itemAlpha;
    context.lineWidth = strokeWidth * 0.75;
    for (let index = 0; index < stageVertices.length; index++) {
      const { x, y } = stageVertices[index];
      const isActive = index === activeVertexIndex;
      const size = isActive ? handleSize * ACTIVE_VERTEX_SIZE_MULTIPLIER : handleSize;
      // The active vertex inverts fill/stroke so it reads as distinct.
      context.fillStyle = isActive ? HANDLE_ACCENT_COLOR : color;
      context.strokeStyle = isActive ? color : HANDLE_ACCENT_COLOR;
      context.fillRect(x - size / 2, y - size / 2, size, size);
      context.strokeRect(x - size / 2, y - size / 2, size, size);
    }
  }

  contentBounds() {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const item of this.items) {
      for (const [x, y] of item.vertices) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
    if (minX === Infinity) return null;
    return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
  }

  /* ---------- Hit testing ---------- */

  /** renderState needs frame and stageFromLocal. Distances are measured on
      screen, not in local units, so the tolerance is the same number of
      pixels in every direction even where local units are not square. */
  hitTest(localPoint, renderState) {
    const tolerance = HIT_TOLERANCE_SCREEN_PIXELS;
    const stagePoint = renderState.stageFromLocal(localPoint);
    const stageVertex = ([x, y]) => renderState.stageFromLocal({ x, y });

    // Prefer current-frame items over off-frame ones, and within each group
    // prefer topmost-drawn (later items sit visually on top). Items that
    // aren't drawn at all can't be hit.
    const currentFrameItems = [];
    const offFrameItems = [];
    for (const item of this.items) {
      if (!this.isItemShown(item, renderState.frame)) continue;
      const onCurrentFrame = item.frame === null || item.frame === renderState.frame;
      (onCurrentFrame ? currentFrameItems : offFrameItems).push(item);
    }
    currentFrameItems.reverse();
    offFrameItems.reverse();
    const orderedItems = [...currentFrameItems, ...offFrameItems];

    // Priority (1): vertices, across all candidates.
    for (const item of orderedItems) {
      for (let index = 0; index < item.vertices.length; index++) {
        const { x, y } = stageVertex(item.vertices[index]);
        if (Math.hypot(stagePoint.x - x, stagePoint.y - y) <= tolerance) {
          return { itemId: item.id, part: 'vertex', vertexIndex: index };
        }
      }
    }

    // Priority (2): segments. Segment i connects vertex i to i + 1. A closed
    // polyline's closing edge is an ordinary trailing segment here, not a
    // wrap-around special case, since its last vertex already duplicates its
    // first. A point has no segments.
    for (const item of orderedItems) {
      const segmentCount = Math.max(0, item.vertices.length - 1);
      for (let segmentIndex = 0; segmentIndex < segmentCount; segmentIndex++) {
        const { x: ax, y: ay } = stageVertex(item.vertices[segmentIndex]);
        const { x: bx, y: by } = stageVertex(item.vertices[segmentIndex + 1]);
        if (distanceToSegment(stagePoint.x, stagePoint.y, ax, ay, bx, by) <= tolerance) {
          return { itemId: item.id, part: 'segment', vertexIndex: segmentIndex };
        }
      }
    }

    // Priority (3): closed polyline interiors only.
    for (const item of orderedItems) {
      if (!isClosedPolyline(item)) continue;
      if (pointInPolygon(localPoint.x, localPoint.y, item.vertices)) {
        return { itemId: item.id, part: 'body' };
      }
    }

    return null;
  }

  /* ---------- Editing contract ---------- */

  getItem(itemId) {
    return this.items.find((item) => item.id === itemId) ?? null;
  }

  snapshotItemGeometry(itemId) {
    const item = this.getItem(itemId);
    if (!item) return null;
    return { frame: item.frame, vertices: item.vertices.map((vertex) => [vertex[0], vertex[1]]) };
  }

  restoreItemGeometry(itemId, snapshot) {
    const item = this.getItem(itemId);
    if (!item || !snapshot) return;
    item.frame = snapshot.frame;
    item.vertices = snapshot.vertices.map((vertex) => [vertex[0], vertex[1]]);
  }

  moveItemBy(itemId, deltaLocal) {
    const item = this.getItem(itemId);
    if (!item) return;
    for (const vertex of item.vertices) {
      const snapped = this.snapLocalPoint({ x: vertex[0] + deltaLocal.x, y: vertex[1] + deltaLocal.y });
      vertex[0] = snapped.x;
      vertex[1] = snapped.y;
    }
  }

  moveVertexTo(itemId, vertexIndex, localPoint) {
    const item = this.getItem(itemId);
    if (!item || !item.vertices[vertexIndex]) return;
    // A closed polyline's last vertex is a literal duplicate of its first;
    // dragging vertex 0 must keep that duplicate in lockstep, or the shape
    // would silently spring open. (The duplicate itself is never draggable —
    // hit-testing always finds vertex 0 first, since they're coincident.)
    const wasClosed = vertexIndex === 0 && isClosedPolyline(item);
    const snapped = this.snapLocalPoint(localPoint);
    item.vertices[vertexIndex] = [snapped.x, snapped.y];
    if (wasClosed) item.vertices[item.vertices.length - 1] = [snapped.x, snapped.y];
  }

  /**
   * The ways to align just-pasted items with the image, one button each in the
   * box that appears above them (see js/alignment/align-after-paste.js), the
   * first being the default. Tracking mode offers the same ones. A choice is
   * { id, label, shortLabel, groups, groupsName }: each group moves as one, by
   * the shift of the image around its `region` (lists of positions joined by
   * straight lines), `groupsName` is what messages call them, and tracking
   * mode's switch shows `shortLabel` and knows a choice by its `id` from frame
   * to frame. A plugin layer may override this.
   */
  alignmentChoices(items) {
    // A closed polyline's last vertex is its first again and moves with it.
    const movableCount = (item) => item.vertices.length - (isClosedPolyline(item) ? 1 : 0);
    const groupOf = (item, vertexIndexes, path) => ({
      points: vertexIndexes.map((vertexIndex) => ({ itemId: item.id, vertexIndex })),
      region: [path.map(([x, y]) => [x, y])],
    });
    const indexesOf = (item) => Array.from({ length: movableCount(item) }, (_, index) => index);
    const whole = items.map((item) => groupOf(item, indexesOf(item), item.vertices));
    if (items.every((item) => item.kind === 'point')) {
      return [{ id: 'shape', label: 'Align', groups: whole, groupsName: 'points' }];
    }
    return [
      { id: 'shape', label: 'Align whole shape', shortLabel: 'Whole shape', groups: whole,
        groupsName: 'shapes' },
      {
        id: 'point',
        label: 'Align each point',
        shortLabel: 'Each point',
        groups: items.flatMap((item) => indexesOf(item).map(
          (vertexIndex) => groupOf(item, [vertexIndex], [item.vertices[vertexIndex]]))),
        groupsName: 'points',
      },
    ];
  }

  /**
   * What tracking mode (js/alignment/track.js) would follow from frame to
   * frame: the selected item. Returns null when there is nothing to track, or
   * { problem } with a sentence saying why it can't be, or a subject (see
   * ARCHITECTURE.md, "Tracking mode"). Copies share their original's
   * `trackId`, which is how a frame is known to have the annotation already,
   * also after the file is opened again. A plugin layer may override this;
   * `all` says whether Shift was held, for layers that can track several
   * annotations at once.
   */
  trackingSubject({ selection }) {
    const original = selection?.layerId === this.id ? this.getItem(selection.itemId) : null;
    if (!original) return null;
    if (original.frame === null) {
      return { problem: `That ${original.kind} is on every frame already, so there is nothing to track.` };
    }
    const trackId = original.trackId ?? newId();
    const belongs = (item) => item.id === original.id || item.trackId === trackId;
    const title = original.name || this.findClass(original.classId)?.name;
    return {
      name: title ? `${original.kind} “${title}”` : original.kind,
      parts: ['item'],
      framesWith: () => new Set(this.items.filter(belongs).map((item) => item.frame)),
      itemsOn: (part, frame) => {
        const item = this.items.find((candidate) => candidate.frame === frame && belongs(candidate));
        return item ? [item] : [];
      },
      identityOf: () => 'item',
      isLocked: () => false,
      commandAddCopies: ({ frame, copies }) => {
        const added = copies.map(({ item, vertices }) => ({
          id: newId(), frame, kind: item.kind, vertices, classId: item.classId, name: item.name,
          metadata: { ...item.metadata }, trackId,
        }));
        // The original gets its identifier with the first copy.
        const untagged = copies.map(({ item }) => item).filter((item) => item.trackId !== trackId);
        return {
          apply: () => {
            this.items.push(...added);
            for (const item of untagged) item.trackId = trackId;
          },
          revert: () => {
            for (const item of added) {
              const index = this.items.indexOf(item);
              if (index !== -1) this.items.splice(index, 1);
            }
            for (const item of untagged) delete item.trackId;
          },
        };
      },
      select: (frame) => {
        const item = this.items.find((candidate) => candidate.frame === frame && belongs(candidate));
        if (item) this.app.setSelection({ layerId: this.id, itemId: item.id, vertexIndex: null });
      },
    };
  }

  commandInsertVertex(itemId, segmentIndex, localPoint) {
    const item = this.getItem(itemId);
    if (!item) return null;
    const insertIndex = segmentIndex + 1;
    const snapped = this.snapLocalPoint(localPoint);
    const newVertex = [snapped.x, snapped.y];
    return {
      label: 'Insert vertex',
      apply: () => { item.vertices.splice(insertIndex, 0, newVertex); },
      revert: () => { item.vertices.splice(insertIndex, 1); },
    };
  }

  commandDeleteVertex(itemId, vertexIndex) {
    const item = this.getItem(itemId);
    if (!item || !item.vertices[vertexIndex]) return null;
    // A closed polyline needs at least 4 stored vertices (3 distinct corners
    // plus the closing duplicate) to remain a non-degenerate closed shape.
    const minimumVertexCount = item.kind === 'point' ? 1
      : isClosedPolyline(item) ? 4
      : 2;
    // Removing this vertex would leave too few to be a valid item, so delete
    // the whole item instead — as one undoable command that restores exactly.
    if (item.vertices.length - 1 < minimumVertexCount) {
      return this.commandDeleteItem(itemId);
    }
    const removedVertex = [item.vertices[vertexIndex][0], item.vertices[vertexIndex][1]];
    return {
      label: 'Delete vertex',
      apply: () => { item.vertices.splice(vertexIndex, 1); },
      revert: () => { item.vertices.splice(vertexIndex, 0, [removedVertex[0], removedVertex[1]]); },
    };
  }

  commandDeleteItem(itemId) {
    const item = this.getItem(itemId);
    if (!item) return null;
    const originalIndex = this.items.indexOf(item);
    return {
      label: item.kind === 'point' ? 'Delete point' : 'Delete shape',
      apply: () => {
        const index = this.items.indexOf(item);
        if (index !== -1) this.items.splice(index, 1);
      },
      revert: () => {
        this.items.splice(Math.min(originalIndex, this.items.length), 0, item);
      },
    };
  }
}

/* ---------- Module-level geometry helpers ---------- */

/** A polyline is closed exactly when its last stored vertex duplicates its
    first — there is no separate boolean or kind for it; a line is never
    closed. */
export function isClosedPolyline(item) {
  if (item.kind !== 'polyline' || item.vertices.length < 2) return false;
  const first = item.vertices[0];
  const last = item.vertices[item.vertices.length - 1];
  return first[0] === last[0] && first[1] === last[1];
}

function matchesItem(reference, layerId, itemId) {
  return Boolean(reference) && reference.layerId === layerId && reference.itemId === itemId;
}

function distanceToSegment(pointX, pointY, ax, ay, bx, by) {
  const deltaX = bx - ax;
  const deltaY = by - ay;
  const lengthSquared = deltaX * deltaX + deltaY * deltaY;
  if (lengthSquared === 0) return Math.hypot(pointX - ax, pointY - ay);
  let projection = ((pointX - ax) * deltaX + (pointY - ay) * deltaY) / lengthSquared;
  projection = Math.max(0, Math.min(1, projection));
  const closestX = ax + projection * deltaX;
  const closestY = ay + projection * deltaY;
  return Math.hypot(pointX - closestX, pointY - closestY);
}

function pointInPolygon(pointX, pointY, vertices) {
  let inside = false;
  for (let current = 0, previous = vertices.length - 1; current < vertices.length; previous = current++) {
    const [currentX, currentY] = vertices[current];
    const [previousX, previousY] = vertices[previous];
    const straddlesRay = (currentY > pointY) !== (previousY > pointY);
    if (straddlesRay) {
      const intersectionX = (previousX - currentX) * (pointY - currentY) / (previousY - currentY) + currentX;
      if (pointX < intersectionX) inside = !inside;
    }
  }
  return inside;
}
