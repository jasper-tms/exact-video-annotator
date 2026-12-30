// Copying and pasting annotations: Command/Control+C copies the selected
// point, line or polyline, and Command/Control+V pastes it at the same place on
// the current frame. Pasting onto another frame then offers to align it with
// the image (see alignment/align-after-paste.js).
//
// The copy lives in the page. A line of text describing it goes on the system
// clipboard, replacing what was there, so that whichever was copied last, this
// or a file elsewhere, is what gets pasted (see the paste listener in main.js).
// A plugin layer with a copy and paste of its own claims the keys first.

import { newId } from './document.js';
import { captureForAlignment, offerAlignment } from './alignment/align-after-paste.js';

// { kind, name, metadata, label, worldVertices, labelClass, capture,
// isOnSystemClipboard }, or null.
let copied = null;

/** Whether an annotation is copied but the system clipboard was not told, so
    what is on it may be older. */
export function isCopiedAnnotationOnlyInPage() {
  return copied !== null && !copied.isOnSystemClipboard;
}

/** Copy the selected annotation. Returns whether there was one. */
export function copySelectedAnnotation(app) {
  // Text selected on the page is what the user means to copy.
  if (!window.getSelection()?.isCollapsed) return false;
  const { selection } = app;
  const layer = selection && app.annotationLayers.find((candidate) => candidate.id === selection.layerId);
  const item = layer?.type === 'coordinates' ? layer.getItem(selection.itemId) : null;
  if (!item) return false;
  const capture = captureForAlignment(app, layer, item.vertices, item.frame);
  copied = {
    kind: item.kind,
    name: item.name,
    metadata: { ...item.metadata },
    labelClass: layer.findClass(item.classId),
    worldVertices: item.vertices.map(([x, y]) => app.worldFromLocal(layer, { x, y })),
    capture,
    isOnSystemClipboard: false,
  };
  const from = item.frame === null ? '' : ` from frame ${item.frame}`;
  const justCopied = copied;
  // Absent on an insecure (plain http) page, and the browser may refuse.
  navigator.clipboard?.writeText(`Video Examiner annotation: ${item.kind}${from}`)
    .then(() => { justCopied.isOnSystemClipboard = true; }, () => {});
  const warning = capture.problem && app.engine
    ? ` Aligning it after pasting won't be possible, because ${capture.problem}.` : '';
  app.showToast(`Copied the ${item.kind}${from}.${warning}`);
  return true;
}

/** Paste the copied annotation onto the current frame, as one undo step.
    Returns whether there was one. */
export function pasteCopiedAnnotation(app) {
  if (!copied) return false;
  const layer = app.targetLayerForType('coordinates');
  // The same class, or on another layer its class of that name, added if need be.
  const { labelClass } = copied;
  const existingClass = labelClass && (layer.findClass(labelClass.id)
    ?? layer.classes.find((entry) => entry.name === labelClass.name));
  const addedClass = labelClass && !existingClass ? { ...labelClass, id: newId() } : null;
  const item = {
    id: newId(),
    frame: app.newItemFrame,
    kind: copied.kind,
    vertices: copied.worldVertices.map((worldPoint) => {
      const point = layer.snapLocalPoint(app.localFromWorld(layer, worldPoint));
      return [point.x, point.y];
    }),
    classId: (existingClass ?? addedClass)?.id ?? null,
    name: copied.name,
    metadata: { ...copied.metadata },
  };
  const remove = (list, entry) => {
    const index = list.indexOf(entry);
    if (index !== -1) list.splice(index, 1);
  };
  app.undoHistory.execute({
    label: `Paste ${item.kind}`,
    apply: () => {
      if (addedClass) layer.classes.push(addedClass);
      layer.items.push(item);
    },
    revert: () => {
      remove(layer.items, item);
      if (addedClass) remove(layer.classes, addedClass);
    },
  });
  app.setSelection({ layerId: layer.id, itemId: item.id, vertexIndex: null });
  offerAlignment(app, { layer, capture: copied.capture, items: [item] });
  return true;
}
