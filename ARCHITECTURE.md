# exact-video-annotator — architecture

A browser-only, napari-style layered annotation app for video and images, built
on [exact-video-engine.js](https://github.com/jasper-tms/exact-video-engine.js).
Multiple layers share one canvas: media layers (video, image) and annotation
layers (Coordinates — points/lines/polylines, Segmentation, Frames — temporal
events), each with visibility, opacity, z-order, and a scale/offset transform.
Several videos can be open at once, each as its own layer with its own engine —
one is the primary, the rest follow it (see "Multiple videos" under "Video
pipeline"). No server, no build step: plain ES modules served statically.

## Coding conventions (binding for all contributors)

- **No abbreviations** in identifiers, comments, or user-facing text.
  `context`, not `ctx`; `deltaX`, not `dx`; `numberOfFrames`, not `numFrames`
  (the engine's own `numFrames` member is external API and is used as-is at the
  call site, but never propagate the style). Universally understood terms
  (`id`, `min`, `max`, `JSON`) are fine.
- Plain ES modules, no framework, no build step. Modern browser baseline
  (same as WebCodecs-era browsers; no transpilation).
- **The integer frame index is the source of truth** for anything temporal.
  Never compute a frame as `time × frameRate`; the engine owns the mapping
  (`currentFrame`, `currentFrameFloat`, `seekToFrame`, `frameAtTime`).
- Annotation geometry is stored in **layer-local coordinates**, which for the
  default untransformed layers equal **upright source-video pixels**. Frame
  indices + source pixels make every annotation resolution- and
  layout-independent (the movim-website convention).
- All mutations of the annotation document go through `UndoHistory.execute`
  with a command object — never mutate document items directly from UI code.
- DOM that holds user focus (text inputs) must never be re-rendered while the
  user might be typing in it (rebuild lists item-wise, not `innerHTML` wipes).

## Coordinate spaces

```
layer-local  --layer.transform-->  world  --viewer.viewTransform-->  stage CSS pixels
```

- **layer-local**: the space annotation geometry is stored in. For a video
  layer, local space is the upright source video's pixel grid — its *stored*
  pixels, even when the video is anamorphic (see "Pixel shape" below).
- **world**: the shared canvas space. `layer.transform = { scale, offsetX,
  offsetY }` maps local → world (`world = local × scale + offset`). Default is
  identity, so by default world equals the primary video's pixel space.
- **stage**: the on-screen canvas. `viewer.viewTransform = { scale, offsetX,
  offsetY }` together with `viewer.pixelAspectRatio` maps world → stage CSS
  pixels and implements zoom + pan: `stageX = worldX × scale ×
  pixelAspectRatio + offsetX`, `stageY = worldY × scale + offsetY`. The canvas
  backing store is stage CSS size × `devicePixelRatio`.

When a layer's `draw(context, renderState)` runs, the canvas transform is
already composed so the layer draws in **local coordinates**. That transform
stretches horizontally whenever world units are not square, which is right for
pictures (the media layers) and wrong for marks meant to keep a fixed
on-screen shape (points, vertex handles, strokes, labels). Those are drawn in
stage pixels instead: map each position with `renderState.stageFromLocal(point)`,
then draw inside `renderState.drawInStagePixels(callback)`, where sizes are
plain screen pixels. A path built in local coordinates *before* that call keeps
its geometry, so stroking it inside gives an even line width (the pixel grid
and the empty-video outline do this). Hit-testing measures in stage pixels the
same way, so a tolerance is the same distance in every direction.
`renderState.pixelsPerLocalUnit` is the scale of the narrower-drawn axis, for
decisions like "is a source pixel big enough to see" (smoothing, the pixel
grid's fade-in).

### Pixel shape (anamorphic media)

An anamorphic video stores pixels meant to be shown non-square. HandBrake's
automatic anamorphic output does this, for example storing 1472 × 1080 pixels
that are each 0.544 as wide as tall. The engine reports `videoWidth` /
`videoHeight` in stored pixels on both tiers, plus `pixelAspectRatio`. Layer-local
coordinates, and so every annotation and export, stay in stored pixels. They
name real pixels of the file, the ones Python or ffmpeg decode.

World units are those stored pixels. `reconcileWorldPixelShape` in `main.js`
runs on every change to the loaded media and sets `viewer.pixelAspectRatio`:
- **Every loaded media layer shares one pixel shape**: world units are shown at
  that shape. An anamorphic video looks as intended, and the pixel grid
  outlines its real, non-square pixels.
- **Loaded media disagree** (two videos of different shapes, or an anamorphic
  video next to an image): no single grid shows them all correctly. The viewer
  falls back to square world units, each medium drawn at its stored pixel
  counts, and a warning toast says some videos will appear stretched. It warns
  only when media arrive or change shape, not on every later change while the
  disagreement lasts.

Images always count as square. Image formats can carry a pixel shape (PNG
`pHYs`, JPEG JFIF density), but browsers ignore it and so does the annotator.
The engine is created with `applyPixelAspectRatio: false`, so its canvas holds
the stored shape at one stored pixel per canvas pixel. The viewer applies the
shape, once, for every layer alike.

## Modules and contracts

### `js/viewer.js` — exports `class Viewer extends EventTarget`

Owns the stage `<canvas>`, the view transform, the layer list, and pointer
routing. Does not know about the document or tools' semantics.

```js
const viewer = new Viewer(stageCanvas);
viewer.layers;                       // Array<Layer>, index 0 = bottom
viewer.addLayer(layer); viewer.removeLayer(layer);
viewer.moveLayerToIndex(layer, index);
viewer.viewTransform;                // { scale, offsetX, offsetY }
viewer.pixelAspectRatio;             // width ÷ height of a world unit on screen
viewer.setPixelAspectRatio(value);   // keeps the stage-center world point fixed
viewer.stageFromWorldPoint(point); viewer.worldFromStagePoint(point);
viewer.stageTransformForLayer(layer); // { scaleX, scaleY, offsetX, offsetY }
viewer.worldFromPointerEvent(event); // → {x, y} world coordinates
viewer.zoomAtStagePoint(factor, stagePoint);
viewer.panByStagePixels(deltaX, deltaY);
viewer.fitToContent();               // frame the union of layer contentBounds()
viewer.requestRender();              // mark dirty; actual paint on next tick
viewer.renderIfNeeded(renderState);  // called from the main animation loop
viewer.setOverlayPainter(fn|null);   // fn(context, renderState) drawn above all
                                     // layers in WORLD coordinates (for tools)
// Events dispatched: 'view-changed' (after zoom/pan)
```

Zoom/pan interaction lives in the viewer (wheel or pinch to zoom about the
cursor, middle-drag to pan) so it works in every tool. When **no tool is
selected** (clicking the active tool button — or pressing its hotkey — while it
is already active toggles it off), a left-drag pans as well, via
`viewer.beginPanFromPointerEvent(event)`. Space is exclusively play/pause. All
other pointer events are forwarded to the active tool by `main.js`.

There is **no separate select tool**: the pan, point, line and polyline tools
hit-test their target layer on pointer-down, so pressing an existing annotation of
**any** kind **selects** it and dragging **moves** it (the whole item, or the
grabbed vertex) — no tool is blind to another kind's annotations. A press that
newly selects an item only starts moving it once held for 300 ms (the item
then catches up to the pointer), so a quick, slightly wobbly click can't move
an annotation by accident; an already-selected item moves at once. This shared
behavior lives in `js/tools/annotation-dragging.js`. A click on empty space
instead **deselects** (with every tool, and with no tool); if it turns into a
drag instead, it **pans** the view regardless of which tool is active. Starting a brand-new annotation always
takes a **double-click** — on empty space, or on an annotation of a different
kind than the active tool. A double-click on a same-kind annotation is a no-op
(it was already selected by the two preceding pointer-downs), except
double-clicking a **segment** (not a vertex) of a same-kind line/polyline,
which inserts a vertex there — this one interaction stays kind-specific.
Escape on an in-progress line/polyline commits whatever has been placed so far
as an open shape rather than discarding it (falling back to discarding only
when there are too few vertices to be a valid shape at all).

### `js/layers/layer.js` — exports `class Layer extends EventTarget`

```js
layer.id; layer.type;                // 'video' | 'image' | 'coordinates' | 'segmentation' | 'frames'
layer.isMedia;                       // true for video + image (both extend MediaLayer);
                                     // insertion, paint order, opacity, the "already
                                     // loaded" prompt all key off this, not on type
layer.name; layer.visible; layer.opacity;   // opacity 0..1
layer.transform;                     // { scale, offsetX, offsetY } local → world
layer.draw(context, renderState) {}  // context already in local coordinates
layer.contentBounds();               // {x, y, width, height} in local coords, or null
layer.hitTest(localPoint, renderState); // annotation layers only, see below
// Setters dispatch 'layer-changed' on the layer; Viewer re-renders on it.
```

`renderState` (assembled by `main.js` each paint):

```js
{
  frame,               // integer current frame (engine.currentFrame)
  frameFloat,          // engine.currentFrameFloat, for interpolated drawing
  // Filled in per layer by the viewer (see "Coordinate spaces"):
  pixelsPerLocalUnit,  // on-screen pixels per local unit, narrower-drawn axis
  stageFromLocal,      // (point) → stage CSS pixels, for THIS layer
  drawInStagePixels,   // (callback) → runs it with the context in stage pixels
  devicePixelRatio,
  selection,           // { layerId, itemId, vertexIndex } or null
  hover,               // same shape as selection, or null
  document,            // the AnnotationDocument (for class colors etc.)
}
```

### Annotation-layer editing contract

The Coordinates layer implements `hitTest` plus generic editing methods so the
shared drag-editing helpers (`js/tools/annotation-dragging.js`) work without
knowing item internals (Segmentation and Frames are non-spatial stubs and
implement neither):

```js
layer.hitTest(localPoint, renderState)
  // → { itemId, part: 'body' | 'vertex' | 'segment', vertexIndex } | null
  // part 'vertex': vertexIndex names the vertex (a point item's one vertex is
  //   always 0).
  // part 'segment' (lines/polylines only): vertexIndex names the segment —
  //   segment i connects vertex i to vertex i + 1. A closed polyline's closing
  //   edge is an ordinary trailing segment here, not a wrap-around special
  //   case — see "Polylines: open vs. closed" below. A point item has no
  //   segments.
  // Handle sizes are screen-constant: distances are measured between
  //   renderState.stageFromLocal(...) positions, against a tolerance in
  //   screen pixels, so it is equal in every direction even when local units
  //   are not square on screen.
layer.getItem(itemId);               // live item object (read-only use)
layer.items;                         // the backing array from the document

// Direct-mutation methods, used by the drag helpers for live drag PREVIEW only
// (they bypass undo on purpose; the drag is committed once, on pointer up,
// via a snapshot command):
layer.snapshotItemGeometry(itemId);            // → opaque deep copy
layer.restoreItemGeometry(itemId, snapshot);   // set geometry from a snapshot
layer.moveItemBy(itemId, deltaLocal);          // translate the whole item
layer.moveVertexTo(itemId, vertexIndex, localPoint);  // moving vertex 0 of a
                                                 // closed polyline also moves
                                                 // its closing duplicate

// Command-returning methods (caller passes the result to undoHistory.execute):
layer.commandInsertVertex(itemId, segmentIndex, localPoint);  // lines/polylines only
layer.commandDeleteVertex(itemId, vertexIndex);  // deleting below the minimum
                                                 // vertex count (1 point, 2
                                                 // line/open polyline, 4 closed
                                                 // polyline) deletes the whole
                                                 // item instead
layer.commandDeleteItem(itemId);

// How just-pasted items can be aligned with the image (see "Copy, paste and
// align" below); a plugin layer may override it:
layer.alignmentChoices(items);

// What tracking mode would follow from frame to frame (see "Tracking mode"):
layer.trackingSubject({ selection, all });
```

### Copy, paste and align

`js/annotation-clipboard.js` copies the selected point, line or polyline
(`Cmd/Ctrl+C`) and pastes it at the same place on the current frame
(`Cmd/Ctrl+V`), with its class, name and metadata. The copy lives in the page.
`main.js` offers these keys to plugins first, so a plugin layer can have its
own copy and paste.

Whatever was copied last is pasted. Copying an annotation also writes a line of
text to the system clipboard, so a file or web address found there by the
`paste` listener in `js/main.js` must be newer than the annotation. If that
write was refused, the annotation wins while media is open. A pasted address
(`js/media-address.js`) is streamed when its server answers range requests and
downloaded whole otherwise; either way the site must allow cross-origin reads.

After a paste onto another frame, `offerAlignment`
(`js/alignment/align-after-paste.js`) floats **one** box above what was pasted,
with a button for each way to align it with the image, in case the camera moved
slightly. `Ctrl+A` presses the first. The box closes after 5 seconds (a circle
counts down), but not while the pointer is over it, when the circle turns into
a red cross that closes it. It also closes when the frame changes or the pasted
items go away. Aligning is an undo step of its own.

The buttons come from `layer.alignmentChoices(items)`, the first one the
default:

```js
[{
  id: 'point',                   // how tracking mode knows the choice again
  label: 'Align each point',
  shortLabel: 'Each point',      // for tracking mode's switch
  groupsName: 'points',          // what messages call the groups
  groups: [{                     // each group moves as one
    points: [{ itemId, vertexIndex }],   // what moves
    region: [[[x, y], …], …],    // what image to follow: lists of positions
  }],                            // joined by straight lines (layer-local)
}]
```

A point offers "Align"; a line or polyline "Align whole shape" and "Align each
point". Only the frame on screen can be read, so `captureForAlignment` keeps
the image around an annotation when it is **copied**. Copying an annotation of
another frame than the one on screen, or while playing, still works, but then
pasting it offers no box.

`js/alignment/find-shift.js` does the comparison, over the image within 30
pixels of the group's region: it tries every whole-pixel shift up to 10 pixels
along x and y, then refines the best to a fraction of a pixel. Pixels that
changed a lot all count the same, so a player stepping in front doesn't pull
the match. A poor match, or one hardly better than another, is refused and the
group stays put. A layer without fractional coordinates moves by the nearest
whole pixels. Like the line fitter's math, it has no DOM and no app.

### Tracking mode

While tracking mode is on (`t`, or the tool rail's button under ∞), every frame
the user stops on that lacks the tracked annotation gets a copy of it, moved
along with the image (`js/alignment/track.js`; the bar at the top of the canvas
is `js/ui/tracking-bar.js`). The copy and its alignment are one undo step.

- A frame is dealt with once, when its picture is on screen: not while playing
  or while the scrubber is held. `app.stepFrame` asks `deferStep` first, so a
  held arrow key is slowed down rather than skipping frames.
- A copy starts from the last frame visited that has the annotation. Deleting a
  copy therefore brings back the one before it, and that frame gets no other
  copy while tracking is on. Undoing a copy is different: it goes back to the
  frame the copy was made from and selects the annotation there (redoing goes
  forward again), and the copy's frame gets it again when visited again.
  `js/undo-navigation.js`, which shows what every other undo and redo changed,
  leaves these steps alone (see the undo history below). A frame that undo or
  redo goes to gets no copy until it is visited again, so redo still works. The
  two are told apart by the `action` of the undo history's `history-changed`
  event.
- The image is compared with the last frame on which the user placed or
  corrected the annotation (so errors don't add up), then with the previous
  frame. "Corrected" means that it is not where tracking put it. Between
  neighboring frames, the search starts where the motion so far would take it.
- When several pieces are aligned separately, those without a match, or that
  moved unlike the others, go along with the others.
- Without a match, the copy stays where the annotation was and tracking pauses
  until the user corrects it, or accepts it (`t`).

What is tracked comes from `layer.trackingSubject({ selection, all })` (`all`
when Shift is held), which returns null, `{ problem: 'A sentence.' }`, or:

```js
{
  name,                       // for the bar: 'line “net”', 'court #2'
  parts: ['item'],            // what a frame can have or lack separately
  framesWith(part),           // → Set of the frames that have it
  itemsOn(part, frame),       // → the items to copy, [] when the frame lacks it
  identityOf(item),           // → text naming the same item on every frame
  isLocked(frame),            // → whether the frame must be left as it is
  commandAddCopies({ frame, sourceFrame, copies }),   // → { apply, revert };
                              //   copies: [{ item, vertices }]
  select(frame),              // select the copy, ready for correcting
}
```

The ways to align come from `alignmentChoices`. The base layer tracks the
selected item, and gives it and its copies a common `trackId`.

### Polylines: open vs. closed

A polyline (`kind: 'polyline'`) is closed **exactly when its last stored vertex
is a literal duplicate of its first** — `isClosedPolyline(item)` in
`js/layers/coordinates-layer.js` is the sole source of truth; there is no
separate flag, and a line is never closed. The polyline tool
(`js/tools/polyline-tool.js`) appends that duplicate only when the shape is
closed by clicking back on its first vertex; finishing any other way (Enter,
double-click, or the line tool's fixed two-vertex cap) always leaves the shape
open. Because closure lives entirely in the vertex list, the closing edge is
just an ordinary trailing segment — rendering, hit-testing, and vertex
insertion need no separate "wrap to vertex 0" case. Dragging vertex 0 of a
closed polyline moves its closing duplicate along with it (`moveVertexTo`);
the duplicate itself is never independently draggable, since hit-testing
always finds vertex 0 first when the two coincide.

A finished drag is committed with a generic snapshot command: `apply()`
restores the after-snapshot, `revert()` the before-snapshot.

On top of this contract, a layer may implement the optional annotation-logic
hooks under "Plugins" below, which let it adjust geometry as it is drawn or
dragged. Layers without them are untouched by that machinery.

Annotation layers are **views over the document**: their `items` array IS the
corresponding document layer's `items` array (same object identity). They hold
no copied state. Every annotation layer class has the constructor signature
`new SegmentationLayer(documentLayer)` (likewise Frames): it copies `id`,
`name`, `visible`, `opacity`, and `transform` from the document layer into the
base-class fields, keeps `this.documentLayer = documentLayer`, and sets
`this.items = documentLayer.items`. `main.js` writes base-field changes (from
the layer panel) back into the document layer whenever the view layer
dispatches `'layer-changed'`. `CoordinatesLayer` additionally takes the
`Application` instance as a second constructor argument (`new
CoordinatesLayer(documentLayer, app)`) — kept only so `snapLocalPoint` can read
the document's integer-coordinate convention; the other constructors ignore
a second argument if passed one.

Frame binding for drawing: a coordinates layer has two independent opacities,
both in the layer panel. Items whose `frame` equals `renderState.frame` (and
frame-agnostic ones) draw at the layer's `opacity`, "opacity (on current
frame)"; items of other frames draw at `offFrameOpacity`, "opacity (on other
frames)" — 25% by default (the movim-website "off-frame" convention), so
nearby context stays visible. Any item at zero opacity is skipped entirely:
not drawn, not hit-tested (so not clickable or hoverable), and not picked by
`s`. Since other frames' items can show while `opacity` is 0, the viewer asks
a layer's `hasVisibleContent` rather than testing `opacity` to decide whether
to draw it. A
**frame-agnostic** item (`frame === null`) applies across every frame and so
always draws (and hit-tests) at full strength. The tool rail's anchored/agnostic
mode toggle (`app.annotationMode`, `app.newItemFrame`) decides which kind the
point/line/polyline tools create; it never alters existing items. Segmentation
and Frames layers have no spatial drawing (their `draw` is a no-op).

### `js/document.js` — the annotation document

```js
createEmptyDocument() → AnnotationDocument
documentToJson(annotationDocument) → plain object (stable, versioned)
documentFromJson(jsonObject) → AnnotationDocument (validates; reads version 1
                                                    by copying its document-wide
                                                    classes and event types into
                                                    the layers — see below)
newId() → unique string id
autosaveKey(videoInformation) → string      // keyed by video name + size
saveAutosave(key, annotationDocument) → whether it saved; loadAutosave(key); clearAutosave(key)
                                            // (the Save button's storage; the
                                            // names predate manual saving)
```

Document shape (also the export JSON, `format: "exact-video-annotator"`,
`version: 2`):

```js
{
  // A terse prose note (constant, written on export) stating the conventions a
  // reader with only the file cannot recover from the data: the [x, y] axis
  // order and 0-based `frame` indexing. Regenerated on every export from
  // DOCUMENT_CONVENTIONS, so it never drifts; ignored on read.
  conventions: "Vertices are [x, y] pixels …",
  video: { name, numberOfFrames, frameRate, frameIndexIsExact,
           durationSeconds, width, height },      // provenance, written on export
  // Whether an integer (x, y) names a pixel's top-left corner (0, the
  // default) or its center (0.5); consulted by the media layers' draw()
  // (video and image).
  integerCoordinateOffset: 0 | 0.5,
  layers: [
    { id, type: 'coordinates', name, visible, opacity, transform,
      allowFractionalCoordinates, offFrameOpacity,
      plugin: { id: 'line-fitter', options: { … } },   // optional, see "Plugins"
      classes: [ { id, name, color } ],          // this layer's labels; items'
                                                 // classId refers to these
      items: [ { id, frame, kind: 'point' | 'line' | 'polyline',
                 vertices: [[x, y], ...], classId, name, metadata,
                 trackId } ] },
      // trackId: only on items that tracking mode copied between frames, the
      //   same on all of them; not shown to the user, and not copied by a paste
      // frame: integer (anchored to that frame) or null (frame-agnostic —
      //        applies across every frame; drawn full-strength on all frames)
      // a point item's vertices array always has exactly one [x, y] pair
      // a polyline item is closed iff its last vertex duplicates its first —
      //   see "Polylines: open vs. closed" above; a line item never is
      // allowFractionalCoordinates: when false (the default), every new or
      //   moved vertex snaps per integerCoordinateOffset (floor for 0, round
      //   for 0.5) — see CoordinatesLayer.snapLocalPoint. A live per-layer
      //   toggle, never locked, freely mixed with fractional annotations.
      // offFrameOpacity: 0–1, the opacity of items bound to other frames,
      //   independent of opacity, which on this layer type is the current
      //   frame's (default 0.25, or the plugin's default when absent from
      //   the file). Items at 0 are neither drawn nor hit-testable, nor
      //   picked by s.
    { id, type: 'segmentation', name, visible, opacity, transform, items: [] },
      // stub: pixel-wise segmentation is not implemented yet, so items is
      // always empty — nothing produces or parses items for this type
    { id, type: 'frames', name,
      eventTypes: [ { id, name, kind: 'point' | 'range', color,
                      addHotkey, removeHotkey } ],   // this layer's event types;
                                                     // hotkeys are single
                                                     // characters, case-sensitive
                                                     // (may be null)
      items: [ { id, eventTypeId, startFrame, endFrame, metadata } ] },
      // point events: endFrame === startFrame
      // an in-progress range has endFrame === null (never exported)
  ],
}
```

Each layer has its own label registry, so a class or event type id only needs
to be unique within its layer, and the same name may mean different things on
two layers. Version 1 files had one document-wide `classes` and `eventTypes`
list instead; reading one copies them into the layers (the only layer of its
type gets the whole list; with several, each gets the entries its items use,
or the whole list if it uses none).

`classId` and `name` on items are both optional (`null`). `metadata` is an
item's own key-value pairs, all text (`{ key: text }`, `{}` when missing; a
number or true/false in a file is read as its text): plugins keep structured
labels there (the court plugin's `{ keypoint: '+-', court: '2' }`), and people
can view and edit them in the annotations table (click the metadata box for an
editor with a key box and a value box per entry; click an item's class or an
event's type to change it). Colors are CSS color
strings. A new document starts with one Coordinates layer and one Frames
layer (Segmentation is opt-in from the ＋ menu, since it's not usable yet).

A layer's optional `plugin` field names the plugin the layer belongs to and
carries that plugin's settings. Its items stay ordinary items of the layer's
`type`, so a build without that plugin still reads the file (it says so, opens
the layer plain, and keeps the field on re-export).

### `js/undo.js` — exports `class UndoHistory extends EventTarget`

```js
undoHistory.execute(command);   // applies and pushes
undoHistory.undo(); undoHistory.redo();
undoHistory.canUndo; undoHistory.canRedo;
// command: { label, apply(), revert() } — apply/revert must be exact inverses
//          and are also responsible for dispatching nothing; UndoHistory
//          dispatches 'history-changed' after any operation.
```

`main.js` listens for `'history-changed'` and re-renders (marking unsaved changes).
Just before an undo or redo changes anything, `'history-changing'` is
dispatched with the same `{ action, command }` detail.

`js/undo-navigation.js` uses the two to show what an undo or redo changed. It
compares every annotation layer's items before and after (so commands, plugins'
included, never say what they touch). The affected items are those that
appeared, disappeared or changed in any way. Each covers its `frame`, or an
event's frames from `startFrame` to `endFrame`, as before the step and as
after it (so undoing the end of a range stays where the range ended). If an
affected item covers the frame on screen, the frame stays; otherwise it goes
to the nearest frame one covers, pausing playback first. It selects the item
only when exactly one was affected, it still exists, and its layer
`isEditable`; otherwise it clears a selection left on an item that is gone.
Steps that touch no item change nothing, and so does `execute`. Undoing or
redoing a tracking copy is left to tracking mode (`tracking.followsHistory`,
see "Tracking mode"), and a frame gone to while tracking is left as it is
(`tracking.leaveFrameAlone`), as a new step there would end redo.

### `js/tools/…` — tool objects

A tool is a plain object registered in `main.js`'s `toolRegistry`:

```js
{
  id: 'point', name: 'Add points', hotkey: 'o', cursor: 'crosshair',
  activate(app) {}, deactivate(app) {},
  onPointerDown(app, worldPoint, event) {},   // worldPoint: {x, y} world coords
  onPointerMove(app, worldPoint, event) {},
  onPointerUp(app, worldPoint, event) {},
  onKeyDown(app, event) → boolean,            // true if handled
  drawOverlay(context, renderState) {},       // world coordinates, above layers
}
```

Tools convert world → layer-local via `app.localFromWorld(layer, worldPoint)`.
Tools mutate only through `app.undoHistory.execute(...)`.

### `js/main.js` — the `app` object (passed to tools and UI initializers)

```js
app.viewer;
app.engine;                          // the PRIMARY video's engine — null before
                                     // any video loads; everything transport-
                                     // and frame-related reads this alias
app.primaryVideoLayer;               // the VideoLayer whose engine that is
app.videoLayers;                     // every open video's layer, stack order
app.visibleVideoLayers;              // those actually contributing pixels (visible
                                     // && opacity > 0); playback-mode selection
                                     // reads this so a hidden video does no work
app.synchronizeFollowerVideos();     // seek followers to match the primary
app.setVideoLinkMode(videoLayer, mode);        // 'frame-index' | 'timestamp';
                                     // converts the offset so the current
                                     // alignment is preserved
app.setVideoTemporalOffset(videoLayer, value); // frames or seconds, per mode
app.closeVideoLayer(layerId);        // destroy engine + host, remove layer;
                                     // closing the primary promotes the next
                                     // video (not undoable)
app.imageLayers;                     // every open still-image layer, stack order
app.mediaLayers;                     // videos + images (anything drawing a picture)
app.mediaInformation;                // provenance anchor: videoInformation, else
                                     // the bottom image's info; keys autosave and
                                     // fills the export's `video` field
app.closeImageLayer(layerId);        // remove an image layer, free its bitmap
app.closeMediaLayer(layerId);        // close media of either kind (dispatches)
app.annotationDocument; app.undoHistory;
app.activeLayer;                     // the annotation layer new items go into
app.selection;                       // { layerId, itemId, vertexIndex } | null
app.setSelection(selectionOrNull);
app.setActiveTool(toolId);           // toolId null clears the tool (drag pans);
                                     // pressing the active tool's hotkey (or
                                     // clicking its button) clears it too
app.activeTool;
app.deleteSelection();               // delete selected vertex/item; Delete key
app.localFromWorld(layer, worldPoint); app.worldFromLocal(layer, localPoint);
app.seekToFrame(frameIndex);         // clamps, delegates to engine
app.currentFrame;                    // engine.currentFrame or 0
app.syncedPaintedFrame;              // last frame actually PAINTED during synced
                                     // playback; render overlays off this, not
                                     // currentFrame, which runs ahead under load
app.showToast(message, { kind, sticky, action, dismissOnMediaLoad } = {});
                                     // kind: 'info' | 'warning' | 'error';
                                     // action: { label, onSelect } adds a
                                     // button (and makes the toast sticky);
                                     // dismissOnMediaLoad: for media that could
                                     // not be opened, dismisses the toast once
                                     // any new media loads
app.dismissMediaLoadFailureToasts(); // called by each successful media load
app.markDocumentChanged();           // dispatches 'document-changed', flags
                                     // unsaved changes (hasUnsavedChanges)
app.saveAnnotationsInBrowser();      // the Save button
app.clearAnnotations();              // the Clear button: every item, undoable
app.hover;                           // set by tools while hovering an existing
                                     // annotation; same shape as selection
app.togglePlayback(); app.stepFrame(delta);
app.startPlayback(); app.pausePlayback();      // unified play/pause: a single
                                     // engine's own play()/pause(), or the
                                     // app-driven synchronized loop when it applies
app.isPlaying;                       // playhead advancing either way (read this,
                                     // not engine.paused — a synced play leaves
                                     // every engine's own paused flag true)
app.isSyncedPlaying;                 // the synchronized loop is running
app.shouldUseSyncedPlayback();       // >=1 VISIBLE follower (primary shown OR
                                     // hidden), primary + visible followers all
                                     // WebCodecs; else the single-video fast path
app.reconcilePlaybackMode();         // mid-play, switch solo<->synced in place if
                                     // a visibility/opacity change (or add/remove)
                                     // changed which mode fits; no-op when paused
app.annotationLayers;                // view layers of type coordinates/segmentation/frames
app.setActiveLayer(layerId);
app.addAnnotationLayer(type, { pluginId });  // undoable; returns the new view
                                     // layer (a plugin's, with a pluginId)
app.removeAnnotationLayer(layerId);  // undoable
app.findAnnotationLayerForType(type);// active layer if it matches, else first
                                     // of that type, else null (never creates
                                     // — safe on every pointer move)
app.targetLayerForType(type);        // same, but creates a layer if none exists
app.synchronizeDocumentLayerOrder(); // document layer order ← viewer stack
                                     // order (after tabs are dragged)
app.addKeyHandler(handler);          // handler(event) → true if handled; runs
                                     // after tool onKeyDown (event-hotkeys)
app.isTypingTarget(event);           // true when focus is in a text input
app.videoInformation;                // the PRIMARY video's facts: { name,
                                     // sizeBytes, numberOfFrames, ... } | null;
                                     // rebuilt on every index event, so its
                                     // counts follow a growing index (each
                                     // VideoLayer holds its own copy)
// app extends EventTarget; events: 'document-changed', 'frame-changed',
// 'selection-changed', 'layers-changed', 'tool-changed', 'video-loaded',
// 'playback-changed', 'index-changed', 'annotation-dragged' (each live step
// of a drag, before the drop commits it and reports 'document-changed';
// detail: { layerId, itemId })
```

UI modules export `initialize<Thing>(app, containerElement)` and subscribe to
app events; they never poll.

### UI modules

- `js/ui/transport.js` — play/pause, ±1 frame step, frame-unit scrubber,
  numeric frame input, frame/time readout, exactness indicator
  (`engine.frameIndexIsExact === false` shows a visible warning chip), and the
  growing-index displays described under "Video pipeline" below.
  Keyboard: Space play/pause; `ArrowLeft`/`,` and `ArrowRight`/`.` step.
- `js/ui/layer-tabs.js` — the layer tab bar under the canvas (leftmost tab =
  bottom of the stack): click to select, double-click to rename, drag a tab
  sideways to re-order the stack; each tab carries an eye icon (right of the
  name and type badge) toggling visibility; ＋ adds an annotation layer — its
  menu's second page, **Plugins ›**, adds a plugin layer — and ✕ deletes the
  selected one (confirming when it holds annotations). A video layer's ✕
  closes that video instead (via `app.closeVideoLayer`; confirming only when
  closing the primary would re-key existing annotations to the next video's
  frames), and an image layer's ✕ closes the image (`app.closeImageLayer`, no
  confirmation — an image holds no annotations). When several videos are open,
  the primary's tab carries a small clock icon. A plugin layer's badge
  names its plugin rather than its storage type.
- `js/ui/layer-detail.js` — settings for the selected layer, in titled
  sections with one setting per line (label left, control right): its name
  (editable in place) and type badge; Display (opacity — on a coordinates
  layer, this frame's and other frames') and Position (scale/offset), both
  omitted for a frames layer, whose events never draw; Drawing (fractional
  coordinates) on a coordinates layer; Playback sync on a follower video
  ("follow the primary by" frame index or timestamp, plus the offset in frames
  or seconds; the primary's says it is the primary); File facts for a video
  (its own engine's, not necessarily the primary's) or image, with the
  engine tier and codec folded under "Technical details"; and a plugin's own
  settings, built by the plugin.
- `js/ui/annotations-table.js` — the selected layer's items, with columns for
  its type (kind, class, coordinates, frame for a coordinates layer; event
  type and frames for a frames layer); hidden for layers that hold no
  annotations; sortable; click a row to select + jump to its frame; per-row
  delete. Scrolled out of view, it waits for a pause in the changes before
  rebuilding its rows.
- `js/ui/annotation-context-menu.js` — right-clicking an annotation of another
  frame on the canvas (the first hit across the visible coordinates layers,
  the active one first) opens a tiny menu: "Go to frame" (seek, pausing
  playback, and select it) and "Delete" (`layer.commandDeleteItem`, undoable).
  Anything else right-clicked opens nothing. It closes on Escape, a press
  outside it, the wheel, and any frame or document change.
- `js/ui/class-manager.js` — edit the selected layer's label registry: a
  coordinates layer's `classes` (and pick `layer.activeClassId`, the class
  newly drawn items on that layer get — UI state, not saved) or a frames
  layer's `eventTypes` (name, color, kind, hotkeys, warning when a key is
  bound twice); hidden for other layers.
- `js/ui/help-modal.js` — the Help window (toolbar button or `?`): every hotkey
  by purpose, in `HOTKEY_GROUPS`, then the `hotkeys` listed by each plugin
  that a layer belongs to, and a link to the plugin guide. Keep it in step
  with the keyboard map below; keys pressed in it stay in it.
- `js/ui/toasts.js` — transient notifications; `initializeToasts` wires
  `app.showToast`.
- `js/ui/pill-slider.js` — `createPillSlider`, the shared control for
  choosing one of a few short options: a rounded track with a thumb that
  slides under the chosen one. Used by Settings' multiple-choice rows and the
  second-media question box; can be locked, so a click explains why instead
  of changing the value.
- `js/tools/event-hotkeys.js` — global key handling for event types
  (add/remove keys, range start/stop semantics from
  simple-html-tools/video-annotator: first press starts a range at the current
  frame, second press ends it; point events are single-press; remove key
  deletes the event overlapping the current frame). Every frames layer's keys
  are live at once, each recording into its own layer; when layers bind the
  same key, the selected layer wins, then the topmost.

## Plugins

(For people writing their own plugin, the guide is the
`building-video-examiner-plugins` skill in `agent-skills/`, published as the
wiki's "Building plugins" page by `publish-plugin-guide-to-wiki.sh`, which the
links in Settings and the Help window open. This section is the internal reference.)

A plugin is an annotation layer type with extra annotation logic baked in. It
is added from the tab bar's ＋ menu under **Plugins ›**, appears as its own
tab, and contributes its own settings to the layer detail panel. Plugins either
ship with the app (the line fitter) or are loaded from a URL (see "Loading
plugins from a URL" below).

A plugin does **not** invent a storage format: it reuses one of the built-in
annotation layer types, so its annotations are ordinary items of that layer's
type in the document and in the export. Only the layer says which plugin made
it.

`js/plugins/registry.js` holds the descriptors (built-ins at startup, loaded
plugins as they arrive through `registerPlugin`, announced by a
`plugin-registered` event on `pluginRegistryEvents`):

```js
{
  id, name, description,
  layerType: 'coordinates' | 'segmentation' | 'frames',   // storage, and what tools target
  preferredToolId,                             // selected when a layer is added
  hotkeys: [{ keys: [['Shift', 'T']], description }],   // optional: listed in the Help window while
                                               // a layer of the plugin's exists
  createViewLayer(documentLayer, app) → Layer,  // documentLayer.plugin = {id, url?, options}
  buildSettings(app, layer) → HTMLElement,      // shown in the layer detail panel
}
```

The layer it builds is a normal annotation layer (usually a subclass of one)
that may implement any of these **optional annotation-logic hooks**. The
drawing tools and the drag helpers call them when they exist, so a layer
without them behaves exactly as before:

```js
layer.plugin;                                    // the descriptor, or absent
layer.options;                                   // the plugin's settings
layer.shouldFinishAfterVertex(vertices, kind);   // → true ends the shape now
layer.afterVertexPlaced(app, vertices, kind);    // may move the in-progress
                                                 // vertices (layer-local)
layer.beforeShapeCommitted(app, vertices, kind); // last word before the item
                                                 // becomes an undo command
layer.afterItemDragged(app, itemId);             // runs inside the drag's own
                                                 // command, so both undo as one
layer.refitItem(app, itemId);                    // → true if geometry changed;
                                                 // used by `r` and the panel
layer.handleCanvasDoubleClick(app, worldPoint, event); // → true claims a
                                                 // double-click with the point
                                                 // tool (which otherwise adds a
                                                 // new unnamed point)
layer.handleCanvasClick(app, worldPoint, event); // a single click on empty
                                                 // canvas, with any tool, after
                                                 // the tool's own handling
```

Keyboard: `app.addKeyHandler(handler)` registers a handler that returns
true to claim a key. Handlers see keys the app itself leaves alone, Command/
Control shortcuts other than undo and redo (those they don't claim stay the
browser's), and Shift+arrows when nothing is selected to nudge.

### Loading plugins from a URL

A plugin outside the app is a folder holding a manifest and an ES module
(`js/plugins/plugin-loader.js`):

```js
// plugin.json
{ "manifestVersion": 1, "id": "…", "name": "…", "version": "…",
  "entry": "./index.js", "hostApiVersion": 1 }
// index.js
export default function createPlugin(host) { return descriptor; }
```

The entry's default export is a factory that receives the **host API** and
returns a descriptor of the shape above. A plugin gets everything from the app
through `host` rather than importing the app's files, so it does not depend on
their layout; its own imports are of its own sibling files, resolved against
its folder URL:

```js
host.hostApiVersion;                // 1; a manifest naming another is refused
host.baseUrl;                       // the plugin folder, for loading its assets
host.app;                           // the Application
host.layers;                        // { Layer, CoordinatesLayer, SegmentationLayer, FramesLayer }
host.newId();                       // a fresh item/class id
host.ui.createFloatingWindow(options); // see "Floating windows"
```

Where plugins load from:

- **The installed list** (Settings → Plugins, synced to the account; see
  "Accounts and preference sync"): every URL in it loads at startup and when it
  is added. Typing a URL there is the user's consent to run it.
- **`?plugin=<folder URL>`** (repeatable) loads one for this visit only, after a
  confirmation (a link must not run code unasked); confirmed URLs are
  remembered in `localStorage` so the question is asked once per URL. A
  plugin from a link wins over one with the same id from the installed list,
  whichever finishes loading first (`registerPlugin`'s `fromLink`), and a
  message names both folders, so a link can try out a local copy of an
  installed plugin.
- **Private GitHub repositories**: canonical
  `https://plugins.examine.video/gh/…` folder URLs (added through Settings →
  "Add from private GitHub repository…", which connects; while connected,
  every opening of Settings lists the shared repositories, fetched with the
  stored token and no popup, each with a dropdown of its plugins at its top
  level or one folder down, greying out those already in the list; see the
  `github-app-integration-for-private-plugin-access` skill) are fetched through
  a fresh session-token URL, and Settings shows them as their github.com
  folder. The session lasts 7 days. Without a live one (never connected here,
  expired, or refused with HTTP 401) they fail with a
  `GitHubConnectionNeededError`, which is not reported as an error: once
  per visit a small box (`js/ui/github-reconnect-prompt.js`) offers a "Reconnect
  GitHub" button (a popup needs a click, so the app cannot reconnect on its
  own). Reconnecting there, or from the banner in Settings, fires
  `plugin-sources-changed`, which retries them and closes the box.

Any other URL is fetched as is, so its host must send CORS headers allowing
this app's origin. A layer made by a loaded plugin records the plugin's folder
in `plugin.url`, and the browser remembers each plugin's name and folder by id
(`rememberedPluginName`, `rememberedPluginUrl`), so messages can name a plugin
that cannot be fetched. Opening a document (`app.openDocument`: Import, or a
restore from the browser) whose layers need a plugin that is not loaded first
waits for plugins still loading, then shows the missing-plugins box
(`js/ui/missing-plugins-prompt.js`), which offers the next step that can bring
the plugin in: reconnect GitHub, log in (the plugins list comes with the
account), add the plugin the document names, or open Settings. Cancelling at
any point opens those layers as plain layers of their storage type, with a
warning naming the plugin. Layers opened before their plugin finished loading
are rebuilt as the plugin's when it arrives.

### Aligning after a plugin's own paste

A coordinates-layer plugin gets the app's copy, paste and align box as they
are, and can override `alignmentChoices(items)`. One with its own copy and paste
(the court keypoints plugin) uses `host.alignment`:
`capture(layer, positions, frame)` when copying, whose result goes into
`offer({ layer, capture, items, choices })` after pasting (see "Copy, paste and
align"). `capture.problem` says why aligning won't be possible, or is null.
For tracking mode, a plugin whose annotations are more than single items
overrides `trackingSubject` (see "Tracking mode").

### Floating windows

`createFloatingWindow(app, { title, content, aspectRatio, designWidth,
worldRect, onWorldRectChanged })` (`js/ui/floating-window.js`) floats a panel
over the canvas for a plugin's own interface. It is anchored in **world
coordinates**, like an annotation: its top-left corner is a world point and its
width a world length, so panning moves it with the footage and zooming scales
it (the whole window, title bar included, is laid out at a fixed design size
and scaled as one). Dragging the title bar moves it; dragging the grip in its
bottom-right corner resizes it with the aspect ratio locked and the top-left
corner fixed, keeping the grabbed spot under the pointer. Wheel
and pinch over it zoom the canvas as usual. It returns
`{ element, worldRect, setVisible, setTitle, destroy }`, and calls
`onWorldRectChanged(worldRect)` after each move or resize so the plugin can
save the placement (e.g. in its layer options).

`js/plugins/refit.js` wraps `refitItem` in an undo command;
`js/plugins/frame-pixels.js` is the shared way to read the pixels of the frame
on screen (a luminance patch of the engine's display element, plus
layer-local ↔ video-pixel conversions), for plugins whose logic looks at the
image. With several videos open it reads the **frontmost visible** video layer —
the picture actually in front of the user — using that same layer for both the
pixels and the coordinate conversions. Its sampler honors the coordinate convention the video layer draws
with: **integers sit at pixel corners** (pixel `k` spans `[k, k + 1)`, its
center is `k + 0.5`), so a fit lands where the feature is *drawn* — the border
between two pixel rows is an exact integer, the center of a pixel-aligned
stripe a half-integer. An index-as-position sampler would put every fit half a
pixel off on screen while looking correct in its own coordinates.

### The line fitter (`js/plugins/line-fitter/`)

A coordinates layer that snaps what you draw onto the structure under it. Drop two
points near an edge and the line locks onto the edge; the fit runs the moment a
vertex is dropped (the line tool is always done at two points, per its fixed
vertex cap — see "Polylines: open vs. closed"), after a drag when "re-fit after
dragging" is on, and on demand with `r`.

- **Points move perpendicular to their own segment only**, so the drawn length
  is preserved to within a fraction of a pixel however far they travel.
- A vertex that already belongs to a fitted segment may only **slide along**
  that segment when the next one is fitted, so extending a polyline cannot drag
  an earlier segment off the edge it found. A closed polyline's closing segment
  — the last real corner back to the duplicate that marks it closed — is
  therefore fitted last, after every other segment, with that duplicate synced
  back onto the real first vertex once it lands (`fitClosingSegment` in
  `fit-line.js`).
- Both modes score a placement from its **perpendicular profile**: the mean
  luminance at each distance out from the candidate line, averaged along its
  length. Averaging along the line first is what makes a faint edge that runs
  the length of the line beat a strong one that merely crosses it.
- **Lock to edge** differentiates that profile at the line with a Gaussian
  derivative, normalized so the score reads as the height of the step the line
  sits on.
- **Lock to stripe center** compares a band of the profile centered on the line
  against the flanks just outside it, over every stripe half-width in range
  (1–20 px wide by default), minus half of any difference BETWEEN the two
  flanks — being centered means the same background on both sides, and that
  penalty exactly cancels the score's one imposter (a band parked beside the
  stripe with the whole stripe caught in one flank), which the descent would
  otherwise settle into. The winning half-width is a real measurement of the
  stripe, which is what the panel reports.
- **Both scores must peak, not plateau** — this is the whole reason they are
  shaped this way. A two-tap difference `|I(p+1) − I(p−1)|` scores *identically*
  anywhere within a tap-spacing of an edge, and a line-versus-two-probes score
  is flat right across the middle of a stripe once the probes clear it. Under a
  flat score the search stops wherever it entered the flat region, so the fit
  lands near the feature but never on it, differently every time. Both
  replacements have a single maximum, at the edge and at the stripe's center
  respectively; `test/line-fitter-test.mjs` pins that down by fitting a hard
  step and a one-pixel stripe from ten starting offsets and two tilts and
  requiring every one to land in the same place.
- **The search is a local descent, not a sweep, in both modes.** From exactly
  where the points were dropped, the placement walks uphill in score — each
  endpoint nudged along its allowed direction, alone and together — moving
  only while a neighboring placement strictly improves, with the step halving
  from 0.5 px down to 0.01 px. It settles into the NEAREST local optimum and
  can never cross a valley to a stronger feature further away, which is the
  point: a faint edge under the line always beats a bold one a few pixels off.
  Travel is deliberately unbounded — while every step keeps improving, the
  line is still riding one continuous feature and may follow it as far as it
  goes (a wide soft edge pulls a line in from many pixels away). What bounds
  the fit instead is capture: the score only feels a feature within the
  profile's reach (about ±2 px in edge mode, the widest stripe plus its
  flanks in stripe mode), so a line placed further off than that from
  anything at all visibly stays put rather than leaping. Exact ties go to
  leaving the points where the user put them, so a flat image moves nothing.
  Fitted coordinates within 0.01 px of a half-integer are rounded to it
  (edges live on pixel borders, stripe centers on pixel centers).
- Pixels are read one bounded patch at a time: the layer reads the shape's
  bounding box plus the profile's reach and a few pixels of travel headroom,
  and a fit that ends pressed against the patch border (where clamped pixels
  read as flat) is simply re-run against a fresh patch read around where it
  got to, until it stops moving.

`js/plugins/line-fitter/fit-line.js` is pure math over a `sampleLuminance(x, y)`
function, with no DOM and no app — which is what lets `test/line-fitter-test.mjs`
drive it with synthetic edges and stripes.

## Keyboard map (global, suppressed while typing in inputs)

| Key | Action |
| --- | --- |
| `Space` | play/pause |
| `ArrowLeft` / `,` , `ArrowRight` / `.` | step one frame |
| `[` , `]` | jump to the previous / next frame with an annotation (on the selected annotation layer, else on any), wrapping around past the last or first |
| `Shift`+arrows | nudge the selected point, vertex or shape by one pixel (`Shift`+`Alt`+arrows: a tenth, where the layer allows fractional coordinates) |
| `1`–`9` | activate the Nth tool-rail button from the top (currently: `1` pan, `2` point, `3` line, `4` polyline) |
| `0` | slide the details panel up over the canvas, or back down (same button, bottom of the tool rail); reopening returns it to where it was when last closed this way |
| `v` | toggle the selected layer's visibility |
| `a` | toggle frame-agnostic mode for new annotations |
| `f` | fit the view to the content |
| `r` | re-fit the selected annotation (plugin layers that fit; see "Plugins") |
| `s` | select the vertex (point, or line/polyline corner) nearest the cursor on the active coordinates layer, as if clicked — only when it is within 60 screen pixels and less than half as far as the next-nearest vertex, else deselect. The current frame's vertices are searched first; other frames' are searched only when none of the current frame's is within 60 pixels. Vertices at zero opacity or outside the visible canvas are ignored. An event type or plugin bound to `s` takes precedence |
| `Delete`/`Backspace` | delete selected item (or selected vertex) — works in any tool |
| `Escape` | commit an in-progress line/polyline as an open shape (or cancel outright if too few vertices), else stop tracking mode, else clear the selection |
| `Cmd/Ctrl+Z`, `Shift+Cmd/Ctrl+Z` | undo, redo — each goes to the frame of what it changed and selects it (`js/undo-navigation.js`) |
| `Cmd/Ctrl+C`, `Cmd/Ctrl+V` | copy the selected point, line or polyline, and paste it onto the current frame (unless the active plugin layer has its own copy and paste) |
| `Cmd/Ctrl+V` | paste whatever was copied last: an annotation (above), a file (from the file manager, or an image copied from a web page), or the web address of a video or image. Files open exactly as dropping them would |
| `Ctrl+A` | after a paste, while the align box is up: align in the first way it offers |
| `t` | turn tracking mode on (for the selected annotation) and off, or accept the annotation as it is while tracking is paused; `Shift`+`t` tracks everything the layer can track at once (every court, in the court plugin). An event type or plugin bound to `t` takes precedence |
| `?` | open the Help window, which lists these keys for users (`js/ui/help-modal.js`). An event type or plugin bound to `?` takes precedence |
| event-type hotkeys | user-defined, case-sensitive |

Tool number keys are assigned by position, not written statically per tool —
see the `toolHotkeys` map built in `main.js` from `#tool-rail button[data-tool]`
order. Only the first 9 tool-rail buttons get one; `0` is reserved for the
sliding panel toggle regardless of how many tools exist. A tool hotkey (or
button click) for the tool that is already active does not deselect it back to
pan — every tool pans on its own now (an empty-space drag always pans), so
there is nothing useful to fall back to — it just **blinks** the button
briefly instead, acknowledging the press.

## Video pipeline

The engine is loaded from pinned jsDelivr script tags (mp4box first), exactly
as its README prescribes. Each `VideoLayer` owns one engine and hosts that
engine's canvas + `<video>` element inside its own hidden, correctly sized
container (a per-video `<div>` created inside `#video-host`; the engine sizes
its canvas backing store from its parent), and its `draw` paints
`engine.displayElement` onto the stage — identical code for both engine tiers,
rotation already applied. The main animation loop calls `engine.update(now)`
on every open engine every tick and repaints while playing or when anything is
dirty (including any engine's `presentedFrame` changing — a follower's seek
landing must reach the canvas too).

Large files work lazily end to end: `File`/`Blob` sources are read by byte
range on demand (the engine's `FileRangeReader`), the container index is a few
range reads for MP4, and decode memory is byte-budgeted around the playhead.

A fatal mid-stream decode error (see engine README) rebuilds that one video
with `createBestEngine(source, { prefer: 'native' })` at the same playhead and
swaps the new engine into the existing layer (`videoLayer.replaceEngine`) —
except when the error carries `detail.incomplete`, which is an index that
stopped early rather than a dead decoder. Those frames keep playing and the
native tier would only re-scan the same container, so that case only warns.

A fatal error carrying `detail.sourceUnavailable` means the engine can no
longer read the source at all: a local file moved, renamed, deleted, or changed
on disk after it was opened, or a URL that stopped answering. Rebuilding on the
same source would fail again, so the app shows a sticky error instead. For a
file, the toast offers "Choose file…": a browser cannot follow a `File` to its
new name, so the user picks it again. The chosen file then gets a fresh engine
swapped into the same layer at the same frame (`relinkVideoLayer`), keeping the
layer's tab, transform and link settings.

### Media layers: video and image share a base

A **video layer and an image layer are two kinds of `MediaLayer`**
(`js/layers/media-layer.js`, extending `Layer`), and that shared base is what
lets the app treat them identically wherever the behavior is really about "a
picture on the stage" rather than "a clip with a timeline". `MediaLayer` owns
`mediaSource` (the File/Blob/URL), `mediaInformation` (`{name, sizeBytes,
width, height, …}` — the same shape both kinds report, so autosave keys, the
export's `video` field, and the layer-detail panel read it uniformly), the
`contentBounds()` derived from abstract `sourceWidth`/`sourceHeight`, and the
`drawSource(...)` helper carrying the two conventions both draws share (the
`document.integerCoordinateOffset` shift and the zoom-aware smoothing
threshold). The base marks itself `isMedia` — the rest of the app keys
insertion, paint precedence, opacity, and the "already loaded" prompt off that,
not off a specific `type`.

`VideoLayer` (`js/layers/video-layer.js`) adds everything timeline: the engine,
the offscreen host, and the primary/follower relationship. `ImageLayer`
(`js/layers/image-layer.js`) adds almost nothing — one decoded `ImageBitmap`,
drawn on **every** frame (it ignores `renderState.frame`), so an image opened
beside a video stays on screen wherever the scrubber sits and an image opened
alone needs no timeline. Formats are whatever the browser decodes natively via
`createImageBitmap` — PNG, JPEG, WebP, GIF, BMP (`isImageFile` in `main.js`
routes them; TIFF is deliberately excluded, as no browser decodes it without a
JavaScript decoder). An *animated* GIF is not an image layer at all:
`mediaKindOf` asks the engine's `isAnimatedGif` and opens a GIF with more than
one frame as a video, which the engine indexes and decodes frame-exactly like
any other clip. The bitmap is held fully in memory rather than read lazily
— images are small next to the byte-range videos. Neither media kind is
hit-tested, edited, or written into the annotation document; the user re-opens
the file the way they re-open a video.

The **one asymmetry** is the timeline: only a video has frames and an engine, so
only a video can be the primary or a follower. An image is never either. This is
why `primaryVideoLayer` and the whole "Multiple videos" machinery below stay
video-specific even though stacking, precedence, and opacity generalize.

**Image-only mode** (an image open, no video) has no engine, so `app.engine` is
null, `app.currentFrame` is 0, and the transport bar shows a disabled "Frame 0"
— the null-engine guards on `seekToFrame` / `stepFrame` / `togglePlayback` were
already in place. Annotations still work: frame-agnostic ones are frame-less,
anchored ones bind to frame 0. Saving in the browser and export provenance follow
`app.mediaInformation`, which falls back from the primary video to the
bottom-most image, so a lone image's annotations persist across a refresh and
its file name is recorded in the export. `offerAutosaveRestore` seeds the
document from whichever media is opened *first* and never restores over
annotations already on screen, so opening a video beside an annotated image does
not clobber it.

### Stacking, precedence, and opacity (all media)

Everything in this subsection is keyed off `isMedia`, so it applies to videos
and images alike; a video's *timeline* role is the next subsection.

A newly dropped or opened piece of media (`loadMediaIntoWorkspace`, dispatching
to `loadVideoSource` / `loadImageSource`) usually becomes a new layer stacked
directly above the topmost media already open (`mediaInsertionIndex` — media sit
together beneath the annotation layers). Re-dropping an already-open clip opens
another layer of it — two copies at different temporal offsets is a legitimate
way to compare moments of one clip.

The exception is the **"How to load a second image/video" setting** (Settings
modal, where its choices are New layer, Replace layer and Ask; a global
`localStorage` preference — `js/second-media-preference.js`), which governs the
one case where a single piece of media is already open and another is loaded:
`'prompt'` (default) asks each time via a small dialog
(`js/ui/second-media-prompt.js`, whose question names the kind already open —
"A video/image is already loaded" — with an optional "save my choice"),
`'replace'` swaps out the current media, and `'new-layer'` stacks it. With
nothing open the drop is simply the first media; with two or more already open
it always makes a new layer, regardless of the setting (there is no single one
to replace). Replace closes the outgoing media of **either** kind
(`app.closeMediaLayer`) before the newcomer joins, and works across kinds (an
image can replace a video and vice versa). The annotation document is left
untouched by a replace.

Media added as a **new layer** loads at 75% opacity so the media beneath show
through it, and the first time a companion joins (exactly two media now) the one
already open drops from a full 100% to 75% too (`dimJoiningMediaLayer`; a layer
already at some other opacity is left as the user set it; a third-or-later layer
only dims itself). The first media of the workspace stays at 100% and fits the
view; a replace's incoming media loads as that first media.

**Media layers paint in reverse stack order** (`viewer.renderIfNeeded`): the
leftmost media tab paints last among the media, so it sits on *top* of the
others rather than beneath them, and dragging a media tab leftmost brings it to
the front. Only the media reverse; every non-media (annotation) layer keeps its
position, so annotation layers still draw over all footage. This is the one
place a layer's paint depth differs from its stack index — for media alone,
leftmost is topmost, the opposite of the leftmost-is-bottom rule the tabs
otherwise follow. Because tab order *is* paint order, the leftmost video is by
definition the frontmost video.

### Multiple videos: one primary, seek-following followers

The timeline is video-only. Among the open videos one is the **primary**, and
the rest are followers seeked to match it; images take no part in this.

- **One video is the primary** (`app.primaryVideoLayer`): the **leftmost video
  layer** (bottom of the stack, `videoLayers[0]`). Its engine drives the
  transport bar, `app.currentFrame`, `renderState.frame`, annotation frame
  indices, and the autosave key — `app.engine` is an alias for it, so
  everything that predates multiple videos keeps meaning what it always meant.
  Dragging a different video's tab to the far left promotes it
  (`app.reconcilePrimaryWithLayerOrder`, called after every reorder), and
  closing the primary promotes the next remaining video — either way annotation
  frame numbers then mean THAT video's frames. A reorder promotion changes
  nothing but link offsets: the old primary becomes a follower in the promoted
  video's mode with its offset negated (the exact inverse, so relative timing
  holds), and any further followers have the promoted offset subtracted out, so
  every video's alignment is preserved across the switch.
- **Other videos are followers**, seeked to the frame matching the primary
  per their link settings (`videoLayer.linkMode`, `videoLayer.temporalOffset`
  — session-only state, never written into the document):
  - `'timestamp'` (the default): follower frame = `frameAtTime(primary time +
    offset in seconds)`, through the follower engine's own frame↔time table —
    never an assumed frame rate. Right for independent recordings of the same
    scene at different frame rates.
  - `'frame-index'`: follower frame = primary frame + offset in frames. Right
    when the files correspond frame for frame regardless of what their
    timestamps claim — trigger-synchronized camera rigs, processed renditions
    of the same clip.
  When the shared timeline asks a follower for a position it has no frame for —
  **before its first frame**, **past its last**, or inside a **leading empty
  edit's void** — the follower is marked `inVoid` and its layer paints no
  picture, only a thin grey outline of where the video sits, so the videos
  beneath show through while the follower's presence stays visible
  (`app.applyFollowerTarget`, `VideoLayer.draw`). Past-the-end is a composition
  fact the app owns (the engine has no past-the-end, clamping `currentTime` to
  `[0, duration]`); a leading empty edit is one the engine knows, reporting
  `currentFrame` −1, which the app probes by time since `frameAtTime` clamps up
  into the void and cannot reveal it. So `inVoid`, set by the app, is the one
  source of truth across all three, not the engine's −1 alone. The void's edges
  carry a **half-frame tolerance** (half the follower's average frame duration):
  a target within half a frame of the first or last frame rounds to that frame —
  the same nearest-frame rounding a seek uses — rather than flipping to the void
  over a fraction of a frame, which two clips whose frame boundaries don't line
  up would otherwise do at every boundary crossing.
  Switching modes keeps whatever offset is already in the box (0 unless the
  user has typed one), rounding it to a whole frame for frame-index mode; it
  does not compute an alignment-preserving offset (`app.setVideoLinkMode`).
- **Continuous playback is synchronized across every video**, and stays
  frame-exact rather than drifting. Instead of any engine playing on its own
  clock (which would drift, since each engine keeps its own), the app owns one
  master clock and drives every engine — the primary included, never
  `engine.play()` — through it. The loop aims all engines at **one** target
  frame, waits until **all** of them have decoded it (the barrier), paints that
  cross-video composite, and only *then* reads the master clock to pick the next
  target. So every composite that reaches the canvas shows the correct frame
  from every video at the same instant. This is feasible because a
  forward-by-one `seekToFrame` is cheap on the WebCodecs tier — it reuses the
  warm decode pipeline and read-ahead cache rather than re-seeking — which the
  engine's `sync-benchmark` test pins (four 1080p engines sustain real time with
  ~1 tick per frame). The whole loop lives in `app.driveSyncedPlayback`, driven
  from the animation tick while `app.isSyncedPlaying`; play/pause go through
  `app.startPlayback`/`pausePlayback` so the transport is unchanged. On reaching
  the last frame it loops back to frame 0 (re-anchoring the master clock) rather
  than stopping, matching a single video, whose engine's `loop` defaults on.
  - **The in-flight target is held until it lands — never re-aimed mid-decode.**
    A tick with a target still decoding does nothing and returns, letting the
    decoders work; it does *not* re-seek to the clock's latest frame. (An earlier
    version re-aimed at the moving clock frame every tick, so under load no single
    target ever finished decoding and nothing ever painted — a total stall.) The
    next target is chosen only once the current one has been painted. A
    consequence worth knowing: the on-screen interval between frame N and N+1 is
    governed by how long N+1 took to decode, not by their PTS gap — a transient
    decode/network stall holds N on screen longer than its true frame duration.
    The master clock still runs at real 1× throughout, so the app corrects by
    *dropping*, not by shortening later intervals (see `'realtime'` below).
  - Both pacings track the same real-time master clock, so neither ever runs
    faster than real time — the setting only decides what gives **when the
    decoders cannot keep up**, a global preference
    (`js/synced-playback-preference.js`, Settings ▸ "Prioritize during
    multi-video playback"), both keeping every painted composite exact. `'realtime'` (the default) picks
    the next target as *wherever the clock has now reached*, dropping every frame
    between the last painted and now — so a long stall is followed by a skip
    forward that keeps the run at 1× on average (it can never exceed 1×, being
    clock-bounded, and under persistent overload it paints as fast as the decoders
    allow while always aiming at the live clock). `'every-frame'` caps the next
    target at one past the last painted, so nothing is skipped and playback
    instead falls behind real time until the decoders recover — trading the 1×
    average for completeness. When the decoders keep up the two are identical:
    every frame, at real time. The pacing is captured at play start, so changing
    it mid-play takes effect on the next play.
  - Because the primary is seeked to the in-flight target (ahead of the painted
    composite under load), overlays and frame-anchored annotations render off
    `app.syncedPaintedFrame` (the last frame actually shown), not
    `app.currentFrame`, while synced playback runs. Pausing likewise settles the
    primary on `syncedPaintedFrame` — the frame on screen — rather than a target
    that was aimed at but never shown, so the timeline does not jump forward.
  - Synchronized playback applies whenever **at least one VISIBLE video is a
    follower** — the primary shown alongside a follower, or the primary hidden
    with a follower on screen — with the primary and every visible follower on
    the WebCodecs tier (`app.shouldUseSyncedPlayback`, keyed off
    `app.visibleVideoLayers`). It is used for the hidden-primary case because the
    primary is the app's clock and coordinate authority: its playhead must keep
    advancing so the frame/time readouts track and a pause settles cleanly, while
    each visible follower is seeked to match — which a lone follower's own
    `play()` cannot do (it would advance only the follower, leaving the readouts
    frozen and snapping the follower back to the primary's stale frame on pause).
    The primary drives the clock **even while hidden and without decoding a single
    frame**: its playhead advances through a free `seekToFrame` (currentFrame is a
    pure `frameAtTime(playhead)` lookup), and the animation loop skips
    `engine.update(now)` — the call that actually decodes — for any layer not
    contributing pixels while playing. The synced barrier likewise waits only on
    the visible layers, so a hidden primary never gates or costs anything.
  - The single-video fast path covers the case where the **only video on screen is
    the primary** (any followers hidden): that engine plays on its own clock via
    `engine.play()` (which drops frames itself to hold real time), and the hidden
    followers do no work. It also covers a single video, and a visible follower on
    the native `<video>` tier — a forward seek there is a real, non-cheap element
    seek, so the synced loop's cheap-seek assumption does not hold and the follower
    instead plays its own smooth element clock. `app.#soloPlayLayer` records which
    engine is driving, since on the native tier the visible one may be a follower
    rather than the primary; `app.soloPlaybackEngine` exposes it so the animation
    loop reads *its* `paused` (not the never-played primary's) for the end-of-clip
    pause. When that driver is a follower, `app.trailClockToSoloFollower` moves the
    hidden primary — the app's clock — onto the frame the follower is showing every
    tick (a decode-free playhead move, inverting the follower's link), so the
    frame/time readouts track it and a pause leaves both aligned rather than
    snapping the follower back to a stale primary frame. Followers catch up on each
    discrete frame change while paused and on each pause — including the playhead
    reaching the end of the clip, which the animation loop announces as a
    `'playback-changed'`.
  - The mode is chosen at play start, but a visibility or opacity change (or a
    video added or removed) mid-play can change which mode fits, so each video
    layer's `'layer-changed'` and `closeVideoLayer` call `app.reconcilePlaybackMode`,
    which switches solo↔synced **in place** without stopping playback — showing a
    hidden second video hands the solo engine off to the synchronized loop
    (anchored on the primary's current position), and hiding back down to one
    visible video hands it back to that engine's own `play()` from the last
    painted frame.

Spatial alignment is the layer transform that every layer already has;
per-video visibility and opacity likewise come free from the layer system.

### An index that is still being built

The app opens clips with `playWhileIndexing: true`, so a container with no
central index (WebM/MKV, fragmented MP4) starts playing as soon as its opening
frames are certified and keeps indexing underneath. `engine.numFrames` and
`engine.duration` then describe the **indexed prefix**, not the clip, and rise
as it grows; `engine.expectedDuration` is the container's declared total, a
claim that never names a frame. Every frame number already published is exact
and permanent, so annotations written during indexing need no special handling.

Matroska declares that total, so WebM and MKV get a scrubber sized against the
whole clip. A fragmented MP4 usually declares none (`expectedDuration` is `0`),
and its track simply grows — the paths below all handle a `0` declared duration
rather than assuming one.

What the UI does with that:

- `engine.frameIndexState` drives the readout: `frame 128 / 1284+ · 0:04.20 /
  ~2:14.03` dimmed while `growing` (the `+` marks a floor, the `~` a declared
  total), full weight and no marks when `complete`, and the warning color with
  `(partial)` when `truncated`.
- The scrubber's `max` is projected from the declared duration so the track
  does not stretch under the cursor; the un-indexed remainder is painted in a
  dimmer grey, and `app.seekToFrame` clamps to what is indexed, so it cannot be
  seeked into. The projection is geometry only and is never displayed.
- `engine.waitingForIndex` (playback pinned at the last indexed frame — not
  paused, not the end of the clip) shows a "waiting for index…" chip. The
  animation loop watches it, since the playhead stops moving and
  `'frame-changed'` goes quiet.
- `#indexing-status` reports the pass itself from `onProgress`
  (`{fraction, framesFound, etaMs}`), from the first read until the index
  settles — one line per video, attributed by name, since several clips can
  be indexing at once. Each load carries an identifier
  (`videoLayer.loadIdentifier`) so a video closed mid-index silences the pass
  still reading its file.
- `videoInformation.frameIndexState` travels into the export, so annotations
  saved mid-pass are not recorded against a frame count that was only a floor.

## Persistence

- Export/import: a single JSON file (`<video-name>.annotations.json`).
- Saving in the browser: the top bar's **Save** button stores the serialized
  document under `localStorage` keyed by the **primary** video's name + size.
  Nothing is saved automatically; Save shows a dot while there are changes
  not yet saved or exported, and leaving the page then asks first. The saved
  document is restored when the same video is reopened as the primary (never
  when it arrives as a follower). **Clear** removes every annotation as one
  undoable command, keeping layers, classes and event types.
- Follower videos and their link settings are session-only viewing aids: the
  document's `video` provenance block stays keyed to the primary, so
  version-1 files stay valid. Recording followers in the export would be a
  deliberate schema change (the format rejects unknown schemas).

## Accounts and preference sync

An optional account backend (Firebase Auth + Firestore) lets a signed-in user
carry their global preferences across devices. It is strictly additive: the app
is fully functional signed out, and only preferences and the installed-plugin
URL list are ever stored — never video or annotation data, keeping the "no
server, no upload" promise. The Firebase SDK is loaded lazily as ES modules
from gstatic, so a blocked CDN or an offline start never breaks the app.

- `js/sync/preference-store.js` — every global preference is defined here and
  stored as a `{ value, updatedAt }` envelope: in `localStorage` always, and in
  Firestore while signed in. `definePreference({ key, defaultValue, coerce })`
  returns `{ get, set, getEnvelope, applyEnvelope, subscribe }`. A pre-timestamp
  value written by an earlier version is read with `updatedAt: 0`, so a real
  cloud value wins once and the next local write re-stamps it. Nothing here
  imports Firebase; the cloud sink is injected by the sync engine.
- `js/sync/sync-engine.js` — on sign-in, reconciles each preference against the
  cloud by `updatedAt` (last-write-wins per key, both directions), then attaches
  a live listener so newer changes from other devices apply. On sign-out it
  stops; `localStorage` keeps everything. The merge uses the client `Date.now()`,
  so severe clock skew between devices can pick the wrong winner.
- `js/sync/firebase.js` — the only module that touches the SDK: Google sign-in,
  the auth observer, and the `users/{uid}` document (a `preferences` map of
  envelopes). `js/firebase-config.js` holds the public web config and the pinned
  SDK version.
- The existing global preferences (pixel grid, second-video behavior, synced
  playback, loaded-frames highlight) are defined through the store; their
  `localStorage` keys are unchanged. `js/sync/installed-plugins-preference.js`
  adds the plugin URL list (whole-list last-write-wins); each URL in it is
  loaded at startup — see [Plugins](#plugins).
- `js/ui/account-control.js` — the top bar's Log in / account control, beside the app name
  (disabled when no config is present).

Security rules live in `firebase/firestore.rules` (each `users/{uid}` document
is private to its owner) and deploy with `./deploy-firebase-rules.sh`. The
Firestore region and other console/setup facts not visible in the code are
documented in the `exact-video-annotator-firebase` agent skill.

This preference sync is separate from saving annotations in the browser above, which is
per-video, local-only, and never synced.

## Deploy

Cloudflare Pages, build command `node build.mjs --dist`, output directory
`dist/`. `build.mjs` copies the static app (index.html, style.css, css/, js/)
into `dist/` — there is no compile step — and writes the version stamp served
at `/version`.

The app's version lives in `VERSION` and nowhere else: no module imports it and
nothing in `index.html` states it, so there is no copy to keep in step. It
reaches the outside world only through the stamp `build.mjs` writes and the
`vX.Y.Z` tag the release workflow cuts from the same file. See the README's
[Releasing](README.md#releasing) and [What is live right
now](README.md#what-is-live-right-now).

This is unrelated to the annotation document's `version: 2`, which numbers the
JSON format rather than the app.
