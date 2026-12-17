// After an undo or redo, show what it changed: go to the frame of the
// annotation it affected, and select that annotation if it still exists.
//
// Which annotations a step affected is found by comparing every annotation
// layer's items just before the step with just after it, so this works for
// every kind of command, plugins' included, without commands saying what they
// touch. An item counts as affected when it appeared, disappeared, or changed
// in any way (geometry, frame, class, name, metadata).
//
// - The frame: each affected item covers its `frame` (a coordinates item), or
//   the frames from its `startFrame` to its `endFrame` (a frames-layer event),
//   both as they were before the step and as they are after it. So undoing
//   the end of a range stays on the frame where it ended. Frame-agnostic items
//   (frame null) cover none. The current frame is kept if any affected item
//   covers it, otherwise the nearest frame one covers is chosen. Playback is
//   paused first.
// - The selection: only when exactly one item was affected, it still exists,
//   and its layer is one whose items can be selected on the canvas. Otherwise
//   a selection left pointing at an item that is gone is cleared.
// - Steps that touch no item (adding a layer, editing classes) change nothing.
// - Steps that tracking mode navigates after itself (undoing or redoing one of
//   its copies, see js/alignment/track.js) are left to it.

/**
 * @param {object} app
 * @param {{ isNavigatedElsewhere: function(object): boolean,
 *            beforeGoingToFrame: function(number) }} options
 *   isNavigatedElsewhere(command) is true for commands whose undo and redo
 *   another module already navigates after. beforeGoingToFrame(frame) is
 *   called just before going to another frame (tracking mode uses it to leave
 *   that frame as it is).
 */
export function initializeUndoNavigation(app, {
  isNavigatedElsewhere = () => false,
  beforeGoingToFrame = () => {},
} = {}) {
  let itemsBefore = null;

  app.undoHistory.addEventListener('history-changing', () => {
    itemsBefore = describeItems(app);
  });

  app.undoHistory.addEventListener('history-changed', ({ detail: { action, command } }) => {
    if (action !== 'undo' && action !== 'redo') return;
    const before = itemsBefore;
    itemsBefore = null;
    if (!before || isNavigatedElsewhere(command)) return;
    const after = describeItems(app);
    const affected = affectedItems(before, after);
    if (affected.length === 0) return;
    goToAffectedFrame(app, affected, beforeGoingToFrame);
    selectAffectedItem(app, affected);
  });
}

/** layer id + item id → { layerId, itemId, span, signature } for every item
    of every annotation layer. */
function describeItems(app) {
  const descriptions = new Map();
  for (const layer of app.annotationLayers) {
    for (const item of layer.items ?? []) {
      descriptions.set(`${layer.id}\n${item.id}`, {
        layerId: layer.id,
        itemId: item.id,
        span: frameSpanOfItem(item),
        signature: JSON.stringify(item),
      });
    }
  }
  return descriptions;
}

/** The frames an item covers, [first, last], or null for a frame-agnostic
    item. An event still being marked (endFrame null) covers its start. */
function frameSpanOfItem(item) {
  if (Number.isInteger(item.frame)) return [item.frame, item.frame];
  if (Number.isInteger(item.startFrame)) {
    const end = Number.isInteger(item.endFrame) ? item.endFrame : item.startFrame;
    return [Math.min(item.startFrame, end), Math.max(item.startFrame, end)];
  }
  return null;
}

/** The items that appeared, disappeared or changed: { layerId, itemId,
    existsAfter, spans }, spans being the frames it covered before the step
    and covers after it. */
function affectedItems(before, after) {
  const affected = [];
  for (const [key, description] of after) {
    const old = before.get(key);
    if (old?.signature === description.signature) continue;
    affected.push({ layerId: description.layerId, itemId: description.itemId, existsAfter: true,
                    spans: [old?.span, description.span].filter(Boolean) });
  }
  for (const [key, description] of before) {
    if (after.has(key)) continue;
    affected.push({ layerId: description.layerId, itemId: description.itemId, existsAfter: false,
                    spans: [description.span].filter(Boolean) });
  }
  return affected;
}

function goToAffectedFrame(app, affected, beforeGoingToFrame) {
  const spans = affected.flatMap(({ spans }) => spans);
  if (spans.length === 0 || !app.engine) return;
  const current = app.currentFrame;
  if (spans.some(([first, last]) => first <= current && current <= last)) return;
  // The nearest end of a span; on a tie, the earlier frame.
  const nearest = spans.flat().reduce((best, frame) => {
    const distance = Math.abs(frame - current);
    const bestDistance = Math.abs(best - current);
    return distance < bestDistance || (distance === bestDistance && frame < best) ? frame : best;
  });
  if (app.isPlaying) app.pausePlayback();
  beforeGoingToFrame(nearest);
  app.seekToFrame(nearest);
}

function selectAffectedItem(app, affected) {
  const only = affected.length === 1 ? affected[0] : null;
  const layer = only?.existsAfter
    ? app.annotationLayers.find((candidate) => candidate.id === only.layerId)
    : null;
  const item = layer?.isEditable ? layer.getItem?.(only.itemId) : null;
  if (item) {
    const selection = app.selection;
    const keepsVertex = selection?.layerId === layer.id && selection.itemId === item.id
      && selection.vertexIndex !== null && selection.vertexIndex < (item.vertices?.length ?? 0);
    app.setSelection({ layerId: layer.id, itemId: item.id,
                       vertexIndex: keepsVertex ? selection.vertexIndex : null });
    return;
  }
  const selection = app.selection;
  if (!selection) return;
  const selectedLayer = app.annotationLayers.find((candidate) => candidate.id === selection.layerId);
  if (!selectedLayer?.getItem?.(selection.itemId)) app.setSelection(null);
}
