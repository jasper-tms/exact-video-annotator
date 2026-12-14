// Transport bar: play/pause, single-frame stepping, a frame-unit scrubber,
// a numeric frame input, and a readout. Everything is denominated in integer
// frame indices; times shown are derived from the engine, never the reverse.

import { isLoadedFramesHighlightEnabled } from '../loaded-frames-highlight-preference.js';

// Transport-button glyphs, as inline SVG rather than Unicode text characters.
// A font glyph is centered by its line box, not its ink, so a swapped-in
// character (the play triangle versus the pause bars, in particular) can
// visibly shift and can also change the button's rendered width, which is why
// the play/pause button used to resize itself on every click. Each shape
// here has its own bounding box centered in its 24x24 viewBox — equal empty
// margin on the left and right — so centering holds regardless of which font
// the page loads, and both play and pause sit in a same-sized fixed box (see
// .transport-play in style.css) so toggling between them never resizes it.
// The chevrons open to a 110-degree interior angle (rather than a right
// angle) as a deliberate style choice.
const CHEVRON_LEFT_ICON = '<svg class="transport-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M14.1 6L9.9 12L14.1 18"/></svg>';
const CHEVRON_RIGHT_ICON = '<svg class="transport-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9.9 6L14.1 12L9.9 18"/></svg>';
const PLAY_ICON = '<svg class="transport-icon transport-icon-play" viewBox="0 0 24 24" fill="currentColor"><path d="M3.6 3.25L3.6 20.75L20.4 12Z"/></svg>';
const PAUSE_ICON = '<svg class="transport-icon transport-icon-pause" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="5" width="4" height="14"/><rect x="14" y="5" width="4" height="14"/></svg>';

export function initializeTransport(app, containerElement) {
  containerElement.innerHTML = `
    <button class="transport-play" title="Play/pause (Space)" disabled>${PLAY_ICON}${PAUSE_ICON}</button>
    <button class="transport-step-backward" title="Back one frame (← or ,)" disabled>${CHEVRON_LEFT_ICON}</button>
    <button class="transport-step-forward" title="Forward one frame (→ or .)" disabled>${CHEVRON_RIGHT_ICON}</button>
    <input type="range" class="transport-scrubber" min="0" max="0" step="1" value="0" disabled>
    <span class="transport-readout"><span class="transport-frame-group"><span>Frame</span><input
      type="text" class="transport-frame-input" inputmode="numeric"
      title="Frame number (press Enter to jump)" disabled><span
      class="transport-frame-total"></span></span><span class="transport-time-gap">·</span><span
      class="transport-time"></span></span>
    <span class="index-waiting" hidden
          title="Playback has reached the last frame indexed so far and is waiting for the index to catch up."
          >waiting for index…</span>
    <span class="exactness-warning" hidden
          title="This clip could not be indexed, so frame numbers are only as good as an assumed constant frame rate."
          >frame numbers approximate</span>
  `;

  const playButton = containerElement.querySelector('.transport-play');
  const stepBackwardButton = containerElement.querySelector('.transport-step-backward');
  const stepForwardButton = containerElement.querySelector('.transport-step-forward');
  const scrubber = containerElement.querySelector('.transport-scrubber');
  const frameInput = containerElement.querySelector('.transport-frame-input');
  const frameTotal = containerElement.querySelector('.transport-frame-total');
  const timeGap = containerElement.querySelector('.transport-time-gap');
  const timeReadout = containerElement.querySelector('.transport-time');
  const readout = containerElement.querySelector('.transport-readout');
  const indexWaiting = containerElement.querySelector('.index-waiting');
  const exactnessWarning = containerElement.querySelector('.exactness-warning');

  let scrubbingWasPlaying = false;

  // When the bar is too narrow for one line, the readout wraps below the
  // scrubber (see #transport-container in style.css). CSS cannot tell that a
  // flex item has wrapped, so measure it and mark the container, which lays
  // the readout out across the whole second line instead.
  const foldObserver = new ResizeObserver(() => {
    const isFolded = readout.getBoundingClientRect().top >= scrubber.getBoundingClientRect().bottom;
    containerElement.classList.toggle('is-folded', isFolded);
  });
  foldObserver.observe(containerElement);
  foldObserver.observe(readout);

  playButton.addEventListener('click', () => app.togglePlayback());

  stepBackwardButton.addEventListener('click', () => app.stepFrame(-1));
  stepForwardButton.addEventListener('click', () => app.stepFrame(1));

  // Holding the scrubber suspends playback; releasing it resumes. It also
  // suspends the seek-pending video dimming (see app.setScrubDragActive) —
  // rapid-fire seeks mid-drag are expected to lag a little, and dimming on
  // every intermediate tick would be noise, not signal. Tracking mode waits
  // for the release too, so a scrub that never ended would block stepping.
  let scrubbingPointerId = null;
  scrubber.addEventListener('pointerdown', (event) => {
    // Not a right click, nor a control-click, which is one on a Mac: its menu
    // can keep the release from reaching us.
    if (event.button !== 0 || event.ctrlKey) return;
    scrubbingPointerId = event.pointerId;
    app.setScrubDragActive(true);
    if (app.isPlaying) {
      scrubbingWasPlaying = true;
      app.pausePlayback();
    }
  });
  scrubber.addEventListener('input', () => {
    app.seekToFrame(Number(scrubber.value));
  });
  function endScrub(event) {
    if (scrubbingPointerId === null || event.pointerId !== scrubbingPointerId) return;
    scrubbingPointerId = null;
    app.setScrubDragActive(false);
    scrubber.blur();
    if (scrubbingWasPlaying) {
      scrubbingWasPlaying = false;
      app.startPlayback();
      updateControls();
    }
  }
  scrubber.addEventListener('pointerup', endScrub);
  scrubber.addEventListener('pointercancel', endScrub);
  // Also follows an ordinary release, when the scrub has already ended.
  scrubber.addEventListener('lostpointercapture', endScrub);
  // The button is up, so its release never reached us: the scrub is over. On
  // the window, as the pointer may be anywhere by then.
  window.addEventListener('pointermove', (event) => {
    if ((event.buttons & 1) === 0) endScrub(event);
  }, { capture: true });
  // The range input's own arrow-key handling ignores our frame semantics and
  // would double-handle the global shortcuts; keep focus off it. While it is
  // held, that waits until it is let go: Firefox ends a drag on losing focus.
  scrubber.addEventListener('keydown', (event) => event.preventDefault());
  scrubber.addEventListener('focus', () => { if (scrubbingPointerId === null) scrubber.blur(); });

  // Committing happens once, from blur — Enter just moves focus out (which
  // triggers that blur), so a typed value is committed identically whether
  // the user presses Enter or simply clicks elsewhere. Escape discards the
  // edit instead of committing it, via the suppress flag below.
  let suppressNextFrameInputCommit = false;

  function commitFrameInputIfChanged() {
    const engine = app.engine;
    if (!engine) return;
    const frameNumber = Number.parseInt(frameInput.value, 10);
    if (Number.isInteger(frameNumber) && frameNumber !== engine.currentFrame) {
      app.seekToFrame(frameNumber);
    }
  }

  frameInput.addEventListener('keydown', (event) => {
    event.stopPropagation();   // typing digits must not trigger global hotkeys
    if (event.key === 'Enter') {
      event.preventDefault();
      frameInput.blur();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      suppressNextFrameInputCommit = true;
      frameInput.blur();
    }
  });
  // Focusing the box selects its whole number, so typing replaces it. A click
  // would otherwise undo that selection on mouseup by placing the cursor, so
  // the mouseup that finishes a focusing click is swallowed. Later clicks
  // into an already-focused box still place the cursor normally.
  let frameInputJustFocusedByClick = false;
  frameInput.addEventListener('mousedown', () => {
    frameInputJustFocusedByClick = document.activeElement !== frameInput;
  });
  frameInput.addEventListener('focus', () => {
    frameInput.select();
  });
  frameInput.addEventListener('mouseup', (event) => {
    if (frameInputJustFocusedByClick) event.preventDefault();
    frameInputJustFocusedByClick = false;
  });
  frameInput.addEventListener('blur', () => {
    if (!suppressNextFrameInputCommit) commitFrameInputIfChanged();
    suppressNextFrameInputCommit = false;
    updateFrameDisplays();
  });

  function formatTime(seconds) {
    if (!Number.isFinite(seconds)) return '0:00.00';
    // Work in whole hundredths so rounding can't produce a "60.00" seconds field.
    const totalHundredths = Math.round(seconds * 100);
    const wholeHours = Math.floor(totalHundredths / 360000);
    const wholeMinutes = Math.floor((totalHundredths % 360000) / 6000);
    const remainingSeconds = (totalHundredths % 6000) / 100;
    const secondsText = remainingSeconds.toFixed(2).padStart(5, '0');
    if (wholeHours === 0) return `${wholeMinutes}:${secondsText}`;
    return `${wholeHours}:${String(wholeMinutes).padStart(2, '0')}:${secondsText}`;
  }

  /** The last frame the engine will name right now. While the index is growing
      this is a floor that rises, never a total — every frame up to it is
      exact and stays exact. */
  function lastIndexedFrame(engine) {
    return Math.max(0, (engine.numFrames ?? 1) - 1);
  }

  /** How far right the scrubber's track should reach.

      Sizing it by the indexed frame count would stretch the track under the
      cursor on every publish, so while the index grows the track is sized
      against the whole clip instead: the container's DECLARED duration scaled
      into frames by the mean rate of the part already indexed. That projection
      is geometry only — it is never displayed and never names a frame, and
      app.seekToFrame still clamps to what is actually indexed, so the grey
      remainder cannot be seeked into. It snaps to the true count the moment
      the index settles. A container that declares no duration (expectedDuration
      0) has nothing to project from, and the track simply grows. */
  function scrubberMaximum(engine) {
    const lastFrame = lastIndexedFrame(engine);
    if (engine.frameIndexState !== 'growing') return lastFrame;
    const declaredDuration = engine.expectedDuration ?? 0;
    const indexedDuration = engine.duration ?? 0;
    if (!(indexedDuration > 0) || !(declaredDuration > indexedDuration)) return lastFrame;
    const projectedFrames = Math.round(engine.numFrames * declaredDuration / indexedDuration);
    return Math.max(lastFrame, projectedFrames - 1);
  }

  /** The clip's total duration as displayed in the readout: a plain time once
      the pass has read the whole clip, otherwise a declared-duration estimate
      ('~') or a growing floor ('+'). Depends only on facts the index carries,
      not on the current playhead, so sizing code can call it too. */
  function totalTimeText(engine) {
    const indexState = engine.frameIndexState ?? 'complete';
    if (indexState !== 'growing') return formatTime(engine.duration);
    const declaredDuration = engine.expectedDuration ?? 0;
    return declaredDuration > 0 ? `~${formatTime(declaredDuration)}` : `${formatTime(engine.duration)}+`;
  }

  /** How many digit characters the minutes portion of a formatted time takes
      up — the only part of that string whose length varies as playback
      proceeds (seconds and the decimal are always a fixed width). A leading
      '~' (declared-duration estimate) sits before the minutes, so strip it
      before measuring; a trailing '+' (growing floor) sits after the whole
      time and does not affect where the minutes end. */
  function minuteDigitCount(formattedTime) {
    const withoutEstimateMark = formattedTime.startsWith('~') ? formattedTime.slice(1) : formattedTime;
    return withoutEstimateMark.indexOf(':');
  }

  function updateFrameDisplays() {
    const engine = app.engine;
    if (!engine) return;
    const frame = engine.currentFrame ?? 0;
    scrubber.value = String(frame);
    if (document.activeElement !== frameInput) frameInput.value = String(frame);

    const lastFrame = lastIndexedFrame(engine);
    const indexState = engine.frameIndexState ?? 'complete';
    // A growing count is a floor ('+'), and a declared duration is the
    // container's claim rather than a scanned fact ('~'). Both marks come off
    // once the pass has actually read the whole clip.
    const totalFramesText = indexState === 'growing' ? `${lastFrame}+`
      : indexState === 'truncated' ? `${lastFrame} (partial)`
      : `${lastFrame}`;
    frameTotal.textContent = `/ ${totalFramesText}`;

    const currentTimeText = formatTime(engine.currentTime);
    const totalTime = totalTimeText(engine);
    timeReadout.textContent = `${currentTimeText} / ${totalTime}`;

    // Reserve blank space to the left of the current time's minute digits, so
    // a newly grown digit (9:59 -> 10:00, 99:59 -> 100:00) fills into space
    // that was already there instead of pushing the total time to the right.
    // The dot separator floats centered in whatever remains of that gap, so
    // it drifts half a digit's width to the left each time the gap shrinks.
    const reservedDigits = Math.max(0, minuteDigitCount(totalTime) - minuteDigitCount(currentTimeText));
    timeGap.style.width = `calc(1ch + ${reservedDigits}ch)`;

    readout.classList.toggle('index-growing', indexState === 'growing');
    readout.classList.toggle('index-truncated', indexState === 'truncated');
  }

  /** Scrubber geometry and the index-state chips — everything that moves when
      the index publishes more frames rather than when the playhead moves. */
  function updateIndexDisplays() {
    const engine = app.engine;
    if (!engine) return;
    const maximum = scrubberMaximum(engine);
    scrubber.max = String(maximum);
    // The share of the track that is actually indexed; the rest is painted as
    // the lighter "not here yet" grey, the way a buffered range is.
    const indexedFraction = maximum > 0 ? Math.min(1, lastIndexedFrame(engine) / maximum) : 1;
    scrubber.style.setProperty('--indexed-fraction', `${(indexedFraction * 100).toFixed(2)}%`);
    indexWaiting.hidden = !engine.waitingForIndex;
    exactnessWarning.hidden = engine.frameIndexIsExact !== false;
    // Wide enough for the last frame number so the box does not resize as the
    // user types a shorter or longer one. The box is border-box, so its own
    // padding and border (10px, see .transport-frame-input) would otherwise eat
    // into a plain "+1ch" buffer meant for breathing room — add that overhead
    // back in pixels so the digits themselves always fit.
    frameInput.style.width = `calc(${String(maximum).length}ch + 14px)`;
    updateFrameDisplays();
  }

  // ---- Cached-frame shading -------------------------------------------------
  // The WebCodecs engine keeps recently decoded frames resident in a small
  // cache (displayIndex -> ImageBitmap); a seek that lands on one is instant.
  // Shade those frames on the scrubber track the way a video player shows its
  // buffered range, so the resident window is visible as it slides and grows
  // during playback and read-ahead. Only the WebCodecs tier has an addressable
  // frame cache — the native <video> fallback does not — so the strip stays off
  // there. This copies the exact-video-engine demo's cache strip. Off unless
  // the "Highlight loaded frames on timeline" setting is on (default off) —
  // read live each tick, so toggling it takes effect on the next frame.

  // The gradient last written to --cached-segments, so the per-frame repaint
  // below is a string compare in the common (unchanged) case.
  let lastCacheGradient = 'none';

  /** The engine's resident frame indices collapsed into contiguous
      [start, end] ranges — the segments the strip shades. */
  function cachedFrameRanges(engine) {
    const cache = engine._cache;
    if (!cache || cache.size === 0) return [];
    const keys = [...cache.keys()].sort((a, b) => a - b);
    const ranges = [];
    let start = keys[0];
    let previous = keys[0];
    for (let i = 1; i < keys.length; i++) {
      const key = keys[i];
      if (key === previous + 1) { previous = key; continue; }
      ranges.push([start, previous]);
      start = key;
      previous = key;
    }
    ranges.push([start, previous]);
    return ranges;
  }

  /** Repaint the cached-segments layer from the primary engine's decode cache.
      Positions share the scrubber's own 0..max coordinate system, so a cached
      frame sits exactly under where its thumb would; the gaps are transparent
      so the indexed/unindexed base track shows through. */
  function updateCacheStrip() {
    const engine = app.engine;
    let gradient = 'none';
    if (isLoadedFramesHighlightEnabled() && engine && engine.tier === 'webcodecs') {
      const denominator = Math.max(1, Number(scrubber.max));
      const percent = (frame) => Math.max(0, Math.min(100, (frame / denominator) * 100));
      const format = (value) => value.toFixed(2);
      const ranges = cachedFrameRanges(engine);
      if (ranges.length) {
        const parts = [];
        let at = 0;
        for (const [start, end] of ranges) {
          // Widen each range a hair so a lone cached frame is still a visible sliver.
          const a = Math.max(at, percent(start) - 0.25);
          const b = Math.max(a, Math.min(100, percent(end) + 0.25));
          if (a > at) parts.push(`transparent ${format(at)}% ${format(a)}%`);
          parts.push(`var(--scrubber-cached) ${format(a)}% ${format(b)}%`);
          at = b;
        }
        if (at < 100) parts.push(`transparent ${format(at)}% 100%`);
        gradient = `linear-gradient(to right, ${parts.join(', ')})`;
      }
    }
    if (gradient !== lastCacheGradient) {
      lastCacheGradient = gradient;
      scrubber.style.setProperty('--cached-segments', gradient);
    }
  }

  // The cache fills and evicts continuously during playback and background
  // read-ahead, without a discrete event to hang the repaint on, so drive it
  // off the animation frame like the demo does — kept cheap by the change
  // check above, which reduces the steady state to a Map walk and a compare.
  function repaintCacheStrip() {
    updateCacheStrip();
    requestAnimationFrame(repaintCacheStrip);
  }
  requestAnimationFrame(repaintCacheStrip);

  function updateControls() {
    const engine = app.engine;
    const hasVideo = engine !== null;
    for (const control of [playButton, stepBackwardButton, stepForwardButton, scrubber, frameInput]) {
      control.disabled = !hasVideo;
    }
    if (!hasVideo) {
      // No engine drives the timeline — an image-only workspace, or nothing
      // open yet. The controls are disabled above; show a plain zeroed readout
      // rather than leaving the frame box and totals blank.
      playButton.classList.remove('is-playing');
      scrubber.max = '0';
      scrubber.value = '0';
      if (document.activeElement !== frameInput) frameInput.value = '0';
      // With no last frame to size for, room for four digits (see the
      // matching line in updateIndexDisplays).
      frameInput.style.width = 'calc(4ch + 14px)';
      frameTotal.textContent = '/ 0';
      timeReadout.textContent = `${formatTime(0)} / ${formatTime(0)}`;
      indexWaiting.hidden = true;
      exactnessWarning.hidden = true;
      readout.classList.remove('index-growing', 'index-truncated');
      return;
    }
    // isPlaying, not engine.paused: a synchronized play advances the videos
    // while every engine's own paused flag stays true (see app.isPlaying).
    playButton.classList.toggle('is-playing', app.isPlaying);
    updateIndexDisplays();
  }

  app.addEventListener('video-loaded', updateControls);
  app.addEventListener('frame-changed', updateFrameDisplays);
  app.addEventListener('playback-changed', updateControls);
  app.addEventListener('index-changed', updateIndexDisplays);

  updateControls();
}
