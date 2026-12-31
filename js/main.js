// Application wiring: owns the app object (state + events), the video
// pipeline, the animation loop, tool switching, global keyboard handling,
// import/export, and saving in the browser. See ARCHITECTURE.md for every contract.

import { Viewer } from './viewer.js';
import { VideoLayer } from './layers/video-layer.js';
import { ImageLayer } from './layers/image-layer.js';
import { CoordinatesLayer } from './layers/coordinates-layer.js';
import { SegmentationLayer } from './layers/segmentation-layer.js';
import { FramesLayer } from './layers/frames-layer.js';
import { UndoHistory } from './undo.js';
import {
  createEmptyDocument, documentToJson, documentFromJson, newId,
  autosaveKey, saveAutosave, loadAutosave,
} from './document.js';
import { getSyncedPlaybackPacing } from './synced-playback-preference.js';
import { panTool } from './tools/pan-tool.js';
import { findPlugin, pluginRegistryEvents, pluginUrl } from './plugins/registry.js';
import {
  loadPluginFromUrl, GitHubConnectionNeededError, rememberedPluginName, rememberedPluginUrl,
} from './plugins/plugin-loader.js';
import { displayPluginAddress } from './plugins/private-github-loader.js';
import { showGitHubReconnectPrompt } from './ui/github-reconnect-prompt.js';
import { resolveMissingPlugins } from './ui/missing-plugins-prompt.js';
import { getInstalledPlugins, subscribeInstalledPlugins }
  from './sync/installed-plugins-preference.js';
import { refitSelectedItem } from './plugins/refit.js';
import { pointTool } from './tools/point-tool.js';
import { hitTestLayer, selectNearestVertex } from './tools/annotation-dragging.js';
import { polylineTool } from './tools/polyline-tool.js';
import { lineTool } from './tools/line-tool.js';
import { initializeEventHotkeys } from './tools/event-hotkeys.js';
import { initializeTransport } from './ui/transport.js';
import { initializeLayerTabs } from './ui/layer-tabs.js';
import { initializeFirstScreenFit } from './ui/first-screen-fit.js';
import { initializeLayerDetail } from './ui/layer-detail.js';
import { initializeAnnotationsTable } from './ui/annotations-table.js';
import { initializeAnnotationContextMenu } from './ui/annotation-context-menu.js';
import { initializeClassManager } from './ui/class-manager.js';
import { initializeToasts } from './ui/toasts.js';
import { initializeHelpModal } from './ui/help-modal.js';
import { initializeSettingsModal } from './ui/settings-modal.js';
import { initializeAccountControl } from './ui/account-control.js';
import { initializeSync } from './sync/sync-engine.js';
import { getSecondMediaBehavior, setSecondMediaBehavior } from './second-media-preference.js';
import { promptForSecondMediaChoice } from './ui/second-media-prompt.js';
import { drawPixelGrid } from './pixel-grid.js';
import {
  copySelectedAnnotation, isCopiedAnnotationOnlyInPage, pasteCopiedAnnotation,
} from './annotation-clipboard.js';
import { addressFromText, lookUpAddress } from './media-address.js';
import { alignWithShortcut } from './alignment/align-after-paste.js';
import { initializeTracking } from './alignment/track.js';
import { initializeUndoNavigation } from './undo-navigation.js';

// examine.video (and its subdomains, e.g. www.examine.video) is the live site,
// so index.html is written with its name, "Video Examiner", and shows it from
// the first paint. Every other host — the Cloudflare Pages project
// exact-video-annotator.pages.dev, its previews, localhost — is renamed here.
const { hostname } = window.location;
const applicationName = hostname === 'examine.video' || hostname.endsWith('.examine.video')
  ? 'Video Examiner'
  : 'exact-video-annotator';
document.title = applicationName;
document.getElementById('application-title').textContent = applicationName;

const ANNOTATION_LAYER_CONSTRUCTORS = {
  coordinates: CoordinatesLayer,
  segmentation: SegmentationLayer,
  frames: FramesLayer,
};

/** Layer type key -> the required tool, for the tool-rail's availability check. */
const TOOL_REQUIRED_LAYER_TYPE = { point: 'coordinates', line: 'coordinates', polyline: 'coordinates' };

function layerTypeDisplayName(type) {
  return `${type[0].toUpperCase()}${type.slice(1)}`;
}

// How long a seek must sit unresolved before the stall is shown on screen
// (the video picture dims) — see isSeekPendingDisplay.
const SEEK_PENDING_DISPLAY_DELAY_MILLISECONDS = 80;

// A growing index publishes frames faster than a panel rebuild is worth; this
// is how often those publishes are allowed to reach the UI. A settled index
// bypasses it — see attachEngine.
const INDEX_EVENT_THROTTLE_MILLISECONDS = 200;

class Application extends EventTarget {
  viewer = null;
  // The video whose engine drives the transport bar, the meaning of every
  // annotation frame index, and the autosave key. The first video loaded;
  // closing it promotes the next remaining video. Other videos are FOLLOWERS,
  // seeked to match it per their link settings (see synchronizeFollowerVideos).
  primaryVideoLayer = null;
  annotationDocument = createEmptyDocument();
  undoHistory = new UndoHistory();
  selection = null;
  hover = null;
  activeTool = null;
  activeLayerId = null;
  // How newly drawn point/shape annotations are bound in time:
  //   'anchored' — the item belongs to the current frame (frame = integer)
  //   'agnostic' — the item applies across every frame (frame = null)
  annotationMode = 'anchored';
  #keyHandlers = [];
  // Whether the annotations changed since they were last saved in the browser
  // (Save), exported to a file, imported or restored.
  hasUnsavedChanges = false;
  // The frame last asked for via seekToFrame/stepFrame, kept to answer
  // isSeekPending: whether the engine has actually caught up to it yet.
  #requestedFrame = null;
  // Backing state for isSeekPendingDisplay; see that getter and
  // updateSeekPendingDisplay for the delay/suppression rules.
  #scrubDragActive = false;
  #seekPendingDisplayTimer = null;
  #isSeekPendingDisplay = false;
  // Synchronized multi-video playback: with more than one video open, the app
  // drives every engine from one master clock (never engine.play()) and only
  // paints once all of them have their target frame. See startSyncedPlayback /
  // driveSyncedPlayback and ARCHITECTURE.md's "Multiple videos" section. These
  // are session-only, like the followers' own link settings.
  isSyncedPlaying = false;
  #syncedPacing = 'realtime';         // captured at play start from the preference
  #syncedPlayStartWall = null;        // performance.now() at the first driven tick
  #syncedPlayStartTime = null;        // primary time (seconds) at that first tick
  #lastPaintedFrame = -1;             // primary frame of the last painted composite
  #syncedTargetFrame = null;          // primary frame every engine is currently aimed at
                                      // (the in-flight target); null before the first is issued
  #syncedFollowerTargets = new Map(); // follower layer -> its aimed frame, so the paint barrier
                                      // can re-check readiness without re-seeking every tick
  // Single-video fast path: when only one video is visible the app plays that one
  // engine natively (engine.play(), which drops frames itself to hold real time)
  // rather than driving the master-clock seek loop, so a hidden second video never
  // slows the visible one. Holds that engine's layer while it plays; null when a
  // synchronized play is running or nothing is playing.
  #soloPlayLayer = null;

  /* ---------- Coordinates ---------- */

  localFromWorld(layer, worldPoint) {
    const { scale, offsetX, offsetY } = layer.transform;
    return { x: (worldPoint.x - offsetX) / scale, y: (worldPoint.y - offsetY) / scale };
  }

  worldFromLocal(layer, localPoint) {
    const { scale, offsetX, offsetY } = layer.transform;
    return { x: localPoint.x * scale + offsetX, y: localPoint.y * scale + offsetY };
  }

  /* ---------- Selection ---------- */

  setSelection(selectionOrNull) {
    this.selection = selectionOrNull;
    this.dispatchEvent(new CustomEvent('selection-changed'));
    this.viewer.requestRender();
  }

  /** Delete the current selection — a single vertex when one is selected,
      otherwise the whole item. Returns true if something was deleted. Bound to
      Delete / Backspace globally, so it works no matter which tool is active. */
  deleteSelection() {
    const selection = this.selection;
    if (!selection) return false;
    const layer = this.viewer.layers.find((candidate) => candidate.id === selection.layerId);
    if (!layer?.isEditable) return false;
    const command = (selection.vertexIndex !== null && layer.commandDeleteVertex)
      ? layer.commandDeleteVertex(selection.itemId, selection.vertexIndex)
      : layer.commandDeleteItem(selection.itemId);
    if (!command) return false;
    this.setSelection(null);
    this.undoHistory.execute(command);
    return true;
  }

  /* ---------- Videos ---------- */

  get videoLayers() {
    return this.viewer.layers.filter((layer) => layer.type === 'video');
  }

  get imageLayers() {
    return this.viewer.layers.filter((layer) => layer.type === 'image');
  }

  /** Media layers that put a picture on the stage: videos and still images.
      The drop hint reads this to know whether anything is open yet. */
  get mediaLayers() {
    return this.viewer.layers.filter(
      (layer) => layer.type === 'video' || layer.type === 'image');
  }

  /** The video layers actually contributing pixels to the stage — hidden or
      fully-transparent ones do not. Playback-mode selection reads this (not
      videoLayers) so that hiding all but one video drops the app back to the
      single-video fast path (see shouldUseSyncedPlayback / startPlayback). */
  get visibleVideoLayers() {
    return this.videoLayers.filter((layer) => layer.visible && layer.opacity > 0);
  }

  /** The primary video's engine, or null before any video loads. Everything
      that predates multiple videos (transport, seeking, autosave) reads this
      alias and keeps meaning exactly what it always meant. */
  get engine() { return this.primaryVideoLayer?.engine ?? null; }

  /** The primary video's facts (see videoInformationFromEngine), or null. */
  get videoInformation() { return this.primaryVideoLayer?.mediaInformation ?? null; }

  /** The media file the document is provenance-anchored to: the primary video
      when one is open, otherwise the bottom-most image (image-only mode). It
      keys autosave and fills the export's provenance, so a lone image's
      annotations persist across a refresh and record which image they were
      drawn on. Both video and image facts carry { name, sizeBytes }, which is
      all autosaveKey and the export need. Null when nothing is open. */
  get mediaInformation() {
    if (this.videoInformation) return this.videoInformation;
    return this.imageLayers[0]?.mediaInformation ?? null;
  }

  /** The frame a follower video should be sitting on right now, per its link
      settings. 'frame-index' pairs equal frame numbers (plus an offset in
      frames); 'timestamp' pairs the NEAREST presentation times (plus an offset
      in seconds), through the follower's own frame↔time table — never an assumed
      frame rate. Clamped to the follower's indexed range, which while its
      index is still growing is a floor that rises.

      Nearest, not "largest frame at or below t": the engine's `frameAtTime` is a
      floor, and flooring a timestamp correspondence is not stable across a
      primary swap. When two clips' frame boundaries don't line up, following A
      from B lands on B's frame at or before A's time, so an A→B→A swap floors on
      each leg and walks one frame backward every round trip. Shifting the lookup
      by half a frame turns the floor into round-to-nearest, which round-trips
      exactly (and also lands an exact frame boundary on its own frame, the float-
      error case the old ten-thousandth-of-a-frame snap guarded by hand). */
  #followerHalfFrame(engine) {
    return engine.numFrames > 0 ? engine.duration / engine.numFrames / 2 : 0;
  }

  followerTargetFrame(videoLayer) {
    const primaryEngine = this.engine;
    const followerEngine = videoLayer.engine;
    const targetFrame = videoLayer.linkMode === 'timestamp'
      ? followerEngine.frameAtTime(primaryEngine.currentTime + videoLayer.temporalOffset
        + this.#followerHalfFrame(followerEngine))
      : primaryEngine.currentFrame + Math.round(videoLayer.temporalOffset);
    const lastFrame = Math.max(0, (followerEngine.numFrames ?? 1) - 1);
    return Math.min(lastFrame, Math.max(0, targetFrame));
  }

  /** Put one follower on the frame matching the primary right now, per its link
      settings, and return the frame it was aimed at — or -1 when the primary's
      position falls outside this follower's own content, where it has no frame.
      There it is marked `inVoid` (VideoLayer.draw then paints only a grey
      placement outline) and -1 is returned, which the synchronized-playback
      barrier treats as ready-with-nothing-to-decode.

      A follower is out of content three ways, all "no frame here":
      - Past its last frame — the shared timeline runs beyond this shorter
        video's duration. A composition fact the app owns: the engine has no
        past-the-end, clamping currentTime to [0, duration], so this is caught
        by time before touching the engine.
      - Before its first frame — a negative-enough offset. Caught by time too.
      - Inside a leading empty edit's void — a real region of the media the
        engine knows. frameAtTime clamps up into it and cannot reveal it, so
        probe: set the playhead to the raw target time and read currentFrame,
        which is -1 there. (In frame-index mode there is no such void, only the
        two out-of-range ends.)

      Within content it seeks to the exact matching frame — the nearest frame,
      via followerTargetFrame's half-frame rounding — rather than leaving the
      playhead on the raw time. */
  applyFollowerTarget(videoLayer) {
    const followerEngine = videoLayer.engine;
    const lastFrame = Math.max(0, (followerEngine.numFrames ?? 1) - 1);
    let inVoid;
    if (videoLayer.linkMode === 'timestamp') {
      const targetTime = this.engine.currentTime + videoLayer.temporalOffset;
      // The void's edges get the same half-frame tolerance followerTargetFrame
      // rounds by: a target within half a frame of the first (or past the last)
      // frame rounds to that frame instead of flipping to the void. Two clips
      // whose frame boundaries don't line up otherwise show the void over a
      // fraction of a frame — an overlay's frame at 2.9996 s against a clip whose
      // first frame is at 3.000 s reads 0.4 ms "before the first frame" and,
      // without the tolerance, draws the void there. Beyond half a frame it is a
      // genuine gap.
      const halfFrame = this.#followerHalfFrame(followerEngine);
      inVoid = targetTime < -halfFrame || targetTime >= followerEngine.duration + halfFrame;
      if (!inVoid) {
        followerEngine.currentTime = targetTime + halfFrame;
        inVoid = followerEngine.currentFrame === -1;
      }
    } else {
      const rawFrame = this.engine.currentFrame + Math.round(videoLayer.temporalOffset);
      inVoid = rawFrame < 0 || rawFrame > lastFrame;
    }
    videoLayer.inVoid = inVoid;
    if (inVoid) return -1;
    const targetFrame = this.followerTargetFrame(videoLayer);
    followerEngine.seekToFrame(targetFrame);
    return targetFrame;
  }

  /** Seek every follower video to its frame matching the primary's. Called on
      each discrete frame change and on pause — never per tick of continuous
      playback, which only the primary plays (synchronized multi-engine
      playback drifts; seek-following is exact for stepping and scrubbing,
      which is how annotation actually happens). */
  synchronizeFollowerVideos() {
    if (!this.primaryVideoLayer) return;
    for (const videoLayer of this.videoLayers) {
      if (videoLayer === this.primaryVideoLayer) continue;
      const beforeFrame = videoLayer.engine.currentFrame;
      const beforeVoid = videoLayer.inVoid;
      this.applyFollowerTarget(videoLayer);
      // The picture changes both when the frame moves and when the follower
      // crosses into or out of a void (past-the-end leaves currentFrame put but
      // swaps the picture for the outline), so a repaint keys off either.
      if (videoLayer.engine.currentFrame !== beforeFrame || videoLayer.inVoid !== beforeVoid) {
        this.viewer.requestRender();
      }
    }
  }

  /** Switch a follower's link mode, keeping whatever offset is already in the
      box — 0 unless the user has typed one this session. It deliberately does
      NOT compute an alignment-preserving offset: injecting a number into the
      box on a mode toggle was surprising, and the common case aligns the two
      videos at offset 0 anyway. The only adjustment is the unit's integer
      constraint: a frame offset must be whole, so a fractional value carried
      over from timestamp mode is rounded. */
  setVideoLinkMode(videoLayer, linkMode) {
    if (linkMode === videoLayer.linkMode) return;
    const temporalOffset = linkMode === 'timestamp'
      ? videoLayer.temporalOffset : Math.round(videoLayer.temporalOffset);
    videoLayer.setLinkMode(linkMode, temporalOffset);
    this.synchronizeFollowerVideos();
  }

  setVideoTemporalOffset(videoLayer, temporalOffset) {
    videoLayer.setTemporalOffset(videoLayer.linkMode === 'timestamp'
      ? temporalOffset : Math.round(temporalOffset));
    this.synchronizeFollowerVideos();
  }

  /** Close a video: destroy its engine, remove its offscreen host and its
      layer. Closing the primary promotes the next remaining video (bottom of
      the stack first) — annotation frame indices then mean THAT video's
      frames, and the autosave key follows it. Not undoable: an engine cannot
      be revived, only reloaded. */
  closeVideoLayer(layerId) {
    const videoLayer = this.videoLayers.find((layer) => layer.id === layerId);
    if (!videoLayer) return;
    const wasPrimary = videoLayer === this.primaryVideoLayer;
    // Drop a solo-play pointer at the engine about to be destroyed before
    // anything (isPlaying, reconcile) reads it.
    if (this.#soloPlayLayer === videoLayer) this.#soloPlayLayer = null;
    releaseVideoLoad(videoLayer);
    videoLayer.engine.destroy();
    videoLayer.hostElement.remove();
    this.viewer.removeLayer(videoLayer);
    if (this.activeLayerId === layerId) this.activeLayerId = null;
    if (wasPrimary) {
      const promotedLayer = this.videoLayers[0] ?? null;
      this.primaryVideoLayer = promotedLayer;
      // The promoted video stops being a follower, so its link settings no
      // longer mean anything; reset them to the default for if it is ever
      // demoted back to a follower.
      promotedLayer?.setLinkMode('timestamp', 0);
      this.invalidateSeekTarget();
    }
    this.synchronizeFollowerVideos();
    // Removing a video can change which playback mode fits (e.g. synced down to a
    // single remaining visible video should hand back to native play).
    this.reconcilePlaybackMode();
    updateDropHint();
    this.dispatchEvent(new CustomEvent('layers-changed'));
    // The transport and panels re-read app.engine on these, whether it is now
    // a promoted video's engine or null.
    this.dispatchEvent(new CustomEvent('video-loaded'));
    this.dispatchEvent(new CustomEvent('frame-changed'));
    this.dispatchEvent(new CustomEvent('index-changed'));
    this.viewer.requestRender();
  }

  /** Close a still-image layer: remove it from the stage and free its bitmap.
      Images carry no engine, timeline, or annotations, so unlike closing a
      video this cannot re-key anything — it just drops a picture. */
  closeImageLayer(layerId) {
    const imageLayer = this.imageLayers.find((layer) => layer.id === layerId);
    if (!imageLayer) return;
    this.viewer.removeLayer(imageLayer);
    imageLayer.bitmap?.close?.();
    imageLayer.bitmap = null;
    if (this.activeLayerId === layerId) this.activeLayerId = null;
    updateDropHint();
    this.dispatchEvent(new CustomEvent('layers-changed'));
    this.viewer.requestRender();
  }

  /** Close a media layer of either kind, dispatching to the right teardown.
      Used by the generalized replace path and the tab bar's ✕. */
  closeMediaLayer(layerId) {
    const mediaLayer = this.mediaLayers.find((layer) => layer.id === layerId);
    if (!mediaLayer) return;
    if (mediaLayer.type === 'video') this.closeVideoLayer(layerId);
    else this.closeImageLayer(layerId);
  }

  /** Re-evaluate which video owns the clock after a layer reorder: the leftmost
      video layer (bottom of the stack, `videoLayers[0]`) is always the primary,
      so dragging a video tab to the far left promotes it. Called after every
      reorder; a no-op unless the leftmost video actually changed.

      Promotion preserves alignment, changing nothing but link offsets. The old
      primary, which had no follower offset, becomes a follower in the promoted
      video's link mode with its offset NEGATED — the exact inverse relationship,
      so the two videos' relative timing is unchanged. Any further followers have
      the promoted video's offset subtracted out (same unit), or, if their mode
      differs from the promoted video's, their offset re-derived from where they
      currently sit — either way their alignment to the scene is preserved. The
      promoted video's own link settings, meaningless while it is primary, reset
      to the default. Annotations are untouched: their frame numbers now read
      against the new primary, exactly as closing the old primary already does. */
  reconcilePrimaryWithLayerOrder() {
    const newPrimary = this.videoLayers[0] ?? null;
    const oldPrimary = this.primaryVideoLayer;
    if (!newPrimary || newPrimary === oldPrimary) return;

    const promotedMode = newPrimary.linkMode;
    const promotedOffset = newPrimary.temporalOffset;
    // The promoted video stops being a follower, so it stops being a void: a
    // primary always shows a real frame. If it was sitting outside its own frame
    // range — a follower parked in its leading void (currentFrame -1) or past its
    // end — snap its playhead onto the nearest real frame so the video now
    // driving the timeline has a valid position. The offsets derived below then
    // read this snapped position, and the closing requestRender repaints it.
    newPrimary.inVoid = false;
    const lastFrame = Math.max(0, (newPrimary.engine.numFrames ?? 1) - 1);
    const primaryFrame = newPrimary.engine.currentFrame;
    if (primaryFrame < 0 || primaryFrame > lastFrame) {
      newPrimary.engine.seekToFrame(Math.min(lastFrame, Math.max(0, primaryFrame)));
    }
    for (const videoLayer of this.videoLayers) {
      if (videoLayer === newPrimary) continue;
      if (videoLayer === oldPrimary) {
        videoLayer.setLinkMode(promotedMode, promotedMode === 'timestamp'
          ? -promotedOffset : -Math.round(promotedOffset));
      } else if (videoLayer.linkMode === promotedMode) {
        videoLayer.setTemporalOffset(videoLayer.temporalOffset - promotedOffset);
      } else {
        videoLayer.setTemporalOffset(videoLayer.linkMode === 'timestamp'
          ? Number((videoLayer.engine.currentTime - newPrimary.engine.currentTime).toFixed(4))
          : videoLayer.engine.currentFrame - newPrimary.engine.currentFrame);
      }
    }
    newPrimary.setLinkMode('timestamp', 0);
    this.primaryVideoLayer = newPrimary;
    this.invalidateSeekTarget();
    // If this happened mid synchronized playback, the master clock was anchored
    // on the old primary's time; drop the anchor so the next tick re-anchors on
    // the new primary and playback carries on without a jump. Drop the in-flight
    // target too, so the next tick re-aims every engine off the new primary.
    this.#syncedPlayStartWall = null;
    this.#syncedPlayStartTime = null;
    this.#syncedTargetFrame = null;
    this.#syncedFollowerTargets.clear();
    this.synchronizeFollowerVideos();
    this.dispatchEvent(new CustomEvent('layers-changed'));
    // The transport and panels re-read app.engine/videoInformation on these.
    this.dispatchEvent(new CustomEvent('video-loaded'));
    this.dispatchEvent(new CustomEvent('frame-changed'));
    this.dispatchEvent(new CustomEvent('index-changed'));
    this.viewer.requestRender();
  }

  /* ---------- Playback ---------- */

  get currentFrame() { return this.engine?.currentFrame ?? 0; }

  /** The primary frame of the last composite actually PAINTED during synchronized
      playback — the frame whose pixels are on screen. Under load the in-flight
      target (primary.currentFrame) is seeked ahead of this, so overlays and
      frame-anchored annotations must align to this value, not currentFrame, while
      synced playback runs. Outside synced playback it trails currentFrame and is
      not read. */
  get syncedPaintedFrame() { return this.#lastPaintedFrame; }

  /** Whether the pixels on screen have not yet caught up with the last seek.
      `currentFrame` lands the instant a seek is requested — on the WebCodecs
      tier, before the target frame is necessarily decoded — so a host that
      wants to know whether the picture itself has settled needs to compare
      against `presentedFrame` instead. Always false during playback: only a
      discrete, paused seek (a scrub click, a step, a table-row jump) counts
      as "pending" in this sense. */
  get isSeekPending() {
    return this.engine != null && this.engine.paused
      && this.#requestedFrame !== null
      // Older pinned engine builds have no presentedFrame; degrade to "never
      // pending" rather than comparing against undefined, which would never
      // match a real frame index and leave this stuck true forever.
      && typeof this.engine.presentedFrame === 'number'
      && this.engine.presentedFrame !== this.#requestedFrame;
  }

  /** Whether a stalled seek has been unresolved long enough to show on
      screen. Anything that indicates the stall (currently the video picture
      dimming in video-layer.js) keys off this single flag rather than
      running its own timer, so future indicators would change in step with
      it. Only true once isSeekPending has held for
      SEEK_PENDING_DISPLAY_DELAY_MILLISECONDS with no scrubber drag in
      progress — a seek that resolves within a tick or two, or one still
      being dragged through, should not flicker the indicator. */
  get isSeekPendingDisplay() { return this.#isSeekPendingDisplay; }

  #setSeekPendingDisplay(value) {
    if (this.#isSeekPendingDisplay === value) return;
    this.#isSeekPendingDisplay = value;
    this.dispatchEvent(new CustomEvent('seek-pending-display-changed'));
    // The flag can flip from a setTimeout, with no frame or index change to
    // otherwise trigger a repaint — request one directly so the video's own
    // dimming (see video-layer.js) shows up without waiting on something
    // unrelated to nudge the animation loop.
    this.viewer?.requestRender();
  }

  /** Re-evaluates isSeekPendingDisplay. Call whenever isSeekPending changes
      and whenever a scrubber drag starts or ends. */
  updateSeekPendingDisplay() {
    if (this.#seekPendingDisplayTimer !== null) {
      clearTimeout(this.#seekPendingDisplayTimer);
      this.#seekPendingDisplayTimer = null;
    }
    if (!this.isSeekPending || this.#scrubDragActive) {
      this.#setSeekPendingDisplay(false);
      return;
    }
    this.#seekPendingDisplayTimer = setTimeout(() => {
      this.#seekPendingDisplayTimer = null;
      if (this.isSeekPending && !this.#scrubDragActive) this.#setSeekPendingDisplay(true);
    }, SEEK_PENDING_DISPLAY_DELAY_MILLISECONDS);
  }

  /** Whether the scrubber is being held. */
  get isScrubbing() { return this.#scrubDragActive; }

  /** Holding the scrubber suspends the seek-pending display: rapid-fire seeks
      mid-drag are expected to lag a little, and flagging every intermediate
      tick would be noise, not signal. Re-evaluated on release, so a drag's
      final, possibly-slow frame still gets flagged. */
  setScrubDragActive(active) {
    this.#scrubDragActive = active;
    this.updateSeekPendingDisplay();
  }

  /** The `frame` value a newly drawn annotation should get: the current frame
      in anchored mode, or null (applies to every frame) in agnostic mode. */
  get newItemFrame() {
    return this.annotationMode === 'agnostic' ? null : this.currentFrame;
  }

  setAnnotationMode(mode) {
    if (mode !== 'anchored' && mode !== 'agnostic') return;
    if (mode === this.annotationMode) return;
    this.annotationMode = mode;
    this.dispatchEvent(new CustomEvent('annotation-mode-changed'));
  }

  /** Playback supersedes any discrete seek: once the engine is playing, the
      last requested frame is no longer a target the picture is chasing, and
      keeping it around would make isSeekPending read true forever after the
      next pause (the playhead has moved past it, so presentedFrame can never
      match it again). The animation loop calls this on every unpaused tick. */
  invalidateSeekTarget() {
    this.#requestedFrame = null;
  }

  seekToFrame(frameIndex) {
    if (!this.engine) return;
    const lastFrame = Math.max(0, (this.engine.numFrames ?? 1) - 1);
    const clampedFrame = Math.min(lastFrame, Math.max(0, frameIndex));
    this.#requestedFrame = clampedFrame;
    this.engine.seekToFrame(clampedFrame);
    this.viewer.requestRender();
  }

  /** True whenever the playhead is advancing, whether via a single engine's
      own play() or the app-driven synchronized loop. The transport button and
      every "pause first" caller read this rather than engine.paused, since a
      synchronized play leaves each engine's own `paused` true throughout. */
  get isPlaying() {
    if (this.isSyncedPlaying) return true;
    // The single-video fast path may be playing a follower's engine rather than
    // the primary's, so read the engine that is actually driving (#soloPlayLayer),
    // falling back to the primary for the ordinary single-video case.
    const engine = (this.#soloPlayLayer ?? this.primaryVideoLayer)?.engine;
    return engine != null && !engine.paused;
  }

  /** Synchronized playback applies whenever at least one VISIBLE video is a
      follower — the primary shown alongside a follower, OR the primary hidden
      with a follower on screen — and every engine the loop drives (the primary
      as the master clock, plus each visible follower) is on the WebCodecs tier,
      where a forward-by-one seek is cheap enough to keep the clock smooth. It
      exists because the primary is the app's clock and coordinate authority:
      when a follower is on screen, the primary's playhead must keep advancing
      (so the frame/time readouts track and a following pause settles cleanly)
      while each visible follower is seeked to match it — which a lone engine's
      own play() cannot do. The primary drives the clock even while hidden, but
      its frames are never decoded (the animation loop skips update() for any
      layer not contributing pixels), so a hidden primary costs nothing to show.

      When the only video on screen IS the primary (any followers hidden), the
      cheaper single-engine fast path plays it natively and the hidden followers
      do no work. A visible follower on the native tier also stays on that path
      (there is no cheap synced seek there). Keying off visibility, not the
      loaded count, is what keeps hidden videos from slowing the one on screen. */
  shouldUseSyncedPlayback() {
    const primary = this.primaryVideoLayer;
    if (!primary) return false;
    const visibleFollowers = this.visibleVideoLayers.filter((layer) => layer !== primary);
    if (visibleFollowers.length === 0) return false;
    // The primary drives the clock (even while hidden) and every visible
    // follower is seeked to track it, so those are the engines that must be on
    // the WebCodecs tier. Hidden followers are neither driven nor waited on, so
    // their tier is irrelevant.
    return primary.engine.tier === 'webcodecs'
      && visibleFollowers.every((layer) => layer.engine.tier === 'webcodecs');
  }

  togglePlayback() {
    if (!this.engine) return;
    if (this.isPlaying) this.pausePlayback();
    else this.startPlayback();
  }

  startPlayback() {
    if (!this.engine || this.isPlaying) return;
    if (this.shouldUseSyncedPlayback()) {
      this.startSyncedPlayback();
    } else {
      // Play the one visible video (its own engine drops frames natively). With
      // no video visible, or several visible but not all WebCodecs, fall back to
      // the primary — the historical single-engine path, followers catching up on
      // pause. #soloPlayLayer records which engine is driving so pause/isPlaying
      // act on it rather than assuming the primary.
      const visible = this.visibleVideoLayers;
      this.#soloPlayLayer = visible.length === 1 ? visible[0] : this.primaryVideoLayer;
      this.#soloPlayLayer.engine.play();
    }
    this.dispatchEvent(new CustomEvent('playback-changed'));
  }

  pausePlayback() {
    if (!this.engine || !this.isPlaying) return;
    if (this.isSyncedPlaying) {
      this.stopSyncedPlayback();
    } else {
      const soloLayer = this.#soloPlayLayer ?? this.primaryVideoLayer;
      soloLayer.engine.pause();
      // Clearing the driver hands isPlaying/pausing back to the primary. When a
      // follower was the one playing (the native fast path — see startPlayback),
      // trailClockToSoloFollower has kept the primary's playhead on it all along,
      // so the pause-time resync (playback-changed -> synchronizeFollowerVideos)
      // lands the follower right where it already is — no yank back to a stale
      // frame. When the primary itself played, the followers catch up to it then.
      this.#soloPlayLayer = null;
    }
    this.dispatchEvent(new CustomEvent('playback-changed'));
  }

  /** The engine actually driving the single-video fast path — the one
      startPlayback called play() on — or null when nothing is (synced playback,
      or paused). Usually the primary, but on the native tier the visible video
      playing on its own clock may be a follower, so the animation loop reads its
      `paused` for the end-of-clip pause rather than assuming the primary's. */
  get soloPlaybackEngine() { return this.#soloPlayLayer?.engine ?? null; }

  /** Keep the primary — the app's clock and coordinate authority — on the frame
      the visible follower is currently showing, when that follower is the engine
      driving playback (the native fast path, where a follower plays its own
      <video> clock because the WebCodecs-only synced loop cannot). Without this
      the primary would sit still while the follower advanced, freezing the
      frame/time readouts and snapping the follower back to the primary's stale
      frame on pause. Cheap and decode-free: it only moves the hidden primary's
      playhead (the animation loop never decodes an off-screen layer while
      playing), and everything primary-anchored — the readouts, the annotation
      frame, the pause resync — then tracks what is actually on screen. A no-op in
      every other state (synced playback, or the primary itself driving). */
  trailClockToSoloFollower() {
    if (this.isSyncedPlaying) return;
    const followerLayer = this.#soloPlayLayer;
    if (!followerLayer || followerLayer === this.primaryVideoLayer) return;
    const primaryEngine = this.engine;
    const followerEngine = followerLayer.engine;
    if (!primaryEngine || !followerEngine) return;
    // Invert the follower's link to the primary (see followerTargetFrame): a
    // timestamp link maps through real times, a frame link by integer offset.
    // The primary is hidden, so its own voids never matter — clamp to its range
    // and let the readout follow.
    if (followerLayer.linkMode === 'timestamp') {
      const primaryTime = followerEngine.currentTime - followerLayer.temporalOffset;
      primaryEngine.currentTime = Math.max(0, Math.min(primaryEngine.duration, primaryTime));
    } else {
      const lastFrame = Math.max(0, (primaryEngine.numFrames ?? 1) - 1);
      const primaryFrame = followerEngine.currentFrame - Math.round(followerLayer.temporalOffset);
      primaryEngine.seekToFrame(Math.max(0, Math.min(lastFrame, primaryFrame)));
    }
  }

  /** Re-evaluate which playback mode fits and switch to it in place if the
      running one no longer does — called when a video layer's visibility or
      opacity changes, or a video is added or removed, WHILE playing (the mode is
      otherwise chosen once, at play start). Carries the playhead across so
      playback never stops: a second video shown mid solo-play hands off to the
      synchronized loop (which anchors on the primary's current position); the
      last visible video left hands back to that one engine's own play(). A no-op
      when paused — the next startPlayback picks the right mode then. */
  reconcilePlaybackMode() {
    if (!this.isPlaying) return;
    const wantSynced = this.shouldUseSyncedPlayback();
    if (wantSynced && !this.isSyncedPlaying) {
      this.#soloPlayLayer?.engine.pause();
      this.#soloPlayLayer = null;
      this.startSyncedPlayback();
      this.dispatchEvent(new CustomEvent('playback-changed'));
    } else if (!wantSynced && this.isSyncedPlaying) {
      // stopSyncedPlayback settles the primary on the last painted frame, so the
      // handoff resumes from what was on screen rather than an unseen target.
      this.stopSyncedPlayback();
      const visible = this.visibleVideoLayers;
      this.#soloPlayLayer = visible.length === 1 ? visible[0] : this.primaryVideoLayer;
      this.#soloPlayLayer.engine.play();
      this.dispatchEvent(new CustomEvent('playback-changed'));
    } else if (!wantSynced && !this.isSyncedPlaying) {
      // Still solo, but the one visible video may have changed identity (the
      // playing one hidden, another shown). Move native play onto it.
      const visible = this.visibleVideoLayers;
      const desired = visible.length === 1 ? visible[0] : this.primaryVideoLayer;
      if (desired && desired !== this.#soloPlayLayer) {
        this.#soloPlayLayer?.engine.pause();
        this.#soloPlayLayer = desired;
        desired.engine.play();
        this.dispatchEvent(new CustomEvent('playback-changed'));
      }
    }
    // wantSynced && isSyncedPlaying needs nothing: the synced loop already drives
    // every engine through its barrier, so shown videos are already in step and
    // hidden ones stay driven.
  }

  /** Begin driving every engine from one master clock. The clock's zero point
      is fixed on the first driven tick (when a `now` timestamp is in hand), not
      here, so the first frame is not charged the gap between this call and the
      next animation frame. The pacing preference is captured now so it stays
      consistent for the whole run even if the setting is changed mid-playback. */
  startSyncedPlayback() {
    if (this.isSyncedPlaying) return;
    this.isSyncedPlaying = true;
    this.#syncedPacing = getSyncedPlaybackPacing();
    this.#syncedPlayStartWall = null;
    this.#syncedPlayStartTime = null;
    this.#syncedTargetFrame = null;
    this.#syncedFollowerTargets.clear();
    // One before the starting frame, so 'every-frame' pacing (which advances at
    // most one past the last painted) can reach the frame play began on.
    this.#lastPaintedFrame = (this.engine?.currentFrame ?? 0) - 1;
    // A synchronized play supersedes any pending discrete seek, exactly as a
    // single engine's play() does (see invalidateSeekTarget).
    this.invalidateSeekTarget();
  }

  stopSyncedPlayback() {
    if (!this.isSyncedPlaying) return;
    this.isSyncedPlaying = false;
    this.#syncedPlayStartWall = null;
    this.#syncedPlayStartTime = null;
    // Settle the primary on the last frame actually PAINTED, not a later target
    // that was aimed at but never shown — under load ('realtime') the master
    // clock runs ahead of what has been decoded, so without this, pausing would
    // jump the timeline forward onto an unseen frame. Then sync the followers to
    // that settled position so a following step or scrub starts consistent.
    if (this.#lastPaintedFrame >= 0) this.engine?.seekToFrame(this.#lastPaintedFrame);
    this.#syncedTargetFrame = null;
    this.#syncedFollowerTargets.clear();
    this.synchronizeFollowerVideos();
  }

  /** Aim every engine at primary frame `target`: seek the primary there, then
      seek each follower to its matching frame through its own link settings
      (a follower with no frame for this position returns -1 and draws only its
      grey outline). Records what each engine was aimed at in #syncedTargetFrame /
      #syncedFollowerTargets so #syncedBarrierReady can re-check readiness on later
      ticks without re-seeking. */
  #issueSyncedTargets(target) {
    this.engine.seekToFrame(target);
    this.#syncedTargetFrame = target;
    this.#syncedFollowerTargets.clear();
    for (const videoLayer of this.videoLayers) {
      if (videoLayer === this.primaryVideoLayer) continue;
      this.#syncedFollowerTargets.set(videoLayer, this.applyFollowerTarget(videoLayer));
    }
  }

  /** Whether every engine has decoded the frame it was last aimed at, so the
      composite for #syncedTargetFrame is frame-exact across all videos and safe
      to paint. A void follower (-1) has nothing to decode and is always ready. */
  #syncedBarrierReady() {
    return this.videoLayers.every((videoLayer) => {
      // Layers not on screen are not decoded during synced playback (the
      // animation loop skips their update), so they would never "arrive" — and
      // they paint nothing, so the composite does not need them. This is what
      // lets the primary drive the clock while hidden: it is excluded here, so
      // the barrier waits only on the visible follower(s) actually being shown.
      if (!(videoLayer.visible && videoLayer.opacity > 0)) return true;
      const target = videoLayer === this.primaryVideoLayer
        ? this.#syncedTargetFrame
        : this.#syncedFollowerTargets.get(videoLayer);
      return target === -1 || videoLayer.engine.presentedFrame === target;
    });
  }

  /** One tick of synchronized playback, called from the animation loop while
      `isSyncedPlaying`. It aims every engine (the primary included — never
      engine.play()) at one target frame, waits until all of them have decoded it
      (the barrier), paints that exact cross-video composite, and only THEN picks
      the next target from the master clock. Holding the in-flight target until it
      lands — rather than re-seeking to a fresh clock frame every tick — is the
      frame-drop policy: it is what lets any frame reach the screen under load. If
      it re-aimed every tick, the 'realtime' clock would outrun the decoders and
      no single target would ever finish, so nothing would ever paint (the bug
      this replaced). See ARCHITECTURE.md's "Multiple videos" section. */
  driveSyncedPlayback(now) {
    const primary = this.engine;
    if (!primary) { this.stopSyncedPlayback(); return; }
    const lastFrame = Math.max(0, (primary.numFrames ?? 1) - 1);

    if (this.#syncedPlayStartWall === null) {
      this.#syncedPlayStartWall = now;
      this.#syncedPlayStartTime = primary.currentTime;
    }

    // Hold: a target is in flight but not every engine has decoded it yet. Do
    // nothing this tick — do NOT re-seek — and let the decoders keep working
    // (the animation loop already called engine.update on each of them).
    if (this.#syncedTargetFrame !== null && !this.#syncedBarrierReady()) return;

    // The in-flight target (if any) is fully decoded: paint that exact composite.
    if (this.#syncedTargetFrame !== null) {
      if (this.#syncedTargetFrame !== this.#lastPaintedFrame) {
        this.#lastPaintedFrame = this.#syncedTargetFrame;
        this.dispatchEvent(new CustomEvent('frame-changed'));
      }
      this.viewer.requestRender();
    }

    // The clip ends once its last frame has been painted. Loop back to frame 0
    // rather than stopping, matching a single video's own looping playback.
    // Re-anchor the master clock (null start) so the next tick restarts timing at
    // frame 0, and aim every engine there now so the wrap shows frame 0 next.
    if (this.#syncedTargetFrame !== null && this.#syncedTargetFrame >= lastFrame) {
      this.#syncedPlayStartWall = null;
      this.#syncedPlayStartTime = null;
      this.#issueSyncedTargets(0);
      return;
    }

    // Choose the next target from the master clock — elapsed wall-clock time
    // mapped through the primary's own frame↔time table, so neither pacing ever
    // runs faster than real time. 'realtime' jumps straight to wherever the clock
    // has reached, dropping every frame between the last painted and now;
    // 'every-frame' advances at most one frame past the last painted, so nothing
    // is skipped and playback instead falls behind real time until the decoders
    // recover. When they keep up the two are identical — every frame, at real
    // time. frameAtTime never assumes an fps; it binary-searches the real table.
    const masterTime = this.#syncedPlayStartTime + (now - this.#syncedPlayStartWall) / 1000;
    const realtimeFrame = Math.min(lastFrame, primary.frameAtTime(masterTime));
    const nextTarget = this.#syncedPacing === 'every-frame'
      ? Math.min(realtimeFrame, this.#lastPaintedFrame + 1)
      : realtimeFrame;

    // Re-aim only when the clock has moved past the frame just painted; otherwise
    // there is nothing new to decode and the composite on screen still stands.
    if (nextTarget !== this.#syncedTargetFrame) this.#issueSyncedTargets(nextTarget);
  }

  /** Step by `delta` frames; `isRepeat` for a key held down. Tracking mode
      finishes with the current frame first. */
  stepFrame(delta, { isRepeat = false } = {}) {
    if (!this.engine) return;
    if (tracking.deferStep(delta, { isRepeat })) return;
    if (this.isPlaying) this.pausePlayback();
    this.seekToFrame(this.currentFrame + delta);
  }

  /** Seek to the nearest frame after (direction 1) or before (direction -1)
      the current one that has an annotation — on the selected annotation
      layer, or on any annotation layer when none is selected — wrapping
      around from the last such frame to the first and back. Returns whether
      there was one to go to. */
  jumpToAnnotatedFrame(direction) {
    if (!this.engine) return false;
    const selected = this.selectedLayer;
    const layers = this.annotationLayers.includes(selected) ? [selected] : this.annotationLayers;
    const frames = new Set();
    for (const layer of layers) {
      for (const item of layer.items) {
        if (Number.isInteger(item.frame)) frames.add(item.frame);
        if (Number.isInteger(item.startFrame)) frames.add(item.startFrame);
      }
    }
    const sorted = [...frames].sort((first, second) => first - second);
    const target = direction > 0
      ? sorted.find((frame) => frame > this.currentFrame) ?? sorted[0]
      : sorted.reverse().find((frame) => frame < this.currentFrame) ?? sorted[0];
    if (target === undefined || target === this.currentFrame) return false;
    if (this.isPlaying) this.pausePlayback();
    this.seekToFrame(target);
    return true;
  }

  /** Move the selected vertex (or every vertex of the selected shape) by
      (deltaX, deltaY) layer-local units, as one undoable step. Returns whether
      anything was selected that could move. */
  nudgeSelection(deltaX, deltaY) {
    const selection = this.selection;
    if (!selection) return false;
    const layer = this.viewer.layers.find((candidate) => candidate.id === selection.layerId);
    const item = layer?.isEditable ? layer.getItem?.(selection.itemId) : null;
    if (!item?.vertices) return false;
    const beforeSnapshot = layer.snapshotItemGeometry(item.id);
    if (selection.vertexIndex !== null) {
      layer.moveVertexTo(item.id, selection.vertexIndex, {
        x: item.vertices[selection.vertexIndex][0] + deltaX,
        y: item.vertices[selection.vertexIndex][1] + deltaY,
      });
    } else {
      layer.moveItemBy(item.id, { x: deltaX, y: deltaY });
    }
    layer.afterItemDragged?.(this, item.id);
    const afterSnapshot = layer.snapshotItemGeometry(item.id);
    this.undoHistory.execute({
      label: 'Nudge',
      apply: () => layer.restoreItemGeometry(item.id, afterSnapshot),
      revert: () => layer.restoreItemGeometry(item.id, beforeSnapshot),
    });
    this.viewer.requestRender();
    return true;
  }

  /* ---------- Layers ---------- */

  get annotationLayers() {
    return this.viewer.layers.filter((layer) => layer.type in ANNOTATION_LAYER_CONSTRUCTORS);
  }

  /** The annotation layer new items go into (never the video layer). */
  get activeLayer() {
    return this.annotationLayers.find((layer) => layer.id === this.activeLayerId)
      ?? this.annotationLayers[0]
      ?? null;
  }

  /** The layer whose details are shown below the canvas — may be any layer,
      including the video layer. */
  get selectedLayer() {
    return this.viewer.layers.find((layer) => layer.id === this.activeLayerId)
      ?? this.activeLayer;
  }

  setActiveLayer(layerId) {
    // A no-op re-selection must not dispatch: the tab bar rebuilds its DOM on
    // every 'layers-changed' event, and doing that on the first click of a
    // double-click (to rename a tab already selected) would detach the very
    // element the second click and dblclick are about to land on.
    if (layerId === this.activeLayerId) return;
    this.activeLayerId = layerId;
    this.dispatchEvent(new CustomEvent('layers-changed'));
  }

  /** The layer new items of this type would go into — the active layer if it
      matches, else the first layer of that type — or null when none exists.
      Never creates a layer, so it is safe to call on every pointer move. */
  findAnnotationLayerForType(type) {
    const active = this.activeLayer;
    if (active?.type === type) return active;
    return this.annotationLayers.find((layer) => layer.type === type) ?? null;
  }

  targetLayerForType(type) {
    return this.findAnnotationLayerForType(type) ?? this.addAnnotationLayer(type);
  }

  /** Reorder the document's layer list to match the viewer's stack order
      (called after layer tabs are dragged into a new order). */
  synchronizeDocumentLayerOrder() {
    const annotationOrderIds = this.annotationLayers.map((layer) => layer.id);
    const documentLayerById = new Map(
      this.annotationDocument.layers.map((documentLayer) => [documentLayer.id, documentLayer]));
    this.annotationDocument.layers = annotationOrderIds
      .map((id) => documentLayerById.get(id))
      .filter((documentLayer) => documentLayer !== undefined);
    this.markDocumentChanged();
  }

  /**
   * Add an annotation layer of the given type. With a pluginId, the layer is
   * that plugin's: same storage type, but built by the plugin so it carries
   * the plugin's annotation logic and settings.
   */
  addAnnotationLayer(type, { pluginId = null } = {}) {
    const plugin = pluginId === null ? null : findPlugin(pluginId);
    const documentLayer = {
      id: newId(), type,
      name: plugin
        ? `${plugin.name} ${this.annotationLayers.filter((layer) => layer.plugin?.id === plugin.id).length + 1}`
        : `${type[0].toUpperCase()}${type.slice(1)} ${this.annotationLayers.filter((layer) => layer.type === type).length + 1}`,
      visible: true, opacity: 1,
      transform: { scale: 1, offsetX: 0, offsetY: 0 },
      // Each layer has its own label registry: classes for points and shapes,
      // event types for frame events.
      ...(type === 'coordinates' ? { classes: [] } : {}),
      ...(type === 'frames' ? { eventTypes: [] } : {}),
      items: [],
    };
    if (plugin) {
      const url = pluginUrl(plugin.id);
      documentLayer.plugin = { id: plugin.id, ...(url ? { url } : {}), options: {} };
    }
    const viewLayer = this.#createViewLayer(documentLayer);
    this.undoHistory.execute({
      label: 'Add layer',
      apply: () => {
        this.annotationDocument.layers.push(documentLayer);
        this.viewer.addLayer(viewLayer);
        this.dispatchEvent(new CustomEvent('layers-changed'));
      },
      revert: () => {
        this.annotationDocument.layers = this.annotationDocument.layers
          .filter((layer) => layer.id !== documentLayer.id);
        this.viewer.removeLayer(viewLayer);
        this.dispatchEvent(new CustomEvent('layers-changed'));
      },
    });
    return viewLayer;
  }

  removeAnnotationLayer(layerId) {
    const viewLayer = this.annotationLayers.find((layer) => layer.id === layerId);
    const documentLayer = this.annotationDocument.layers.find((layer) => layer.id === layerId);
    if (!viewLayer || !documentLayer) return;
    const documentIndex = this.annotationDocument.layers.indexOf(documentLayer);
    const viewerIndex = this.viewer.layers.indexOf(viewLayer);
    this.undoHistory.execute({
      label: 'Delete layer',
      apply: () => {
        this.annotationDocument.layers.splice(this.annotationDocument.layers.indexOf(documentLayer), 1);
        this.viewer.removeLayer(viewLayer);
        if (this.activeLayerId === layerId) this.activeLayerId = null;
        if (this.selection?.layerId === layerId) this.setSelection(null);
        this.dispatchEvent(new CustomEvent('layers-changed'));
      },
      revert: () => {
        this.annotationDocument.layers.splice(documentIndex, 0, documentLayer);
        this.viewer.addLayer(viewLayer, viewerIndex);
        this.dispatchEvent(new CustomEvent('layers-changed'));
      },
    });
  }

  #layersWarnedAboutMissingPlugin = new WeakSet();

  #createViewLayer(documentLayer) {
    const pluginId = documentLayer.plugin?.id ?? null;
    const plugin = pluginId === null ? null : findPlugin(pluginId);
    // Warned about once per layer: the toast stays until dismissed, and layers
    // are rebuilt whenever any plugin arrives.
    if (pluginId !== null && !plugin && !this.#layersWarnedAboutMissingPlugin.has(documentLayer)) {
      this.#layersWarnedAboutMissingPlugin.add(documentLayer);
      // A document written by a build that had this plugin. Its annotations are
      // ordinary items, so open them on a plain layer of the storage type and
      // keep the plugin field so re-exporting does not drop it.
      const sourceUrl = documentLayer.plugin.url ?? rememberedPluginUrl(pluginId);
      const pluginName = rememberedPluginName({ url: sourceUrl, id: pluginId });
      const details = [pluginName ? pluginId : null,
        sourceUrl ? `from ${displayPluginAddress(sourceUrl)}` : null].filter(Boolean).join(', ');
      this.showToast(`Layer "${documentLayer.name}" needs the "${pluginName ?? pluginId}" plugin`
        + `${details ? ` (${details})` : ''}, which is not loaded, so it opened as a plain layer. `
        + 'Open Settings and check your plugins list.',
      {
        kind: 'warning',
        action: { label: 'Open Settings', onSelect: () => this.openSettings({ flashPlugins: true }) },
      });
    }
    // The extra `this` (app) argument is only read by CoordinatesLayer (to look
    // up the document's integer-coordinate convention); the other constructors,
    // and every plugin built on one of them, take it and silently ignore it.
    const viewLayer = plugin
      ? plugin.createViewLayer(documentLayer, this)
      : new ANNOTATION_LAYER_CONSTRUCTORS[documentLayer.type](documentLayer, this);
    // Record the layer's own default for showing other frames' items (a
    // plugin's, say) in the document straight away, so a file saved before
    // the setting is ever touched keeps it — even when opened later without
    // the plugin.
    if (documentLayer.type === 'coordinates') {
      documentLayer.offFrameOpacity = viewLayer.offFrameOpacity;
    }
    // Panel edits (name/visibility/opacity/transform, plugin options) flow back
    // to the document.
    viewLayer.addEventListener('layer-changed', () => {
      documentLayer.name = viewLayer.name;
      documentLayer.visible = viewLayer.visible;
      documentLayer.opacity = viewLayer.opacity;
      documentLayer.transform = { ...viewLayer.transform };
      if (documentLayer.type === 'coordinates') {
        documentLayer.allowFractionalCoordinates = viewLayer.allowFractionalCoordinates;
        documentLayer.offFrameOpacity = viewLayer.offFrameOpacity;
      }
      if (viewLayer.plugin) {
        documentLayer.plugin = {
          ...documentLayer.plugin, id: viewLayer.plugin.id, options: { ...viewLayer.options },
        };
      }
      this.markDocumentChanged();
    });
    return viewLayer;
  }

  /** Drop all annotation view layers and rebuild them from the document. */
  rebuildAnnotationLayersFromDocument() {
    for (const layer of [...this.annotationLayers]) this.viewer.removeLayer(layer);
    for (const documentLayer of this.annotationDocument.layers) {
      this.viewer.addLayer(this.#createViewLayer(documentLayer));
    }
    this.activeLayerId = null;
    this.setSelection(null);
    this.dispatchEvent(new CustomEvent('layers-changed'));
  }

  /* ---------- Tools ---------- */

  toolRegistry = Object.fromEntries(
    [panTool, pointTool, polylineTool, lineTool].map((tool) => [tool.id, tool]));

  setActiveTool(toolId) {
    // A null toolId means "no tool selected" — a canvas drag then pans the view.
    const tool = toolId === null ? null : this.toolRegistry[toolId];
    if (toolId !== null && !tool) return;   // unknown tool id
    if (tool === this.activeTool) return;   // already in this state
    this.activeTool?.deactivate?.(this);
    this.activeTool = tool;
    tool?.activate?.(this);
    this.viewer.stageCanvas.style.cursor = tool ? (tool.cursor ?? 'default') : 'grab';
    this.dispatchEvent(new CustomEvent('tool-changed'));
    this.viewer.requestRender();
  }

  /* ---------- Document lifecycle ---------- */

  markDocumentChanged() {
    this.setHasUnsavedChanges(true);
    this.dispatchEvent(new CustomEvent('document-changed'));
    this.viewer.requestRender();
  }

  /** Flag (or clear) unsaved changes; announced as 'unsaved-changes-changed'. */
  setHasUnsavedChanges(hasUnsavedChanges) {
    if (this.hasUnsavedChanges === hasUnsavedChanges) return;
    this.hasUnsavedChanges = hasUnsavedChanges;
    this.dispatchEvent(new CustomEvent('unsaved-changes-changed'));
  }

  /** Save the annotations in this browser (localStorage), keyed by the open
      media (the primary video, or the anchoring image), for restoring the
      next time that media is opened. Saving happens only on request. */
  saveAnnotationsInBrowser() {
    const mediaInformation = this.mediaInformation;
    if (!mediaInformation) {
      this.showToast('Open the video or image first: saved annotations are kept per media file.',
        { kind: 'error' });
      return;
    }
    if (!saveAutosave(autosaveKey(mediaInformation), this.annotationDocument, mediaInformation)) {
      this.showToast('Could not save in this browser (storage full or disabled). Export instead.',
        { kind: 'error' });
      return;
    }
    this.setHasUnsavedChanges(false);
    this.showToast(`Saved annotations in this browser for ${mediaInformation.name}.`);
  }

  /** Remove every annotation, keeping the layers, classes and event types,
      as one undoable command. */
  clearAnnotations() {
    const layers = this.annotationDocument.layers.filter((layer) => layer.items.length > 0);
    if (layers.length === 0) return;
    // In place: each view layer shares its item list with the document.
    const removedItems = layers.map((layer) => layer.items.slice());
    this.setSelection(null);
    this.undoHistory.execute({
      label: 'Clear annotations',
      apply: () => { for (const layer of layers) layer.items.length = 0; },
      revert: () => {
        layers.forEach((layer, index) => { layer.items.length = 0; layer.items.push(...removedItems[index]); });
      },
    });
  }

  /** Replace the document with one being opened (imported or restored), first
      offering to bring in any plugin its layers need that is not loaded (see
      missing-plugins-prompt.js); layers whose plugin still is not here open as
      plain layers. */
  async openDocument(annotationDocument) {
    await resolveMissingPlugins(this, {
      findMissing: () => missingPluginsOf(annotationDocument),
      waitForPluginLoads,
    });
    this.replaceDocument(annotationDocument);
  }

  replaceDocument(annotationDocument) {
    this.annotationDocument = annotationDocument;
    this.undoHistory.clear();
    this.rebuildAnnotationLayersFromDocument();
    this.markDocumentChanged();
  }

  /* ---------- Keyboard plumbing ---------- */

  addKeyHandler(handler) { this.#keyHandlers.push(handler); }

  runKeyHandlers(event) {
    return this.#keyHandlers.some((handler) => handler(event));
  }

  isTypingTarget(event) {
    const element = event.target;
    return element instanceof HTMLInputElement
      || element instanceof HTMLTextAreaElement
      || element instanceof HTMLSelectElement
      || (element instanceof HTMLElement && element.isContentEditable);
  }

  showToast(message, options = {}) {
    // Replaced by initializeToasts; fallback for very early errors.
    console.log(`[toast:${options.kind ?? 'info'}] ${message}`);
  }

  /** Dismiss the messages about media that could not be opened, now that some
      media has loaded. */
  dismissMediaLoadFailureToasts() {
    // Replaced by initializeToasts; before that there are no toasts to dismiss.
  }
}

/* ================== Bootstrap ================== */

const app = new Application();
window.exactVideoAnnotator = app;   // console access for debugging

const stageCanvas = document.getElementById('stage-canvas');
const stageContainer = document.getElementById('stage-container');
const videoHost = document.getElementById('video-host');
const dropHint = document.getElementById('drop-hint');
const dropHintContent = document.getElementById('drop-hint-content');
const indexingStatus = document.getElementById('indexing-status');
const hoveredPixelLabel = document.getElementById('hovered-pixel-label');

// The drop hint is shown at its largest font size unless that would take up
// more than these fractions of the canvas's width or height, in which case
// it shrinks just enough to fit. Less of the height, so a short, wide canvas
// still leaves room above and below it; phones get more of both, having so
// little room to begin with.
const DROP_HINT_LARGEST_FONT_SIZE_PIXELS = 24;
const DROP_HINT_LARGEST_CANVAS_WIDTH_FRACTION = 0.75;
const DROP_HINT_LARGEST_CANVAS_HEIGHT_FRACTION = 0.6;
const DROP_HINT_LARGEST_CANVAS_FRACTION_ON_TOUCH_DEVICES = 0.9;
const touchDeviceQuery = window.matchMedia('(hover: none) and (pointer: coarse)');

// Shrinking in proportion to the overflow lands close but not exactly on
// target: system fonts set small text slightly wider for its size than large
// text. A few more measured corrections settle it.
const DROP_HINT_FITTING_PASSES = 4;

/** Size the drop hint to the canvas still in view: #drop-hint's own box,
    which leaves out whatever the sliding panel has been raised over (see
    #drop-hint in style.css), so the hint shrinks as the panel rises.
    Everything in it scales with its font size (see #drop-hint-content), so
    measuring it at the largest size says roughly how far it has to shrink. */
function fitDropHintToVisibleCanvas() {
  const onTouchDevice = touchDeviceQuery.matches;
  const largestWidth = dropHint.clientWidth * (onTouchDevice
    ? DROP_HINT_LARGEST_CANVAS_FRACTION_ON_TOUCH_DEVICES : DROP_HINT_LARGEST_CANVAS_WIDTH_FRACTION);
  const largestHeight = dropHint.clientHeight * (onTouchDevice
    ? DROP_HINT_LARGEST_CANVAS_FRACTION_ON_TOUCH_DEVICES : DROP_HINT_LARGEST_CANVAS_HEIGHT_FRACTION);
  let fontSize = DROP_HINT_LARGEST_FONT_SIZE_PIXELS;
  for (let pass = 0; pass < DROP_HINT_FITTING_PASSES; pass++) {
    dropHintContent.style.fontSize = `${fontSize}px`;
    const contentWidth = dropHintContent.offsetWidth;
    const contentHeight = dropHintContent.offsetHeight;
    if (contentWidth === 0 || contentHeight === 0) return;   // hidden
    const shrinkFactor = Math.min(largestWidth / contentWidth, largestHeight / contentHeight);
    if (shrinkFactor >= 1) return;
    fontSize *= shrinkFactor;
  }
  dropHintContent.style.fontSize = `${fontSize}px`;
}
new ResizeObserver(fitDropHintToVisibleCanvas).observe(dropHint);
touchDeviceQuery.addEventListener('change', fitDropHintToVisibleCanvas);
document.fonts.ready.then(fitDropHintToVisibleCanvas);

app.viewer = new Viewer(stageCanvas);

/** Which world pixel the cursor is over — a property of the canvas itself,
    not of whatever media layer happens to be loaded, so it shows regardless
    of whether a video is open. Cleared on pointerleave, below. */
function updateHoveredPixelLabel(worldPoint) {
  // Before any media is open there are no pixels to point at.
  if (app.mediaLayers.length === 0) { hoveredPixelLabel.textContent = ''; return; }
  const pixelX = Math.floor(worldPoint.x);
  const pixelY = Math.floor(worldPoint.y);
  hoveredPixelLabel.textContent = `x=${pixelX}, y=${pixelY}`;
}
stageCanvas.addEventListener('pointerleave', () => { hoveredPixelLabel.textContent = ''; });

// Where the mouse last was over the canvas, in client coordinates (null once
// it leaves), for the s key. Kept in client coordinates rather than world
// ones so a zoom or pan since the last move is still accounted for.
let lastCanvasPointerClientPosition = null;
stageCanvas.addEventListener('pointermove', (event) => {
  lastCanvasPointerClientPosition = { clientX: event.clientX, clientY: event.clientY };
});
stageCanvas.addEventListener('pointerleave', () => { lastCanvasPointerClientPosition = null; });

app.viewer.toolDelegate = {
  onPointerDown: (worldPoint, event) => {
    // No tool selected: a canvas drag pans the view (the viewer takes over the
    // move/up of this pointer once panning has begun).
    if (!app.activeTool) { app.viewer.beginPanFromPointerEvent(event); return; }
    app.activeTool.onPointerDown?.(app, worldPoint, event);
  },
  onPointerMove: (worldPoint, event) => {
    updateHoveredPixelLabel(worldPoint);
    app.activeTool?.onPointerMove?.(app, worldPoint, event);
  },
  onPointerUp: (worldPoint, event) => app.activeTool?.onPointerUp?.(app, worldPoint, event),
  onPointerCancel: (worldPoint, event) => app.activeTool?.onPointerCancel?.(app, worldPoint, event),
  onDoubleClick: (worldPoint, event) => app.activeTool?.onDoubleClick?.(app, worldPoint, event),
};

// A single click on empty canvas (one that neither moved far enough to pan
// nor landed on an annotation) goes to the coordinates layer's
// handleCanvasClick hook whatever the active tool, after the tool has handled
// the press itself: tools decide what a double-click adds, and plugins'
// clicks work the same with every tool. With the pan tool or no tool, it
// first deselects — the drawing tools deselect on such a click themselves
// (unless they are mid-shape), but the pan tool hands every empty press
// straight to the viewer's pan and so never sees it end.
const CLICK_MOVEMENT_LIMIT_SCREEN_PIXELS = 4;
let canvasPress = null;   // { clientX, clientY, onAnnotation }, or null
stageCanvas.addEventListener('pointerdown', (event) => {
  if (event.button !== 0 || !event.isPrimary) { canvasPress = null; return; }
  const layer = app.findAnnotationLayerForType('coordinates');
  const worldPoint = app.viewer.worldFromPointerEvent(event);
  canvasPress = { clientX: event.clientX, clientY: event.clientY,
                  onAnnotation: Boolean(layer?.visible && hitTestLayer(app, layer, worldPoint)) };
}, { capture: true });
stageCanvas.addEventListener('click', (event) => {
  const press = canvasPress;
  canvasPress = null;
  if (!press || press.onAnnotation || event.button !== 0) return;
  if (Math.hypot(event.clientX - press.clientX, event.clientY - press.clientY)
      > CLICK_MOVEMENT_LIMIT_SCREEN_PIXELS) return;
  if (!app.activeTool || app.activeTool.id === 'pan') app.setSelection(null);
  const layer = app.findAnnotationLayerForType('coordinates');
  if (layer?.visible) layer.handleCanvasClick?.(app, app.viewer.worldFromPointerEvent(event), event);
});
/* ---------- Pixel shape ---------- */

// World units are the loaded media's stored pixels. When every loaded video and
// image shares one pixel shape, the viewer shows world units at that shape (an
// anamorphic video appears as intended and the pixel grid outlines its real,
// non-square pixels). Media disagreeing about the shape cannot all be shown
// correctly on one grid, so the viewer falls back to square world units — each
// medium drawn at its stored pixel counts — and says so. See "Pixel shape" in
// ARCHITECTURE.md.
const pixelShapeByMediaLayer = new Map();   // layer -> the pixel shape last reconciled

function reconcileWorldPixelShape() {
  const mediaLayers = app.mediaLayers;
  let mediaChanged = false;
  for (const layer of mediaLayers) {
    if (pixelShapeByMediaLayer.get(layer) !== layer.pixelAspectRatio) mediaChanged = true;
  }
  pixelShapeByMediaLayer.clear();
  for (const layer of mediaLayers) pixelShapeByMediaLayer.set(layer, layer.pixelAspectRatio);

  const distinctShapes = new Set(pixelShapeByMediaLayer.values());
  const shapesAgree = distinctShapes.size <= 1;
  app.viewer.setPixelAspectRatio(shapesAgree ? (distinctShapes.values().next().value ?? 1) : 1);
  // Warn only when something just arrived (or changed shape) and caused or
  // joined a disagreement, not on every later layer change while it lasts.
  if (!shapesAgree && mediaChanged) {
    const kinds = app.imageLayers.length > 0 ? 'Videos and images' : 'Videos';
    app.showToast(`${kinds} with different pixel shapes were loaded! Displaying all `
      + `${kinds.toLowerCase()} with square pixels — some videos will appear stretched.`,
    { kind: 'warning' });
  }
}
app.viewer.addEventListener('layers-changed', reconcileWorldPixelShape);

app.viewer.setOverlayPainter((context, renderState) => {
  drawPixelGrid(context, renderState);
  app.activeTool?.drawOverlay?.(context, renderState);
});

initializeToasts(app, document.getElementById('toast-container'));
initializeTransport(app, document.getElementById('transport-container'));
initializeLayerTabs(app, document.getElementById('layer-tabs-container'));
initializeLayerDetail(app, document.getElementById('layer-detail-container'));
initializeClassManager(app, document.getElementById('class-manager-container'));
initializeAnnotationsTable(app, document.getElementById('annotations-table-container'));
initializeAnnotationContextMenu(app, stageCanvas);
initializeSettingsModal(app, document.getElementById('settings-button'));
initializeHelpModal(app, document.getElementById('help-button'));
initializeAccountControl(app, document.getElementById('account-control'),
  document.getElementById('login-button'));
initializeEventHotkeys(app);

// Start syncing preferences to the Firebase backend when signed in. Purely
// additive: it wires itself to auth state and does nothing until the user logs
// in, and the app stays fully functional signed-out or if the backend is
// unreachable. Called after the UI is built so that values adopted from the
// cloud on sign-in reach subscribers that are already listening.
initializeSync();

// `r` re-fits the selected annotation on a plugin layer that can fit (the line
// fitter). Registered after the event hotkeys so a user-defined event key named
// `r` keeps winning; it also does nothing unless a fittable item is selected.
app.addKeyHandler((event) => {
  if (event.key !== 'r' && event.key !== 'R') return false;
  return refitSelectedItem(app);
});

/* ---------- Plugins loaded from a URL ---------- */

// Plugins in the user's installed list (Settings → Plugins) load at startup and
// whenever the list gains one. A `?plugin=<folder URL>` parameter (repeatable)
// loads one for this visit only, after the user agrees to run its code — a
// link should not be able to run code here unasked. A plugin from a link wins
// over an installed one with the same id, so a link can try out another copy
// of it. See plugin-loader.js.
const pluginLoads = new Map();        // url (and whether from a link) -> the promise of its load
const pluginLoadErrors = new Map();   // url -> the message of its last failed load
const APPROVED_PLUGIN_URLS_KEY = 'exact-video-annotator.approvedPluginUrls';
let offeredGitHubReconnect = false;

function loadPluginAndReport(url, { fromLink = false } = {}) {
  const loadKey = `${fromLink ? 'link' : 'installed'} ${url}`;
  if (pluginLoads.has(loadKey)) return pluginLoads.get(loadKey);
  const load = (async () => {
    try {
      const { descriptor, replaced, kept } = await loadPluginFromUrl(app, url, { fromLink });
      pluginLoadErrors.delete(url);
      // Say which copy is in use when a link's plugin and another share an id.
      const linkFolder = fromLink ? (replaced && url) : kept;
      const otherFolder = fromLink ? replaced : url;
      if (linkFolder) {
        app.showToast(`Using the "${descriptor.name ?? descriptor.id}" plugin from `
          + `${displayPluginAddress(linkFolder)} (this page's link) instead of the one from `
          + `${displayPluginAddress(otherFolder)}.`);
      }
    } catch (error) {
      pluginLoads.delete(loadKey);   // so it is retried, e.g. after connecting GitHub
      if (error instanceof GitHubConnectionNeededError) {
        // Not an error to report: ask once per visit to reconnect instead.
        pluginLoadErrors.set(url, 'the GitHub connection has expired');
        offerGitHubReconnect();
        return;
      }
      const message = error.message ?? String(error);
      pluginLoadErrors.set(url, message);
      const name = rememberedPluginName({ url });
      app.showToast(`Could not load the ${name ? `"${name}" ` : ''}plugin from `
        + `${displayPluginAddress(url)}: ${message}`, { kind: 'error' });
    }
  })();
  pluginLoads.set(loadKey, load);
  return load;
}

/** Settles once no plugin is mid-load. */
async function waitForPluginLoads() {
  await Promise.allSettled([...pluginLoads.values()]);
}

/** The plugins a document's layers need that are not registered, each with the
    names of its layers, where it comes from, and why it last failed to load. */
function missingPluginsOf(annotationDocument) {
  const missing = new Map();
  for (const layer of annotationDocument.layers) {
    const id = layer.plugin?.id;
    if (!id || findPlugin(id)) continue;
    if (!missing.has(id)) {
      // A document need not record where its plugin comes from; this browser
      // may remember.
      const url = layer.plugin.url ?? rememberedPluginUrl(id);
      missing.set(id, { id, url, layerNames: [], error: url ? pluginLoadErrors.get(url) ?? null : null });
    }
    missing.get(id).layerNames.push(layer.name);
  }
  return [...missing.values()];
}

/** Private plugins in the installed list are waiting for a GitHub connection.
    Ask to reconnect — once per visit, and not over another open dialog (the
    missing-plugins box makes the same offer itself). */
function offerGitHubReconnect() {
  if (offeredGitHubReconnect || document.querySelector('dialog[open]')) return;
  offeredGitHubReconnect = true;
  showGitHubReconnectPrompt(app);
}

function loadInstalledPlugins() {
  for (const url of getInstalledPlugins()) loadPluginAndReport(url);
}

// Layers opened before their plugin arrived were built as plain layers; now
// that it is here, rebuild them as the plugin's.
pluginRegistryEvents.addEventListener('plugin-registered', (event) => {
  const { id } = event.detail.descriptor;
  if (app.annotationDocument.layers.some((layer) => layer.plugin?.id === id)) {
    app.rebuildAnnotationLayersFromDocument();
  }
});

loadInstalledPlugins();
subscribeInstalledPlugins(loadInstalledPlugins);
// Settings fires this after connecting GitHub, so private plugins that failed
// for want of a session load now.
app.addEventListener('plugin-sources-changed', loadInstalledPlugins);

for (const url of new URLSearchParams(window.location.search).getAll('plugin')) {
  let approved = [];
  try { approved = JSON.parse(localStorage.getItem(APPROVED_PLUGIN_URLS_KEY)) ?? []; } catch { /* none */ }
  if (!approved.includes(url)) {
    const agreed = window.confirm(`This link asks to load a plugin from\n\n${url}\n\n`
      + 'A plugin runs its own code in this page, with access to your annotations. '
      + 'Only continue if you trust where it comes from.');
    if (!agreed) continue;
    try {
      localStorage.setItem(APPROVED_PLUGIN_URLS_KEY, JSON.stringify([...approved, url]));
    } catch { /* not remembered; asked again next time */ }
  }
  loadPluginAndReport(url, { fromLink: true });
}

app.rebuildAnnotationLayersFromDocument();
app.setActiveTool('pan');

/* ---------- Video loading ---------- */

/** Whether the drop hint invites a first piece of media: shown only while
    nothing — no video and no image — is open. Panning and zooming, and the
    hovered pixel readout, are off for that same stretch, as there is
    nothing yet to look around in. */
function updateDropHint() {
  const anyMediaOpen = app.mediaLayers.length > 0;
  dropHint.classList.toggle('hidden', anyMediaOpen);
  // Hidden, it could not be measured when the canvas last changed size.
  if (!anyMediaOpen) fitDropHintToVisibleCanvas();
  app.viewer.navigationEnabled = anyMediaOpen;
  if (!anyMediaOpen) hoveredPixelLabel.textContent = '';
}
updateDropHint();

/* ---------- Media loading: shared across video and image ----------

   A video layer and an image layer are two kinds of MEDIA layer, and the app
   treats them the same way whenever the behavior is about "media": where a
   newly opened one sits in the stack, its opacity, and the "a video/image is
   already loaded" prompt. The helpers here express that shared logic once; the
   two kind-specific loaders below (loadVideoSource / loadImageSource) call into
   it. Only the timeline is video-specific and lives with the video code. */

// Still-image formats every browser decodes natively through
// createImageBitmap. TIFF is deliberately absent — no browser decodes it
// without a JavaScript decoder — and would be a separate, larger addition.
const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'];

/** Whether a dropped or picked file looks like a still image we can open. The
    file's MIME type is the primary signal; the extension is the fallback for
    the platforms and drops that hand over a blank type. */
function isImageFile(file) {
  const type = (file.type || '').toLowerCase();
  if (type.startsWith('image/')) return true;
  const name = (file.name || '').toLowerCase();
  return IMAGE_EXTENSIONS.some((extension) => name.endsWith(extension));
}

/** Which kind of media layer a dropped or picked file opens as. An animated GIF
    is a clip, not a picture: the engine indexes and decodes it frame by frame
    like any video, so it gets a timeline and exact frame numbers. A GIF with a
    single frame stays a still image. isAnimatedGif decides from the file's
    bytes (reading only as far as a second frame), so a GIF with a misleading
    name or type is still caught. */
async function mediaKindOf(file) {
  if (!isImageFile(file)) return 'video';
  return await isAnimatedGif(file) ? 'video' : 'image';
}

/** Where a freshly opened media layer goes in the stack: directly above the
    topmost media already open (media sit together beneath the annotation
    layers), or index 0 when nothing is open. Combined with the reversed-media
    paint order (viewer.js), this puts the newcomer BEHIND the current front —
    the same rule videos have always followed, now shared by images. */
function mediaInsertionIndex() {
  const mediaIndexes = app.viewer.layers
    .map((layer, index) => (layer.isMedia ? index : -1))
    .filter((index) => index !== -1);
  return mediaIndexes.length > 0 ? mediaIndexes[mediaIndexes.length - 1] + 1 : 0;
}

/** Dim a media layer that is joining media already on screen so both show
    through, exactly as a second video has always done: the newcomer drops to
    75%, and the first time a companion joins (exactly two media now) the one
    already there drops from a full 100% to 75% too. A layer the user has
    already dialed to some other opacity is left alone; a third-or-later layer
    only dims itself. */
function dimJoiningMediaLayer(mediaLayer) {
  mediaLayer.setOpacity(0.75);
  const others = app.mediaLayers.filter((layer) => layer !== mediaLayer);
  if (others.length === 1 && others[0].opacity === 1) others[0].setOpacity(0.75);
}

/** Offer to restore annotations saved in this browser for this media file (with
    the Save button) — a video or an
    image, keyed by its name + size. Restores only into an EMPTY document, so
    opening media never clobbers annotations already on screen: whichever piece
    of media is opened first seeds the document, and later ones only add their
    picture. (At a fresh first-video load the document is empty anyway, so this
    guard changes nothing there; it matters when an image with annotations is
    already open and a video with its own autosave then joins.) */
function offerAutosaveRestore(mediaInformation) {
  if (!mediaInformation) return;
  const documentHasItems = app.annotationDocument.layers
    .some((layer) => layer.items.length > 0);
  if (documentHasItems) return;
  const autosaved = loadAutosave(autosaveKey(mediaInformation));
  if (autosaved && autosaved.document.layers.some((layer) => layer.items.length > 0)) {
    app.openDocument(autosaved.document).then(() => {
      app.setHasUnsavedChanges(false);
      app.showToast(`Restored the annotations saved in this browser (${autosaved.savedAt ?? 'unknown time'}). Import a file to replace them.`);
    });
  }
}

/** Open a still image as a new media layer. It joins the stack exactly as a
    video does — inserted behind the current front, dimmed when it joins other
    media — because an image is media too; the only thing it never does is drive
    the timeline. The image draws on every frame regardless of the scrubber, so
    it stays on screen whether or not a video is open. A `replaceMediaLayer` in
    the meta swaps out that layer first (the "Replace" choice, which may be
    swapping out a video). */
async function loadImageSource(source, { name, sizeBytes, replaceMediaLayer = null }) {
  let bitmap;
  try {
    // A File the browser is blocked from reading would otherwise reach the toast
    // as a decode error, so check it can be read first (as the video engine does).
    if (typeof source !== 'string') {
      try {
        await source.slice(0, 1).arrayBuffer();
      } catch (readError) {
        console.error('Image could not be read.', readError);
        app.showToast(readError?.name === 'NotFoundError'
          ? 'This file could not be found. It may have been moved, renamed, or deleted.'
          : 'The browser was blocked from reading this file. If it\'s a link or a '
            + 'shortcut, try loading the original file instead.',
        { kind: 'error', sticky: true, dismissOnMediaLoad: true });
        return;
      }
    }
    // A Blob/File decodes directly; a URL string is fetched first. Images are
    // small next to the byte-range videos, so reading the whole file is fine.
    const blob = typeof source === 'string' ? await (await fetch(source)).blob() : source;
    bitmap = await createImageBitmap(blob);
  } catch (error) {
    console.error('Image failed to load.', error);
    app.showToast(`Could not open ${name}: ${error?.message ?? error}`,
      { kind: 'error', dismissOnMediaLoad: true });
    return;
  }

  // Replace swaps out the single open media (of either kind) before this one
  // joins, so the newcomer loads as if it were the first media.
  if (replaceMediaLayer && app.mediaLayers.includes(replaceMediaLayer)) {
    app.closeMediaLayer(replaceMediaLayer.id);
  }

  const imageLayer = new ImageLayer(bitmap, { name });
  imageLayer.mediaSource = source;
  imageLayer.mediaInformation = {
    name, sizeBytes: sizeBytes ?? null, width: bitmap.width, height: bitmap.height,
  };
  app.viewer.addLayer(imageLayer, mediaInsertionIndex());

  const isFirstMedia = app.mediaLayers.length === 1;
  if (isFirstMedia) {
    app.viewer.fitToContent();
    // The first media seeds the document — offer this image's autosaved
    // annotations, exactly as the first video does. Later media add only a
    // picture, so they never restore (and a replace deliberately keeps the
    // annotations already on screen).
    if (!replaceMediaLayer) offerAutosaveRestore(imageLayer.mediaInformation);
  } else {
    dimJoiningMediaLayer(imageLayer);
  }
  updateDropHint();
  app.dismissMediaLoadFailureToasts();
  app.setActiveLayer(imageLayer.id);
  app.dispatchEvent(new CustomEvent('layers-changed'));
}

/** Each engine presents into its own canvas + <video> pair, held by a
    per-video host <div> inside the offscreen #video-host container (the
    engine sizes its canvas backing store from its parent, so each host gets
    a real size — set by VideoLayer to the video's native resolution). */
function createEngineHost() {
  const hostElement = document.createElement('div');
  hostElement.className = 'video-engine-host';
  const engineCanvas = document.createElement('canvas');
  const engineVideoElement = document.createElement('video');
  engineVideoElement.muted = true;
  engineVideoElement.playsInline = true;
  hostElement.append(engineCanvas, engineVideoElement);
  videoHost.appendChild(hostElement);
  return { hostElement, engineCanvas, engineVideoElement };
}

/** Load a video as a NEW layer on top of any videos already open. The first
    video loaded becomes the primary (drives the transport and the meaning of
    annotation frame indices); later ones become followers seeked to match it.
    Re-dropping a clip that is already open simply opens another layer of it —
    two copies of one clip at different temporal offsets is a legitimate way
    to compare moments. */
async function loadVideoSource(source, { name, sizeBytes, replaceMediaLayer = null }) {
  // Ties this load's indexing progress to its own status line, and lets a
  // video closed mid-index silence the pass still reading its file
  // (destroying an engine does not stop an index pass already underway).
  const loadIdentifier = ++mostRecentLoadIdentifier;
  activeLoadIdentifiers.add(loadIdentifier);
  const { hostElement, engineCanvas, engineVideoElement } = createEngineHost();
  try {
    showIndexingStatus(loadIdentifier, name, { fraction: 0, framesFound: 0, etaMs: 0 });
    const engine = await createBestEngine(source, {
      canvas: engineCanvas, video: engineVideoElement,
      // We read and display exact source-pixel values for annotation, never a
      // smoothed approximation of them — the engine defaults to smoothing on
      // (right for a typical video player, wrong for us).
      imageSmoothingEnabled: false,
      // Annotation coordinates index STORED pixels, and the viewer applies an
      // anamorphic video's pixel shape itself (see "Pixel shape" in
      // ARCHITECTURE.md), so the engine's canvas must hold the stored shape:
      // one stored pixel per canvas pixel in the videoWidth × videoHeight host.
      applyPixelAspectRatio: false,
      // Hand back a playable engine as soon as the opening frames have been
      // certified, and keep indexing the rest underneath it, rather than making
      // someone wait for the last byte of a long clip before they can annotate
      // its first second. Every frame number reported is still exact and
      // permanent — only the SET of nameable frames grows — so an annotation
      // written now against frame 412 keeps meaning that picture. See the
      // engine README's "Playing while the index is still being built".
      playWhileIndexing: true,
      onProgress: (progress) => {
        if (activeLoadIdentifiers.has(loadIdentifier)) {
          showIndexingStatus(loadIdentifier, name, progress);
        }
      },
    });
    attachEngine(engine, { name, sizeBytes, source, hostElement, loadIdentifier, replaceMediaLayer });
  } catch (error) {
    activeLoadIdentifiers.delete(loadIdentifier);
    clearIndexingStatus(loadIdentifier);
    hostElement.remove();
    reportVideoLoadFailure(error,
      { introduction: `Could not open ${name}:`, dismissOnMediaLoad: true });
  }
}

/** Load a video or an image, minding whatever media is already open. `kind` is
    'video' or 'image'; `meta` carries { name, sizeBytes }. */
function loadMediaSource(source, meta, kind) {
  if (kind === 'image') loadImageSource(source, meta);
  else loadVideoSource(source, meta);
}

/** Decide how the media the user just dropped or opened — a video OR an image —
    should join the workspace, then load it. With nothing open it is simply the
    first media. With two or more media already open, a new one always makes a
    new layer — there is no single one to replace. With exactly one open, the
    "How to load a second image/video" setting decides: 'new-layer' (stack
    it), 'replace' (swap out that one, of either kind), or 'prompt' (ask each
    time, offering to remember the answer). A canceled prompt loads nothing. Videos and images are treated
    identically here — the prompt just names the kind already open. */
async function loadMediaIntoWorkspace(source, meta, kind) {
  const openMedia = app.mediaLayers;
  if (openMedia.length !== 1) {
    loadMediaSource(source, meta, kind);
    return;
  }
  let behavior = getSecondMediaBehavior();
  if (behavior === 'prompt') {
    const answer = await promptForSecondMediaChoice(openMedia[0].type);
    if (!answer) return;
    behavior = answer.choice;
    if (answer.save) setSecondMediaBehavior(behavior);
  }
  loadMediaSource(source, behavior === 'replace'
    ? { ...meta, replaceMediaLayer: openMedia[0] }
    : meta, kind);
}

/** A load refusal arrives from the engine (v2.4+) as an UnplayableClipError: a
    message composed to be shown to a person, plus structured fields — reason,
    codec, nativeErrorMessage and friends — meant for the program and the
    console, not the toast (see the engine README). The message explains itself
    and runs a few sentences; for an undecodable codec it ends with the ffmpeg
    re-encode command that fixes it. So it gets a sticky toast the user
    dismisses when done reading, rather than one racing an eight-second timer.
    Anything else thrown (including everything from pre-2.4 engines) still has
    only a message never written for users, which keeps the old lead-in.
    `dismissOnMediaLoad` is for a chosen file that did not open, whose message
    is moot once other media loads; the decoder of an already open file failing
    leaves it off. */
function reportVideoLoadFailure(error, { introduction, dismissOnMediaLoad = false } = {}) {
  console.error('Video failed to load.', error);
  if (error?.name !== 'UnplayableClipError') {
    app.showToast(`${introduction ?? 'Could not open the video:'} ${error?.message ?? error}`,
      { kind: 'error', dismissOnMediaLoad });
    return;
  }
  // The engine prefixes messages with the throwing function's name
  // ("createBestEngine: this clip…") for console readers; a toast reads better
  // without it, recapitalized.
  const composedMessage = String(error.message).replace(/^\w+: /, '');
  const displayMessage = composedMessage.charAt(0).toUpperCase() + composedMessage.slice(1);
  app.showToast(introduction ? `${introduction} ${displayMessage}` : displayMessage,
    { kind: 'error', sticky: true, dismissOnMediaLoad });
}

/* ---------- Indexing progress ---------- */

// Numbers loads, so each video's indexing progress writes its own status line
// and a video closed mid-index can silence the pass still reading its file.
let mostRecentLoadIdentifier = 0;
const activeLoadIdentifiers = new Set();

// One status line per video whose index pass is still running, keyed by load
// identifier — two clips indexing at once would otherwise fight over a single
// line. Each is attributed to its video by name.
const indexingStatusLines = new Map();

function formatIndexingEta(milliseconds) {
  // etaMs is 0 at the very start and at the end, where it means "no estimate"
  // rather than "no time left".
  if (!milliseconds) return '';
  const seconds = Math.round(milliseconds / 1000);
  if (seconds < 60) return ` (~${seconds} s left)`;
  return ` (~${Math.round(seconds / 60)} min left)`;
}

function showIndexingStatus(loadIdentifier, name, progress) {
  let line = indexingStatusLines.get(loadIdentifier);
  if (!line) {
    line = document.createElement('div');
    indexingStatusLines.set(loadIdentifier, line);
    indexingStatus.appendChild(line);
    indexingStatus.hidden = false;
  }
  const percent = Math.round((progress.fraction ?? 0) * 100);
  const frames = progress.framesFound ?? 0;
  line.textContent =
    `${name}: indexing… ${percent}% · ${frames.toLocaleString()} frames so far${formatIndexingEta(progress.etaMs)}`;
}

function clearIndexingStatus(loadIdentifier) {
  const line = indexingStatusLines.get(loadIdentifier);
  if (!line) return;
  indexingStatusLines.delete(loadIdentifier);
  line.remove();
  if (indexingStatusLines.size === 0) indexingStatus.hidden = true;
}

/** Forget a closed video's load: its indexing status line comes down and any
    index pass still reading its file loses the right to write one. */
function releaseVideoLoad(videoLayer) {
  if (videoLayer.loadIdentifier === null) return;
  activeLoadIdentifiers.delete(videoLayer.loadIdentifier);
  clearIndexingStatus(videoLayer.loadIdentifier);
}

/** The video's facts as the engine currently knows them. While the index is
    still growing these describe the certified prefix, not the whole clip —
    numberOfFrames is a floor and durationSeconds is the time indexed so far —
    which is why `frameIndexState` travels with them into the export instead of
    letting a partial count pass for a total. Rebuilt on every index event, so
    an export taken after the pass finishes carries the finished numbers. */
function videoInformationFromEngine(engine, { name, sizeBytes }) {
  return {
    name,
    sizeBytes: sizeBytes ?? null,
    numberOfFrames: engine.numFrames,
    // Mean rate, provenance only — frame indices are the source of truth.
    frameRate: engine.duration ? Number((engine.numFrames / engine.duration).toFixed(3)) : null,
    frameIndexIsExact: engine.frameIndexIsExact,
    // 'complete' | 'growing' | 'truncated'. The native tier reports none, and
    // only ever hands back a finished index.
    frameIndexState: engine.frameIndexState ?? 'complete',
    durationSeconds: engine.duration,
    declaredDurationSeconds: engine.expectedDuration || null,
    width: engine.videoWidth,
    height: engine.videoHeight,
    // Width ÷ height of one stored pixel: 1 unless the video is anamorphic,
    // in which case width/height (and every annotation coordinate) count
    // stored pixels that are shown this many times as wide as they are tall.
    pixelAspectRatio: engine.pixelAspectRatio || 1,
  };
}

/** Whether this engine still speaks for this layer: the layer is still open
    (in the viewer) and the engine has not been replaced by decode recovery.
    Every listener wired by wireEngineEvents guards on it, since a destroyed
    engine's index pass and throttled dispatches can outlive both. */
function engineIsCurrent(videoLayer, engine) {
  return videoLayer.engine === engine && app.viewer.layers.includes(videoLayer);
}

/** Wire one engine's index and error events to its video layer. Called for a
    freshly loaded engine and again for a replacement engine after decode
    recovery. */
function wireEngineEvents(videoLayer, engine) {
  // The index publishes certified prefixes as it goes; each one moves the frame
  // count, the duration and the scrubber's geometry, so refresh the facts and
  // tell the panels. Publishes can arrive faster than a DOM rebuild is worth,
  // hence the throttle — but a settled index is dispatched immediately, since
  // that is the edge the readout changes color on.
  let lastIndexDispatchMilliseconds = 0;
  let pendingIndexDispatch = null;
  const refreshIndexFacts = ({ immediate }) => {
    if (!engineIsCurrent(videoLayer, engine)) return;
    videoLayer.mediaInformation = videoInformationFromEngine(engine, videoLayer.mediaInformation);
    clearTimeout(pendingIndexDispatch);
    const sinceLast = performance.now() - lastIndexDispatchMilliseconds;
    if (!immediate && sinceLast < INDEX_EVENT_THROTTLE_MILLISECONDS) {
      pendingIndexDispatch = setTimeout(() => refreshIndexFacts({ immediate: true }),
        INDEX_EVENT_THROTTLE_MILLISECONDS - sinceLast);
      return;
    }
    lastIndexDispatchMilliseconds = performance.now();
    // A follower pinned at the end of its growing index may be able to reach
    // its target frame now that more of its clip is indexed.
    if (videoLayer !== app.primaryVideoLayer) app.synchronizeFollowerVideos();
    app.dispatchEvent(new CustomEvent('index-changed'));
  };

  // Complete and truncated are both ends of the pass: nothing more is coming,
  // so the progress line goes away and the panels get the final numbers now
  // rather than at the end of a throttle window.
  const settleIndex = () => {
    if (!engineIsCurrent(videoLayer, engine)) return;
    clearIndexingStatus(videoLayer.loadIdentifier);
    refreshIndexFacts({ immediate: true });
  };

  engine.addEventListener('indexextended', () => refreshIndexFacts({ immediate: false }));
  engine.addEventListener('indexcomplete', settleIndex);
  engine.addEventListener('indextruncated', settleIndex);

  engine.addEventListener('errormessage', (event) => {
    if (!engineIsCurrent(videoLayer, engine)) return;
    const detail = event.detail ?? {};
    if (!detail.message) return;
    const videoName = videoLayer.mediaInformation?.name ?? videoLayer.name;
    // The source itself can no longer be read (engine v2.8+): rebuilding on it
    // would only fail again, so ask for the file instead.
    if (detail.sourceUnavailable) {
      reportUnreadableVideoSource(videoLayer, detail.message);
      return;
    }
    // An index that stopped early is flagged fatal too, but it is not a dead
    // decoder: the frames already published stay exact and keep playing, and
    // rebuilding on the native tier would only re-scan the same container —
    // which that tier refuses a partial result from anyway. Say so and keep
    // the engine we have.
    if (detail.incomplete) {
      app.showToast(`${videoName}: ${detail.message}`, { kind: 'warning' });
      return;
    }
    if (detail.fatal) recoverFromFatalPlaybackFailure(videoLayer, detail);
    else app.showToast(`${videoName}: ${detail.message}`, { kind: 'warning' });
  });
}

function attachEngine(engine, { name, sizeBytes, source, hostElement, loadIdentifier, replaceMediaLayer = null }) {
  // A replace swaps out the single open media (a video OR an image). The
  // incoming engine is already certified (loadVideoSource threw before reaching
  // here if the load failed), so close the outgoing media now and let this one
  // load along the very same path fresh first media takes. A replace's one
  // difference is the autosave restore below: the annotations already on screen
  // are deliberately kept, now reading against the new video's frames.
  if (replaceMediaLayer && app.mediaLayers.includes(replaceMediaLayer)) {
    app.closeMediaLayer(replaceMediaLayer.id);
  }

  const videoLayer = new VideoLayer(engine, hostElement, { name });
  videoLayer.mediaSource = source;
  videoLayer.loadIdentifier = loadIdentifier;
  videoLayer.mediaInformation = videoInformationFromEngine(engine, { name, sizeBytes });
  if (engine.frameIndexState !== 'growing') clearIndexingStatus(loadIdentifier);

  // Media stacks together beneath the annotation layers; a new one goes behind
  // the current front (shared with images — see mediaInsertionIndex).
  app.viewer.addLayer(videoLayer, mediaInsertionIndex());
  wireEngineEvents(videoLayer, engine);
  // A change to this video's visibility or opacity can change which playback mode
  // fits (showing a hidden second video should turn solo play into synced, and
  // vice versa), so re-evaluate on every change to the layer while it is playing.
  videoLayer.addEventListener('layer-changed', () => app.reconcilePlaybackMode());

  // Timeline ownership is video-only: this video becomes the primary if no
  // video was open (even when an image already was — the image never drove the
  // timeline). Being the first MEDIA of the whole workspace is a separate
  // question that governs the view and the document, and generalizes to images.
  const isFirstMedia = app.mediaLayers.length === 1;
  const becomesPrimary = app.primaryVideoLayer === null;
  if (becomesPrimary) app.primaryVideoLayer = videoLayer;

  if (isFirstMedia) {
    app.viewer.fitToContent();
    // The first media seeds the document — offer this video's autosaved
    // annotations. A replace keeps the annotations already on screen instead.
    if (!replaceMediaLayer) offerAutosaveRestore(app.mediaInformation);
  } else {
    // Joining media already on screen: dim like any additional media layer.
    dimJoiningMediaLayer(videoLayer);
  }
  // A brand-new follower (a primary video was already open) starts on the frame
  // matching the primary's playhead.
  if (!becomesPrimary) app.synchronizeFollowerVideos();
  updateDropHint();
  app.dismissMediaLoadFailureToasts();

  if (engine.frameIndexIsExact === false) {
    app.showToast(`${name}: this clip could not be indexed — frame numbers are approximate.`,
      { kind: 'warning' });
  }

  // A freshly loaded video starts out as the selected layer, so its tab
  // highlights and its facts appear in the detail panel. (Set after any
  // autosave restore, which resets the selected layer.)
  app.setActiveLayer(videoLayer.id);

  app.dispatchEvent(new CustomEvent('video-loaded'));
  app.dispatchEvent(new CustomEvent('frame-changed'));
}

/** An engine can pass load-time checks and still fail mid-stream (see the
    engine README): rebuild that one video on the native tier at the same
    playhead, keeping the layer itself (id, tab, transform, link settings).
    Worth doing even when it was on the native tier already, because a fresh
    <video> element plays again. */
async function recoverFromFatalPlaybackFailure(videoLayer, detail) {
  const frameBeforeFailure = videoLayer.engine.currentFrame;
  const videoName = videoLayer.mediaInformation?.name ?? videoLayer.name;
  const wasOnFallbackPlayer = videoLayer.engine.tier !== 'webcodecs';
  let explanation = 'the video decoder failed mid-stream; switching to the fallback player…';
  if (wasOnFallbackPlayer) {
    explanation = detail.inexact
      ? 'the frame numbers stopped matching the picture, so the video was reloaded.'
      : 'this browser failed to play the video, so it was reloaded. If this keeps '
        + 'happening, update the browser or try another one.';
  }
  const message = `${videoName}: ${explanation}`;
  // Going back to the same frame can fail the same way at once: say it once.
  if (!(videoLayer.playbackFailureToast?.isConnected
      && videoLayer.playbackFailureToast.textContent === message)) {
    videoLayer.playbackFailureToast = app.showToast(message, { kind: 'warning' });
  }
  try {
    videoLayer.engine.destroy();
    const engine = await createBestEngine(videoLayer.mediaSource, {
      canvas: videoLayer.hostElement.querySelector('canvas'),
      video: videoLayer.hostElement.querySelector('video'),
      prefer: 'native',
      imageSmoothingEnabled: false,
      applyPixelAspectRatio: false,   // stored-pixel canvas; see loadVideoSource
    });
    if (!app.viewer.layers.includes(videoLayer)) {   // closed while rebuilding
      engine.destroy();
      return;
    }
    installReplacementEngine(videoLayer, engine, frameBeforeFailure);
  } catch (error) {
    reportVideoLoadFailure(error, {
      introduction: wasOnFallbackPlayer
        ? `${videoName}: the video could not be reloaded.`
        : `${videoName}: the fallback player also failed.`,
    });
  }
}

/** Swap a rebuilt engine into an open video layer, keeping the layer itself
    (id, tab, transform, link settings), and put it back on `frame`. */
function installReplacementEngine(videoLayer, engine, frame) {
  videoLayer.replaceEngine(engine);
  // A relinked file can be a different video with a different pixel shape.
  reconcileWorldPixelShape();
  videoLayer.mediaInformation = videoInformationFromEngine(engine, videoLayer.mediaInformation);
  wireEngineEvents(videoLayer, engine);
  engine.seekToFrame(frame);
  if (videoLayer === app.primaryVideoLayer) {
    app.dispatchEvent(new CustomEvent('video-loaded'));
    app.dispatchEvent(new CustomEvent('frame-changed'));
    app.dispatchEvent(new CustomEvent('index-changed'));
  }
}

/** The engine can no longer read this video's source: its file was moved,
    renamed, deleted, or changed on disk after it was opened, or its URL stopped
    answering. The engine has stopped for good, and rebuilding it on the same
    source would only fail again, so unlike a dead decoder this is not
    recovered from automatically. For a local file, offer to choose it again —
    a browser gives no way to follow a File to its new name. */
function reportUnreadableVideoSource(videoLayer, message) {
  const videoName = videoLayer.mediaInformation?.name ?? videoLayer.name;
  const text = `${videoName}: ${message}`;
  if (typeof videoLayer.mediaSource === 'string') {
    app.showToast(text, { kind: 'error', sticky: true });
    return;
  }
  app.showToast(text, {
    kind: 'error',
    action: { label: 'Choose file…', onSelect: () => chooseRelinkedVideoFile(videoLayer) },
  });
}

function chooseRelinkedVideoFile(videoLayer) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = mediaFileInput.accept;
  input.addEventListener('change', () => {
    const file = input.files?.[0];
    if (file && app.viewer.layers.includes(videoLayer)) relinkVideoLayer(videoLayer, file);
  });
  input.click();
}

/** Rebuild a video layer's engine on a newly chosen file, in place, at the
    frame it was on — the annotations keep reading against it unchanged. A file
    of a different size is probably not the same video, so say so. */
async function relinkVideoLayer(videoLayer, file) {
  const frameBeforeFailure = videoLayer.engine.currentFrame;
  const previousSizeBytes = videoLayer.mediaInformation?.sizeBytes;
  // The old engine's index pass may still be reporting on its old status line.
  if (videoLayer.loadIdentifier !== null) {
    activeLoadIdentifiers.delete(videoLayer.loadIdentifier);
    clearIndexingStatus(videoLayer.loadIdentifier);
  }
  const loadIdentifier = ++mostRecentLoadIdentifier;
  activeLoadIdentifiers.add(loadIdentifier);
  try {
    showIndexingStatus(loadIdentifier, file.name, { fraction: 0, framesFound: 0, etaMs: 0 });
    videoLayer.engine.destroy();
    const engine = await createBestEngine(file, {
      canvas: videoLayer.hostElement.querySelector('canvas'),
      video: videoLayer.hostElement.querySelector('video'),
      imageSmoothingEnabled: false,   // exact source pixels; see loadVideoSource
      applyPixelAspectRatio: false,   // stored-pixel canvas; see loadVideoSource
      playWhileIndexing: true,
      onProgress: (progress) => {
        if (activeLoadIdentifiers.has(loadIdentifier)) {
          showIndexingStatus(loadIdentifier, file.name, progress);
        }
      },
    });
    if (!app.viewer.layers.includes(videoLayer)) {   // closed while rebuilding
      engine.destroy();
      activeLoadIdentifiers.delete(loadIdentifier);
      clearIndexingStatus(loadIdentifier);
      return;
    }
    videoLayer.mediaSource = file;
    videoLayer.loadIdentifier = loadIdentifier;
    videoLayer.mediaInformation = { ...videoLayer.mediaInformation, name: file.name, sizeBytes: file.size };
    if (engine.frameIndexState !== 'growing') clearIndexingStatus(loadIdentifier);
    installReplacementEngine(videoLayer, engine, frameBeforeFailure);
    app.dismissMediaLoadFailureToasts();
    if (videoLayer !== app.primaryVideoLayer) app.synchronizeFollowerVideos();
    if (previousSizeBytes != null && previousSizeBytes !== file.size) {
      app.showToast(`${file.name} is not the same size as the file it replaces, so it may be `
        + 'a different video; annotations may not line up with it.', { kind: 'warning' });
    }
  } catch (error) {
    activeLoadIdentifiers.delete(loadIdentifier);
    clearIndexingStatus(loadIdentifier);
    reportVideoLoadFailure(error,
      { introduction: `Could not open ${file.name}:`, dismissOnMediaLoad: true });
  }
}

/* ---------- Animation loop ---------- */

let lastReportedFrame = -1;
let lastReportedSeekPending = false;
let lastReportedPaused = true;

function animationTick(now) {
  // Asked for first, so that nothing thrown below can stop the loop for good.
  requestAnimationFrame(animationTick);
  // A video being rebuilt (after a playback failure, or onto a relinked file)
  // holds a destroyed engine until its replacement is installed, and reading
  // its frame would throw. Skip the tick until it is back.
  if (app.videoLayers.some((videoLayer) => !videoLayer.engine.ready)) return;
  const engine = app.engine;
  // While playing, a video not contributing pixels (hidden or fully
  // transparent) is not worth decoding — most importantly the primary when it
  // is hidden but still driving the synced master clock: its playhead advances
  // through a free seekToFrame (so currentFrame and the readouts follow), and
  // skipping its update() keeps the engine from decoding frames that will never
  // be shown. When paused, everything is updated: a hidden layer's playhead is
  // static then, so update() is a cheap no-op that keeps its index/canvas
  // bookkeeping fresh.
  const contributingLayers = app.isPlaying ? new Set(app.visibleVideoLayers) : null;
  for (const videoLayer of app.videoLayers) {
    if (contributingLayers && !contributingLayers.has(videoLayer)) continue;
    videoLayer.engine.update(now);
    // The frame actually painted on screen can lag behind currentFrame: on the
    // WebCodecs tier currentFrame lands the instant a seek is requested, before
    // the target frame is necessarily decoded. Repaint off presentedFrame too,
    // so a seek that stalls mid-decode — the primary's or a follower's still
    // catching up — gets its canvas caught up once the stall clears, instead
    // of sitting on the previous frame until some unrelated action (a pan, a
    // hotkey) requests a render for its own reasons.
    if (videoLayer.engine.presentedFrame !== videoLayer.lastReportedPresentedFrame) {
      videoLayer.lastReportedPresentedFrame = videoLayer.engine.presentedFrame;
      // During synchronized playback the composite must reach the canvas only
      // once EVERY engine has its target frame; a single follower's seek landing
      // must not paint a half-updated frame. driveSyncedPlayback owns that
      // barrier-gated repaint, so suppress the per-engine one while it runs.
      if (!app.isSyncedPlaying) app.viewer.requestRender();
    }
    // Playback pinned at the last indexed frame is the one state nothing else
    // announces: the frame stops changing, so 'frame-changed' goes quiet, and
    // the engine is neither paused nor at the end of the clip. (Watched per
    // engine: the transport chip reads the primary's flag off this event.)
    if (!!videoLayer.engine.waitingForIndex !== !!videoLayer.lastReportedWaitingForIndex) {
      videoLayer.lastReportedWaitingForIndex = !!videoLayer.engine.waitingForIndex;
      app.dispatchEvent(new CustomEvent('index-changed'));
    }
  }
  if (app.isSyncedPlaying) {
    // The app-driven master clock owns seeking every engine, the barrier, the
    // gated repaint, and the frame-changed/playback-changed it dispatches — so
    // the single-engine bookkeeping below is skipped while it runs.
    app.driveSyncedPlayback(now);
  } else if (engine) {
    // When a follower is the one playing (native fast path), keep the primary's
    // clock on it before reading currentFrame, so the readouts track it.
    app.trailClockToSoloFollower();
    if (engine.currentFrame !== lastReportedFrame) {
      lastReportedFrame = engine.currentFrame;
      app.dispatchEvent(new CustomEvent('frame-changed'));
      app.viewer.requestRender();
    }
    // The engine whose own clock is running is the one startPlayback played —
    // the primary in the ordinary case, but a visible follower on the native
    // fast path. Its `paused` (not the primary's, which never played there) is
    // what says whether playback is still going.
    const drivingEngine = app.soloPlaybackEngine ?? engine;
    if (!drivingEngine.paused) app.invalidateSeekTarget();
    if (app.isSeekPending !== lastReportedSeekPending) {
      lastReportedSeekPending = app.isSeekPending;
      app.updateSeekPendingDisplay();
    }
    // Playback that ends on its own — the playhead reaching the end of the
    // clip — pauses the engine without anyone calling togglePlayback, so the
    // pause would otherwise go unannounced (the play button would stay in its
    // playing state, and follower videos would never take their catch-up
    // seek). Announcing a pause twice is harmless; missing one is not.
    if (drivingEngine.paused !== lastReportedPaused) {
      lastReportedPaused = drivingEngine.paused;
      app.dispatchEvent(new CustomEvent('playback-changed'));
    }
    if (!drivingEngine.paused) app.viewer.requestRender();
  }
  app.viewer.renderIfNeeded({
    // While synced playback runs, the primary is seeked to the in-flight target
    // (ahead of the painted composite under load), so align overlays/annotations
    // to the frame actually on screen — see app.syncedPaintedFrame.
    frame: app.isSyncedPlaying ? app.syncedPaintedFrame : app.currentFrame,
    frameFloat: app.isSyncedPlaying ? app.syncedPaintedFrame : (engine?.currentFrameFloat ?? 0),
    selection: app.selection,
    hover: app.hover,
    document: app.annotationDocument,
    isSeekPendingDisplay: app.isSeekPendingDisplay,
    primaryVideoLayer: app.primaryVideoLayer,
  });
}
requestAnimationFrame(animationTick);

/* ---------- Follower videos trail the primary's playhead ----------
   On each discrete frame change while nothing is playing (a step, a scrub tick,
   a table-row jump) and on every pause, each follower is seeked to its matching
   frame. Synchronized playback (more than one VISIBLE WebCodecs video) instead
   drives every follower itself, tick by tick, from driveSyncedPlayback — so
   these catch-up seeks stay out of its way while it runs. The single-video fast
   path plays just the one visible engine; the resync is gated on !isPlaying (not
   on the primary being paused) so that playing a lone visible follower does not
   trip this and yank it back to the hidden primary's frame. */

app.addEventListener('frame-changed', () => {
  if (app.engine && !app.isPlaying) app.synchronizeFollowerVideos();
});
app.addEventListener('playback-changed', () => {
  if (app.engine && !app.isPlaying) app.synchronizeFollowerVideos();
});

/* ---------- Undo/redo buttons ---------- */

const undoButton = document.getElementById('undo-button');
const redoButton = document.getElementById('redo-button');
app.undoHistory.addEventListener('history-changed', () => {
  undoButton.disabled = !app.undoHistory.canUndo;
  redoButton.disabled = !app.undoHistory.canRedo;
  undoButton.title = app.undoHistory.nextUndoLabel
    ? `Undo ${app.undoHistory.nextUndoLabel} (Cmd/Ctrl+Z)` : 'Undo (Cmd/Ctrl+Z)';
  app.markDocumentChanged();
});
undoButton.addEventListener('click', () => app.undoHistory.undo());
redoButton.addEventListener('click', () => app.undoHistory.redo());

/* ---------- Toolbar ---------- */

const toolButtons = [...document.querySelectorAll('#tool-rail button[data-tool]')];
// Number keys follow position in the tool rail — '1' for the first button
// (pan, at the top), increasing going down. index.html writes them out (in
// data-hotkey and the title) so the corner labels show from the first paint;
// this warns if a rail edit ever leaves them out of order. '0' is reserved for
// the scroll-to-details button further down the rail (see
// reflectScrollToggle); a tool rail with more than this many tools simply
// leaves the rest without a number key.
const MAXIMUM_NUMBERED_TOOLS = 9;
const toolHotkeys = new Map();
toolButtons.forEach((button, index) => {
  const hotkey = button.dataset.hotkey;
  const expectedHotkey = index < MAXIMUM_NUMBERED_TOOLS ? String(index + 1) : undefined;
  if (hotkey !== expectedHotkey) {
    console.warn(`Tool rail button "${button.dataset.tool}" has hotkey "${hotkey}" `
      + `in index.html, but its position calls for "${expectedHotkey}".`);
  }
  if (hotkey) toolHotkeys.set(button.dataset.tool, hotkey);
});
// Preserved so an unavailable button's hotkey tooltip can be restored once a
// matching layer exists again.
for (const button of toolButtons) button.dataset.baseTitle = button.title;

function toolIsAvailable(toolId) {
  const requiredType = TOOL_REQUIRED_LAYER_TYPE[toolId];
  return !requiredType || app.annotationLayers.some((layer) => layer.type === requiredType);
}

// Pressing (or holding) the already-active tool's button or hotkey used to
// fall back to pan; now that every tool pans on its own (an empty-space drag
// always pans, regardless of active tool), there is nothing useful to fall
// back to. It just blinks the button's background instead, acknowledging the
// press without changing anything — starting the instant the mouse/key goes
// down and lasting exactly as long as it's held, with a floor so even the
// briefest tap still reads as a visible blink.
const TOOL_BLINK_MINIMUM_DURATION_MILLISECONDS = 50;

// Each button tracks its own blink start time (or none), so a mouse blink and
// a keyboard blink on two different buttons never interfere with each other.
function beginToolBlink(button) {
  if (button.toolBlinkStartTime !== undefined) return;   // already blinking
  button.toolBlinkStartTime = Date.now();
  button.classList.add('tool-blink');
}

function endToolBlink(button) {
  const startTime = button.toolBlinkStartTime;
  if (startTime === undefined) return;
  button.toolBlinkStartTime = undefined;
  const remaining = TOOL_BLINK_MINIMUM_DURATION_MILLISECONDS - (Date.now() - startTime);
  if (remaining <= 0) button.classList.remove('tool-blink');
  else setTimeout(() => button.classList.remove('tool-blink'), remaining);
}

for (const button of toolButtons) {
  const toolId = button.dataset.tool;
  const requiredType = TOOL_REQUIRED_LAYER_TYPE[toolId];

  // The blink itself starts on mousedown and ends on mouseup or on the
  // cursor leaving the button — not on 'click', which only fires once the
  // press is already fully over.
  button.addEventListener('mousedown', () => {
    if (toolIsAvailable(toolId) && app.activeTool?.id === toolId) beginToolBlink(button);
  });
  button.addEventListener('mouseup', () => endToolBlink(button));
  button.addEventListener('mouseleave', () => endToolBlink(button));

  button.addEventListener('click', () => {
    if (!toolIsAvailable(toolId)) {
      app.showToast(
        `Requires a ${layerTypeDisplayName(requiredType)} layer: Right-click to create one`,
        { kind: 'warning' });
      return;
    }
    if (app.activeTool?.id === toolId) return;   // already blinking, nothing else to do
    // Switch to a matching layer first, if the active one isn't already of the
    // required type, so the tool draws into the layer it just switched to.
    if (requiredType) {
      const targetLayer = app.findAnnotationLayerForType(requiredType);
      if (targetLayer && app.activeLayer?.id !== targetLayer.id) app.setActiveLayer(targetLayer.id);
    }
    app.setActiveTool(toolId);
  });

  if (requiredType) {
    button.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      if (toolIsAvailable(toolId)) return;
      const layer = app.addAnnotationLayer(requiredType);
      app.setActiveLayer(layer.id);
      app.setActiveTool(toolId);
    });
  }
}

function reflectActiveTool() {
  for (const button of toolButtons) {
    button.classList.toggle('active-tool', button.dataset.tool === app.activeTool?.id);
  }
}
app.addEventListener('tool-changed', reflectActiveTool);
// The initial tool is set during bootstrap, before this listener exists, so sync
// the button highlight once now (otherwise 'pan' stays unhighlighted at load).
reflectActiveTool();

function reflectToolAvailability() {
  for (const button of toolButtons) {
    const toolId = button.dataset.tool;
    const requiredType = TOOL_REQUIRED_LAYER_TYPE[toolId];
    if (!requiredType) continue;
    const available = toolIsAvailable(toolId);
    button.classList.toggle('rail-button-unavailable', !available);
    button.title = available
      ? button.dataset.baseTitle
      : `Requires a ${layerTypeDisplayName(requiredType)} layer: Right-click to create one`;
  }
}
app.addEventListener('layers-changed', reflectToolAvailability);
reflectToolAvailability();

/* The paintbrush (segmentation) button has no backing tool yet — pixel-wise
   painting is not implemented, regardless of whether a Segmentation layer
   exists, so it always shows the same message rather than participating in
   the generic tool-availability machinery above (index.html marks it
   rail-button-unavailable from the start). */
const paintToolButton = document.getElementById('paint-tool-button');
function announcePaintNotImplemented() {
  app.showToast("Pixel painting isn't implemented yet.", { kind: 'warning' });
}
paintToolButton.addEventListener('click', announcePaintNotImplemented);
paintToolButton.addEventListener('contextmenu', (event) => {
  event.preventDefault();
  announcePaintNotImplemented();
});

document.getElementById('fit-view-button').addEventListener('click', () => app.viewer.fitToContent());

/* ---------- Annotation-mode toggle (frame-anchored vs frame-agnostic) ---------- */

const frameAgnosticToggle = document.getElementById('frame-agnostic-toggle');
frameAgnosticToggle.addEventListener('click', () => {
  app.setAnnotationMode(app.annotationMode === 'agnostic' ? 'anchored' : 'agnostic');
});
function reflectAnnotationMode() {
  const agnostic = app.annotationMode === 'agnostic';
  frameAgnosticToggle.classList.toggle('mode-active', agnostic);
  frameAgnosticToggle.title = agnostic
    ? 'Frame-agnostic mode on: new annotations apply across all frames (a)'
    : 'Frame-agnostic mode off: new annotations anchor to the current frame (a)';
}
app.addEventListener('annotation-mode-changed', reflectAnnotationMode);
reflectAnnotationMode();

const tracking = initializeTracking(app, document.getElementById('tracking-toggle'));
initializeUndoNavigation(app, {
  isNavigatedElsewhere: (command) => tracking.followsHistory(command),
  beforeGoingToFrame: (frame) => tracking.leaveFrameAlone(frame),
});

/* ---------- Sliding panel toggle (bottom of the tool rail) ---------- */

// The panel opens by scrolling the page (see #viewport-section in style.css),
// so "open" just means scrolled down.
const firstScreenFit = initializeFirstScreenFit(document.getElementById('viewport-section'));
const slidingPanel = document.getElementById('sliding-panel');
const scrollToggleButton = document.getElementById('scroll-toggle-button');

// The canvas fills whatever the panel's transport and layer tabs leave of
// the first screen (see #stage-container in style.css).
const transportContainer = document.getElementById('transport-container');
const layerTabsContainer = document.getElementById('layer-tabs-container');
function reflectSlidingPanelHeaderHeight() {
  const headerHeight = layerTabsContainer.getBoundingClientRect().bottom
    - transportContainer.getBoundingClientRect().top;
  const viewportSection = document.getElementById('viewport-section');
  viewportSection.style.setProperty('--sliding-panel-header-height', `${headerHeight}px`);
  viewportSection.classList.add('sliding-panel-header-measured');
}
const slidingPanelHeaderObserver = new ResizeObserver(reflectSlidingPanelHeaderHeight);
slidingPanelHeaderObserver.observe(transportContainer);
slidingPanelHeaderObserver.observe(layerTabsContainer);

// "Closed" means only the first screen is in view, give or take a few
// pixels. That is not the same as a scroll position of 0: on mobile, the
// first screen stays pinned above the browser's bottom bar for a little way
// down the page (see first-screen-fit.js).
const SCROLL_TOP_THRESHOLD_PIXELS = 4;

function isSlidingPanelClosed() {
  return firstScreenFit.pixelsScrolledPastFirstScreen() <= SCROLL_TOP_THRESHOLD_PIXELS;
}

/** The scroll position at which the panel covers the whole canvas, its top
    edge just below the sticky toolbar. Aims for where the panel will be once
    scrolling has grown the first screen to its full height (see
    first-screen-fit.js), not where it is now. */
function fullyOpenScrollTop() {
  const toolbarHeight = document.getElementById('toolbar').offsetHeight;
  return slidingPanel.getBoundingClientRect().top + window.scrollY
    + firstScreenFit.pixelsLeftToGrow() - toolbarHeight;
}

// How far open the panel was (0 to 1 of the way to covering the whole
// canvas) when the toggle last closed it, so the next press reopens it to the
// same place. A fraction rather than pixels so it survives window resizes.
// Null until the toggle has closed it once: then the panel opens to half the
// window (see halfWindowScrollTop).
let openFractionWhenLastClosed = null;

// However little was remembered, the toggle opens the panel at least this
// far: a bit more than the transport and layer tabs are tall together.
const MINIMUM_TOGGLE_OPENING_PIXELS = 100;

/** The scroll position at which the panel's top edge sits halfway down the
    window. */
function halfWindowScrollTop() {
  const toolbarHeight = document.getElementById('toolbar').offsetHeight;
  return Math.max(0, fullyOpenScrollTop() + toolbarHeight - window.innerHeight / 2);
}

function reflectScrollToggle() {
  const closed = isSlidingPanelClosed();
  // The arrow SVG points down by default; rotate it 180° to point up, the
  // way the panel will move.
  scrollToggleButton.classList.toggle('pointing-up', closed);
  scrollToggleButton.title = closed ? 'Show the details panel (0)' : 'Hide the details panel (0)';
}

scrollToggleButton.addEventListener('click', () => {
  if (isSlidingPanelClosed()) {
    const fullyOpen = fullyOpenScrollTop();
    const target = openFractionWhenLastClosed === null
      ? halfWindowScrollTop()
      : openFractionWhenLastClosed * fullyOpen;
    window.scrollTo({
      top: Math.min(fullyOpen, Math.max(MINIMUM_TOGGLE_OPENING_PIXELS, target)),
      behavior: 'smooth',
    });
  } else {
    openFractionWhenLastClosed = Math.min(1, window.scrollY / fullyOpenScrollTop());
    scrollToTop();
  }
});

// Dragging the empty part of the layer tab bar, or the transport's Frame/Time
// readout, up or down moves the panel with the mouse, as scrolling does. Not
// the scrubber, whose horizontal drag picks a frame. Touch is left alone: a
// vertical swipe there already scrolls the page natively, with momentum.
function makeSlidingPanelDragHandle(element, isHandle) {
  let drag = null;
  const endDrag = (event) => {
    if (drag?.pointerId === event.pointerId) drag = null;
  };
  element.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'touch' || event.button !== 0 || !isHandle(event.target)) return;
    event.preventDefault();
    element.setPointerCapture(event.pointerId);
    drag = { pointerId: event.pointerId, startY: event.clientY, startScrollTop: window.scrollY };
  });
  element.addEventListener('pointermove', (event) => {
    if (drag?.pointerId !== event.pointerId) return;
    // The button is up, so its release never reached us: the drag is over.
    if ((event.buttons & 1) === 0) { endDrag(event); return; }
    window.scrollTo({ top: drag.startScrollTop - (event.clientY - drag.startY), behavior: 'instant' });
  });
  element.addEventListener('pointerup', endDrag);
  element.addEventListener('pointercancel', endDrag);
  element.addEventListener('lostpointercapture', endDrag);
}
// The bar itself and the strip's empty space past the last tab (when the
// tabs overflow, the strip has no empty space and only the bar's own gaps are
// left).
makeSlidingPanelDragHandle(layerTabsContainer, (target) =>
  target === layerTabsContainer || target.classList.contains('layer-tabs-strip'));
makeSlidingPanelDragHandle(transportContainer, (target) =>
  target.closest('.transport-readout') !== null && !target.closest('input'));

// Below this distance from the top, scroll up in steps of our own (see
// scrollToTop).
const STEPPED_SCROLL_TO_TOP_MAXIMUM_PIXELS = 200;
const STEPPED_SCROLL_TO_TOP_MILLISECONDS = 250;

/** Smoothly scroll back to the top of the page, closing the sliding panel.
    On iPhone (WebKit, in every iPhone browser) with the browser's bars
    collapsed, a request to scroll straight to 0 from within roughly a bar's height of the top is silently
    ignored, smooth or instant, although small upward scrolls from there work
    and scrolling to 0 from further down works. So short distances are
    animated here as a series of instant small steps, ending 2 → 1 → 0: even
    if that last step is ignored, the page ends within the "scrolled to the
    top" tolerance. */
function scrollToTop() {
  const startTop = window.scrollY;
  if (startTop > STEPPED_SCROLL_TO_TOP_MAXIMUM_PIXELS) {
    window.scrollTo({ top: 0, behavior: 'smooth' });
    return;
  }
  const startTime = performance.now();
  let lastTarget = startTop;
  // The user taking over (touching, wheeling, or pressing a key) stops the
  // animation. Comparing window.scrollY against the last step would not do:
  // on iPhone it can lag a frame behind an instant scroll.
  let interrupted = false;
  const interruptingEvents = ['touchstart', 'wheel', 'keydown'];
  const interrupt = () => { interrupted = true; };
  for (const type of interruptingEvents) {
    window.addEventListener(type, interrupt, { passive: true, once: true });
  }
  const stopListening = () => {
    for (const type of interruptingEvents) window.removeEventListener(type, interrupt);
  };
  function step(now) {
    if (interrupted) { stopListening(); return; }
    const progress = Math.min(1, (now - startTime) / STEPPED_SCROLL_TO_TOP_MILLISECONDS);
    const easedProgress = 1 - (1 - progress) ** 3;
    // Never jump straight to 0 from more than 2 pixels away (see above).
    const target = Math.max(Math.round(startTop * (1 - easedProgress)),
                            Math.min(lastTarget - 1, 2));
    window.scrollTo({ top: target, behavior: 'instant' });
    lastTarget = target;
    if (target > 0) requestAnimationFrame(step);
    else stopListening();
  }
  requestAnimationFrame(step);
}
window.addEventListener('scroll', reflectScrollToggle, { passive: true });
// The browser's bottom bar coming or going changes what is in view without
// any scrolling.
window.addEventListener('resize', reflectScrollToggle);
window.visualViewport?.addEventListener('resize', reflectScrollToggle);
reflectScrollToggle();

// The drop hint stays centered on, and the drag-over box and bottom readouts
// stay within, whatever part of the canvas the panel has not slid up over
// (see #drop-hint in style.css).
function reflectStageCoveredByPanel() {
  const coveredHeight = Math.max(0,
    stageContainer.getBoundingClientRect().bottom - slidingPanel.getBoundingClientRect().top);
  stageContainer.style.setProperty('--stage-covered-by-panel-height', `${coveredHeight}px`);
}
window.addEventListener('scroll', reflectStageCoveredByPanel, { passive: true });
window.addEventListener('resize', reflectStageCoveredByPanel);
window.visualViewport?.addEventListener('resize', reflectStageCoveredByPanel);
reflectStageCoveredByPanel();

const mediaFileInput = document.getElementById('media-file-input');
document.getElementById('open-media-button').addEventListener('click', () => mediaFileInput.click());
document.getElementById('drop-hint-open-media-button')
  .addEventListener('click', () => mediaFileInput.click());
mediaFileInput.addEventListener('change', () => {
  const file = mediaFileInput.files?.[0];
  if (file) {
    const meta = { name: file.name, sizeBytes: file.size };
    mediaKindOf(file).then((kind) => loadMediaIntoWorkspace(file, meta, kind));
  }
  mediaFileInput.value = '';
});

const annotationsFileInput = document.getElementById('annotations-file-input');
document.getElementById('import-annotations-button').addEventListener('click', () => annotationsFileInput.click());
annotationsFileInput.addEventListener('change', async () => {
  const file = annotationsFileInput.files?.[0];
  annotationsFileInput.value = '';
  if (file) await importAnnotationsFile(file);
});

async function importAnnotationsFile(file) {
  try {
    const parsed = documentFromJson(JSON.parse(await file.text()));
    const hasExistingItems = app.annotationDocument.layers.some((layer) => layer.items.length > 0);
    if (hasExistingItems
        && !window.confirm('Importing replaces the current annotations. Continue?')) {
      return;
    }
    await app.openDocument(parsed);
    app.setHasUnsavedChanges(false);
    app.showToast(`Imported annotations from ${file.name}.`);
  } catch (error) {
    app.showToast(`Could not import ${file.name}: ${error.message ?? error}`, { kind: 'error' });
  }
}

const saveAnnotationsButton = document.getElementById('save-annotations-button');
saveAnnotationsButton.addEventListener('click', () => app.saveAnnotationsInBrowser());
// The Save button shows a dot while there are changes not yet saved or exported.
app.addEventListener('unsaved-changes-changed', () => {
  saveAnnotationsButton.classList.toggle('has-unsaved-changes', app.hasUnsavedChanges);
});
document.getElementById('clear-annotations-button').addEventListener('click', () => {
  const hasItems = app.annotationDocument.layers.some((layer) => layer.items.length > 0);
  if (!hasItems) { app.showToast('There are no annotations to clear.'); return; }
  if (window.confirm('Clear every annotation? (Undo brings them back; annotations saved in '
    + 'the browser stay saved until you save again.)')) {
    app.clearAnnotations();
  }
});
// Saving is manual, so warn before leaving with changes not saved or exported.
window.addEventListener('beforeunload', (event) => {
  const hasItems = app.annotationDocument.layers.some((layer) => layer.items.length > 0);
  if (app.hasUnsavedChanges && hasItems) event.preventDefault();
});

document.getElementById('export-annotations-button').addEventListener('click', () => {
  const json = documentToJson(app.annotationDocument, app.mediaInformation);
  const baseName = (app.mediaInformation?.name ?? 'annotations').replace(/\.[^.]+$/, '');
  const blob = new Blob([JSON.stringify(json, null, 2)], { type: 'application/json' });
  const anchor = document.createElement('a');
  anchor.href = URL.createObjectURL(blob);
  anchor.download = `${baseName}.annotations.json`;
  anchor.click();
  URL.revokeObjectURL(anchor.href);
  app.setHasUnsavedChanges(false);
});

/* ---------- Drag and drop, and paste ---------- */

/** Open a dropped or pasted file: annotations from a .json, else media. */
async function openFile(file) {
  if (file.name.toLowerCase().endsWith('.json')) await importAnnotationsFile(file);
  else loadMediaIntoWorkspace(file, { name: file.name, sizeBytes: file.size },
    await mediaKindOf(file));
}

stageContainer.addEventListener('dragover', (event) => {
  event.preventDefault();
  stageContainer.classList.add('drag-over');
});
stageContainer.addEventListener('dragleave', () => stageContainer.classList.remove('drag-over'));
stageContainer.addEventListener('drop', (event) => {
  event.preventDefault();
  stageContainer.classList.remove('drag-over');
  const file = event.dataTransfer?.files?.[0];
  if (file) openFile(file);
});

/** Open the video or image at a pasted web address. */
async function openAddress(address) {
  try {
    const { name, type, source } = await lookUpAddress(address);
    if (typeof source !== 'string') {
      await openFile(source);
    } else if (isImageFile({ name, type })) {
      const blob = await (await fetch(source)).blob();
      await openFile(new File([blob], name, { type }));
    } else {
      await loadMediaIntoWorkspace(source, { name, sizeBytes: null }, 'video');
    }
  } catch (error) {
    app.showToast(error?.message ?? String(error), { kind: 'error', dismissOnMediaLoad: true });
  }
}

// Whatever was copied last is pasted: a file (copied in the file manager, or an
// image copied from a web page), the address of one, or an annotation. Copying
// an annotation replaces what is on the system clipboard, so a file or address
// found there is newer; where that was not possible, the annotation wins while
// media is open.
window.addEventListener('paste', (event) => {
  if (app.isTypingTarget(event) || document.querySelector('dialog[open]')) return;
  const file = event.clipboardData?.files?.[0];
  const address = addressFromText(event.clipboardData?.getData('text/plain'));
  if ((file || address) && (app.mediaLayers.length === 0 || !isCopiedAnnotationOnlyInPage())) {
    event.preventDefault();
    if (file) openFile(file);
    else openAddress(address);
  } else if (pasteCopiedAnnotation(app)) {
    event.preventDefault();
  }
});

/* ---------- Buttons: no lingering focus ring after a mouse click ----------
   A button that keeps DOM focus after a click shows the browser's focus ring
   again the moment any key is pressed (pressing a hotkey flips the page into
   "keyboard modality", which re-triggers :focus-visible even though the key
   had nothing to do with that button). Stopping the mousedown default keeps
   buttons out of focus on click entirely, while Tab-driven keyboard focus
   (and its outline) is untouched, since this only fires on mousedown. */
document.addEventListener('mousedown', (event) => {
  if (event.target.closest('button')) event.preventDefault();
});

/* ---------- Global keyboard ---------- */

window.addEventListener('keydown', (event) => {
  if (app.isTypingTarget(event)) return;

  const commandOrControl = event.metaKey || event.ctrlKey;
  if (commandOrControl && (event.key === 'z' || event.key === 'Z')) {
    event.preventDefault();
    if (event.shiftKey) app.undoHistory.redo();
    else app.undoHistory.undo();
    return;
  }
  if (commandOrControl) {
    // Ctrl+A (on a Mac too, where Command+A is something else) aligns a
    // just-pasted annotation while the box offering to is up.
    if (event.ctrlKey && !event.metaKey && !event.shiftKey && event.key === 'a' && alignWithShortcut()) {
      event.preventDefault();
      return;
    }
    // Plugins may claim other Command/Control shortcuts (the court plugin's
    // copy and paste, say) before the app's own copy and paste; any left alone
    // stay the browser's. Pasting is left to the paste listener above, except
    // Control+V on a Mac, where browsers paste only on Command+V.
    if (app.runKeyHandlers(event)
        || (event.key === 'c' && !event.shiftKey && copySelectedAnnotation(app))
        || (event.key === 'v' && !event.shiftKey && event.ctrlKey && /Mac/.test(navigator.platform)
          && pasteCopiedAnnotation(app))) event.preventDefault();
    return;
  }

  if (event.code === 'Space') {
    event.preventDefault();
    app.togglePlayback();
    return;
  }
  // Shift+arrows nudge the selected point or shape by one pixel (Shift+Alt by
  // a tenth, on layers that allow fractional coordinates). With nothing
  // selected, plugins may use them (the court plugin moves its active table).
  const nudgeDirections = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
  if (event.shiftKey && event.key in nudgeDirections) {
    event.preventDefault();
    const step = event.altKey ? 0.1 : 1;
    const [directionX, directionY] = nudgeDirections[event.key];
    if (!app.nudgeSelection(directionX * step, directionY * step)) app.runKeyHandlers(event);
    return;
  }
  if (event.key === '[' || event.key === ']') {
    event.preventDefault();
    app.jumpToAnnotatedFrame(event.key === ']' ? 1 : -1);
    return;
  }
  if (event.key === 'ArrowLeft' || event.key === ',') { event.preventDefault(); app.stepFrame(-1, { isRepeat: event.repeat }); return; }
  if (event.key === 'ArrowRight' || event.key === '.') { event.preventDefault(); app.stepFrame(1, { isRepeat: event.repeat }); return; }
  if (event.key === 'f') { app.viewer.fitToContent(); return; }
  if (event.key === 'a' || event.key === 'A') {
    app.setAnnotationMode(app.annotationMode === 'agnostic' ? 'anchored' : 'agnostic');
    return;
  }
  if (event.key === 'v') {
    const layer = app.selectedLayer;
    if (layer) layer.setVisible(!layer.visible);
    return;
  }

  if (event.key === '0') { scrollToggleButton.click(); return; }

  for (const [toolId, hotkey] of toolHotkeys) {
    if (hotkey === event.key) {
      if (app.activeTool?.id === toolId) {
        // Held down, the blink lasts exactly as long as the key does — ended
        // by the matching keyup below, not a fixed timer.
        const button = toolButtons.find((candidate) => candidate.dataset.tool === toolId);
        if (button) beginToolBlink(button);
      } else {
        app.setActiveTool(toolId);
      }
      return;
    }
  }

  if (app.activeTool?.onKeyDown?.(app, event)) { event.preventDefault(); return; }

  // Escape stops tracking mode before it clears the selection.
  if (event.key === 'Escape' && tracking.isActive) {
    tracking.stop();
    return;
  }

  // Escape clears the selection when no tool claimed it (a tool claims it to
  // commit an in-progress line/polyline as an open shape, or to cancel outright
  // when there are too few vertices to be one).
  if (event.key === 'Escape' && app.selection) {
    app.setSelection(null);
    return;
  }

  // Delete/Backspace removes the selection regardless of the active tool (the
  // active tool got first refusal above, e.g. Backspace while drawing a shape).
  if ((event.key === 'Delete' || event.key === 'Backspace') && app.deleteSelection()) {
    event.preventDefault();
    return;
  }

  if (app.runKeyHandlers(event)) { event.preventDefault(); return; }

  // t turns tracking mode on and off, with Shift for every annotation the
  // layer can track at once. After the key handlers, like s below.
  if (event.key === 't' || event.key === 'T') {
    if (!event.repeat) tracking.toggle({ all: event.shiftKey });
    return;
  }

  if (event.key === '?') { event.preventDefault(); app.openHelp(); return; }

  // s selects the vertex nearest the cursor when one is clearly nearest, and
  // otherwise deselects. It comes after the key handlers so an event type or
  // plugin bound to s keeps working.
  if (event.key === 's' && lastCanvasPointerClientPosition) {
    const layer = app.findAnnotationLayerForType('coordinates');
    if (layer?.visible) {
      selectNearestVertex(app, layer, app.viewer.worldFromPointerEvent(lastCanvasPointerClientPosition));
    } else {
      app.setSelection(null);
    }
  }
});

// Ends a tool hotkey's blink exactly when the key is released, matching a
// held mousedown's mouseup/mouseleave. Harmless if that tool's button was
// never blinking (typing in an input, or the key belongs to no tool).
window.addEventListener('keyup', (event) => {
  const toolId = [...toolHotkeys].find(([, hotkey]) => hotkey === event.key)?.[0];
  if (!toolId) return;
  const button = toolButtons.find((candidate) => candidate.dataset.tool === toolId);
  if (button) endToolBlink(button);
});

/* ---------- Optional ?video= URL parameter ---------- */

const videoUrlParameter = new URLSearchParams(window.location.search).get('video');
if (videoUrlParameter) {
  const nameFromUrl = videoUrlParameter.split('/').pop() || videoUrlParameter;
  loadVideoSource(videoUrlParameter, { name: nameFromUrl, sizeBytes: null });
}
