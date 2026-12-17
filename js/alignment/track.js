// Tracking mode: following an annotation from frame to frame.
//
// While it is on, every frame the user stops on that lacks the tracked
// annotation gets a copy of it, moved along with the image around it
// (find-shift.js), as one undo step. Four things decide where a copy goes:
//
//  - It starts from the previous frame: the last one visited that (still) has
//    the annotation. So deleting a copy makes the one before it count again.
//  - Its image is compared with the last frame the annotation was placed or
//    corrected on by hand, so that errors don't add up from frame to frame,
//    and with the previous frame if that finds no clear match.
//  - Both are looked for where the annotation would be if it kept moving as it
//    did between the last two frames, so a panning camera can be followed.
//  - If neither is found, the copy stays where the annotation was on the previous
//    frame, and tracking pauses until it is corrected or accepted.
//
// A frame a copy was deleted from doesn't get another for as long as tracking
// is on. Undoing a copy is different: it goes back to the frame the copy was
// made from, and the copy's frame gets it again when revisited.
//
// What is tracked comes from the layer (`trackingSubject`, see
// ARCHITECTURE.md), in one or more parts that frames can have or lack
// separately: an item, or each of several courts. Only the frame on screen can
// be read, so the image around the annotation is kept for the last frames
// visited.

import {
  boundsOfPoints, frontmostVideoLayer, readFrameLuminancePatch,
} from '../plugins/frame-pixels.js';
import { isClosedPolyline } from '../layers/coordinates-layer.js';
import { createTrackingBar } from '../ui/tracking-bar.js';
import { isFrameOnScreen, layerMovement, videoPositions } from './align-after-paste.js';
import {
  detailOfPatch, findShift, NEIGHBORING_FRAME_DISTINCTNESS, regionAround, SOURCE_READ_MARGIN_PIXELS, TARGET_READ_MARGIN_PIXELS,
} from './find-shift.js';

// How much more of the image to keep than aligning needs, so that small
// corrections don't have to read it again.
const CORRECTION_ROOM_PIXELS = 20;
// How many visited frames to keep the image of.
const MAXIMUM_VISITS = 10;
// The share of an annotation's separately aligned pieces that must find a
// match for the others to move along with them.
const MINIMUM_MATCHED_SHARE = 0.5;
// How far, per frame, one such piece may stray from how the others moved before
// it is taken to have matched something else.
const MAXIMUM_STRAY_PIXELS = 3;
// Motion is expected to continue, and close matches are trusted, over at most
// this many frames.
const NEIGHBORING_FRAMES = 3;
const FRAME_CHECK_MILLISECONDS = 15;

const pause = (milliseconds) => new Promise((resolve) => { setTimeout(resolve, milliseconds); });

function median(values) {
  const sorted = [...values].sort((first, second) => first - second);
  const middle = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/**
 * Set up tracking mode and its controls.
 *
 * @param {HTMLElement} button  The tool rail's button for it.
 * @returns {{isActive: boolean, toggle: function, stop: function, deferStep: function,
 *   followsHistory: function, leaveFrameAlone: function}}
 */
export function initializeTracking(app, button) {
  /* What is being tracked, or null:
       layer, subject, videoLayer, choiceId, bar
       visits    the last frames visited that have the annotation, oldest
                 first: { frame, image, placed: part → the geometry tracking
                 gave it, references: part → what that was aligned with }
       known     part → the frames that have it
       skipped   part → the frames it was deleted from
       added     the frames tracking added it to
       journeys  undo command → the frames it copied { from, to }
       handledFrame    the last frame dealt with
       paused          { frame, geometry } after a copy found no match
       waitingSteps    frames still to step, pressed while busy
       ignoreHeldKey   whether the key held down when tracking paused still is */
  let session = null;
  let latestArrival = 0;

  /* ---------- Starting and stopping ---------- */

  function findSubject({ all = false } = {}) {
    const { selection } = app;
    const layer = selection ? app.annotationLayers.find(({ id }) => id === selection.layerId) : app.activeLayer;
    return { layer, subject: layer?.trackingSubject?.({ selection, all }) ?? null };
  }

  function start({ all }) {
    if (!app.engine) { app.showToast('Open a video first: tracking follows an annotation from frame to frame.'); return; }
    const { layer, subject } = findSubject({ all });
    if (!subject || subject.problem) {
      app.showToast(subject?.problem ?? 'Select an annotation to track first.');
      return;
    }
    if (app.isPlaying) app.pausePlayback();
    const frame = app.currentFrame;
    const items = subject.parts.flatMap((part) => subject.itemsOn(part, frame));
    if (items.length === 0) {
      const [first] = subject.parts.flatMap((part) => [...subject.framesWith(part)]);
      app.showToast(`Go to the annotation's own frame (${first}) to track it from there.`);
      return;
    }
    const choices = layer.alignmentChoices(items);
    session = {
      layer, subject, videoLayer: frontmostVideoLayer(app), choiceId: choices[0]?.id,
      visits: [],
      known: new Map(subject.parts.map((part) => [part, subject.framesWith(part)])),
      skipped: new Map(subject.parts.map((part) => [part, new Set()])),
      added: new Set(),
      journeys: new Map(),
      handledFrame: null, paused: null, waitingSteps: 0, ignoreHeldKey: false,
      bar: createTrackingBar(app.viewer.stageCanvas.parentElement, {
        name: subject.name,
        choices: choices.map(({ id, label, shortLabel }) => [id, shortLabel ?? label]),
        onChoose: (choiceId) => { session.choiceId = choiceId; },
        onAccept: () => resume(),
        onStop: () => stop(),
      }),
    };
    // At once when possible, in case the user goes on to another frame.
    if (!app.isScrubbing && isFrameOnScreen(app, session.videoLayer)) {
      try {
        rememberVisit({ arrived: true });
      } catch (error) {
        stop(`This can't be tracked, because ${error.message ?? error}.`);
        return;
      }
      session.handledFrame = frame;
    }
    reflect();
    arrive();
  }

  function stop(message) {
    if (!session) return;
    session.bar.remove();
    session = null;
    latestArrival += 1;
    reflect();
    if (message) app.showToast(message, { kind: 'warning' });
  }

  function toggle({ all = false } = {}) {
    if (!session) start({ all });
    else if (session.paused) resume();
    else stop();
  }

  /** Go on after a pause, with the annotation as it is now. */
  function resume() {
    session.paused = null;
    reflect();
    arrive();
  }

  /* ---------- Visiting a frame ---------- */

  const hasPart = (part, frame) => session.subject.itemsOn(part, frame).length > 0;
  const partsOn = (frame) => session.subject.parts.filter((part) => hasPart(part, frame));
  const geometryOf = (part, frame) => JSON.stringify(session.subject.itemsOn(part, frame)
    .map((item) => [session.subject.identityOf(item), item.vertices]));

  /** Deal with the frame the user stopped on, unless that was done already. */
  async function arrive() {
    const frame = app.currentFrame;
    const own = session;
    if (!own || own.paused || app.isPlaying) return;
    if (own.handledFrame === frame) { own.waitingSteps = 0; return; }
    const arrival = ++latestArrival;
    const isCurrent = () => session === own && latestArrival === arrival
      && app.currentFrame === frame && !app.isPlaying;

    // At least one turn, for other videos to be sent to this frame too.
    do {
      await pause(own.handledFrame === null ? 0 : FRAME_CHECK_MILLISECONDS);
      if (!isCurrent()) return;
      if (frontmostVideoLayer(app) !== own.videoLayer) {
        stop('Tracking stopped, because another video is in front now.');
        return;
      }
    } while (app.isScrubbing || !isFrameOnScreen(app, own.videoLayer));

    own.bar.setBusy(true);
    try {
      const note = await addMissingParts(frame, isCurrent);
      if (note === null) return;   // the user went on, or tracking stopped
      own.handledFrame = frame;
      rememberVisit({ arrived: true });
      own.subject.select(frame);
      own.bar.setNote(note);
      reflect();
    } catch (error) {
      if (session === own) stop(`Tracking stopped, because ${error.message ?? error}.`);
      return;
    } finally {
      own.bar.setBusy(false);
    }
    takeWaitingStep();
  }

  /** Add what the frame lacks. Resolves to a remark for the bar ('' for
      none), or to null when there was no point in finishing. */
  async function addMissingParts(frame, isCurrent) {
    const { subject, skipped } = session;
    const missing = subject.parts.filter((part) => !hasPart(part, frame));
    const wanted = missing.filter((part) => !skipped.get(part).has(frame));
    if (wanted.length === 0) return missing.length === 0 ? '' : 'left out here, as you deleted it';
    if (subject.isLocked(frame)) return 'reviewed frame, left as it is';

    // Each part starts from the last frame visited that has it.
    const partsByVisit = new Map();
    for (const part of wanted) {
      const previous = session.visits.findLast((visit) => hasPart(part, visit.frame));
      if (!previous) continue;
      partsByVisit.set(previous, [...(partsByVisit.get(previous) ?? []), part]);
    }
    if (partsByVisit.size === 0) {
      if (missing.length < subject.parts.length) return '';
      stop('Tracking stopped, because none of the last frames you visited has the annotation any more.');
      return null;
    }

    const image = readImage([...partsByVisit].flatMap(([visit, parts]) => {
      const [x, y] = expectedMovement(visit, parts, frame);
      const positions = positionsOf(parts.flatMap((part) => subject.itemsOn(part, visit.frame)));
      return [...positions, ...positions.map((position) => [position[0] + x, position[1] + y])];
    }));
    const placements = [];
    for (const [visit, parts] of partsByVisit) {
      const placement = await followImage(visit, parts, image, isCurrent);
      if (!placement) return null;
      placements.push(placement);
    }

    /* ---- One undo step, however many parts ---- */

    let commands = null;
    const { added, journeys } = session;
    const command = {
      label: `Track ${subject.name} onto frame ${frame}`,
      apply: () => {
        if (commands) {
          for (const placing of commands) placing.apply();
          return;
        }
        // Made one after the other, as each may build on what the last did.
        commands = placements.map(({ sourceFrame, copies }) => {
          const placing = subject.commandAddCopies({ frame, sourceFrame, copies });
          placing.apply();
          return placing;
        });
      },
      revert: () => { for (const placing of [...commands].reverse()) placing.revert(); },
    };
    // With several parts from different frames, the one visited last.
    journeys.set(command, { from: [...partsByVisit.keys()].reduce((latest, visit) => (
      session.visits.indexOf(visit) > session.visits.indexOf(latest) ? visit : latest)).frame, to: frame });
    app.undoHistory.execute(command);
    added.add(frame);
    const visit = { frame, image, placed: new Map(), references: new Map() };
    for (const { parts, reference } of placements) {
      for (const part of parts) {
        visit.placed.set(part, geometryOf(part, frame));
        visit.references.set(part, reference);
      }
    }
    session.visits = [...session.visits.filter((other) => other.frame !== frame), visit];

    const failure = placements.find(({ refusal }) => refusal);
    if (!failure) return '';
    session.paused = { frame, refusal: failure.refusal, geometry: pausedGeometry(frame) };
    session.waitingSteps = 0;
    session.ignoreHeldKey = true;
    return '';
  }

  const pausedGeometry = (frame) => session.subject.parts.map((part) => geometryOf(part, frame)).join();

  /* ---------- Following the image ---------- */

  /** Where items' vertices are, in video pixels. */
  const positionsOf = (items) => videoPositions(app, session.layer, items.flatMap((item) => item.vertices));

  /** How far parts would move from a visited frame to another one, in video
      pixels, if they went on as they did between the two frames visited last. */
  function expectedMovement(visit, parts, frame) {
    const { subject, visits } = session;
    const before = visits.slice(0, visits.indexOf(visit)).findLast((other) => parts.every(
      (part) => hasPart(part, other.frame)));
    const ahead = frame - visit.frame;
    if (!before || Math.abs(ahead) > NEIGHBORING_FRAMES
        || Math.abs(visit.frame - before.frame) > NEIGHBORING_FRAMES) return [0, 0];
    const centerOn = (other) => {
      const positions = positionsOf(parts.flatMap((part) => subject.itemsOn(part, other)));
      return [0, 1].map((axis) => median(positions.map((position) => position[axis])));
    };
    const [from, to] = [centerOn(before.frame), centerOn(visit.frame)];
    return [0, 1].map((axis) => (to[axis] - from[axis]) * ahead / (visit.frame - before.frame));
  }

  /** The image on screen around some positions, or null when they are outside it. */
  function readImage(positions) {
    const bounds = boundsOfPoints(positions);
    const { videoWidth, videoHeight } = frontmostVideoLayer(app).engine;
    if (bounds.maxX < 0 || bounds.maxY < 0 || bounds.minX > videoWidth || bounds.minY > videoHeight) return null;
    const margin = TARGET_READ_MARGIN_PIXELS + CORRECTION_ROOM_PIXELS;
    let patch = readFrameLuminancePatch(app, bounds, margin);
    let detail = null;
    const { left, top, width, height } = patch;
    return {
      /** Worked out when first needed, then kept in place of the patch. */
      get detail() {
        detail ??= detailOfPatch(patch);
        patch = null;
        return detail;
      },
      covers(otherPositions) {
        const needed = boundsOfPoints(otherPositions);
        const reach = SOURCE_READ_MARGIN_PIXELS;
        return left <= Math.max(0, needed.minX - reach) && top <= Math.max(0, needed.minY - reach)
          && left + width >= Math.min(videoWidth, needed.maxX + reach)
          && top + height >= Math.min(videoHeight, needed.maxY + reach);
      },
    };
  }

  /** A visited frame as something to align with: its image, where the parts
      are on it, and the pieces they can be aligned in. */
  function referenceFrom(visit, parts) {
    const { layer, subject } = session;
    const items = parts.flatMap((part) => subject.itemsOn(part, visit.frame));
    const identities = new Map(items.map((item) => [item.id, subject.identityOf(item)]));
    const choices = layer.alignmentChoices(items).map(({ id, groups }) => ({
      id,
      groups: groups.map(({ points, region }) => ({
        region: preparedOnce(visit.image, region.map((path) => videoPositions(app, layer, path))),
        points: points.map(({ itemId, vertexIndex }) => ({
          key: `${identities.get(itemId)} ${vertexIndex}`,
          position: videoPositions(app, layer, [layer.getItem(itemId).vertices[vertexIndex]])[0],
        })),
      })),
    }));
    return { choices };
  }

  /** A function returning the image around some paths, ready to look for (or
      null without an image), which is only worked out the first time. */
  function preparedOnce(image, paths) {
    let region = null;
    return () => {
      if (image) region ??= regionAround(image.detail, paths);
      return region;
    };
  }

  /**
   * Work out where some parts go on the frame on screen, starting from where
   * they are on a visited frame. Resolves to null if the user went on, else
   * { parts, sourceFrame, copies: [{ item, vertices }], reference, refusal }.
   */
  async function followImage(visit, parts, image, isCurrent) {
    const { layer, subject, choiceId } = session;
    const items = parts.flatMap((part) => subject.itemsOn(part, visit.frame));
    const startOf = new Map(items.flatMap((item) => videoPositions(app, layer, item.vertices)
      .map((position, index) => [`${subject.identityOf(item)} ${index}`, position])));

    // Still where tracking put them, so the last hand-made positions go on
    // counting; otherwise these are the new ones.
    const previous = referenceFrom(visit, parts);
    const references = new Set(parts.map((part) => (
      visit.placed.get(part) === geometryOf(part, visit.frame) ? visit.references.get(part) : null)));
    const reference = references.size === 1 ? [...references][0] ?? previous : previous;

    const groupsOf = ({ choices }) => (choices.find(({ id }) => id === choiceId) ?? choices[0]).groups
      .map((group) => ({ ...group, points: group.points.filter(({ key }) => startOf.has(key)) }))
      .filter(({ points }) => points.length > 0);
    const keysOf = ({ points }) => points.map(({ key }) => key).sort().join();
    const groups = groupsOf(reference);
    const previousGroups = reference === previous ? [] : groupsOf(previous);

    const expected = expectedMovement(visit, parts, app.currentFrame);
    const framesAhead = Math.abs(app.currentFrame - visit.frame);
    const isNeighbor = framesAhead <= NEIGHBORING_FRAMES;
    const matches = [];   // { points, movement in video pixels }
    let refusal = groups.length === 0 ? 'none of it is inside the frame' : null;
    for (const group of groups) {
      const samePoints = previousGroups.find((other) => keysOf(other) === keysOf(group));
      const candidates = samePoints ? [group, samePoints] : [group];
      const starts = Math.hypot(...expected) > 1 ? [expected, [0, 0]] : [[0, 0]];
      for (const [{ points, region }, start] of starts.flatMap(
        (from) => candidates.map((candidate) => [candidate, from]))) {
        // Let the page breathe, and the user go on.
        await pause(0);
        if (!isCurrent()) return null;
        if (!region() || !image) { refusal ??= 'it is outside the frame'; continue; }
        // From the reference to where the piece is on the previous frame.
        const displacement = [0, 1].map((axis) => points.reduce((sum, { key, position }) =>
          sum + startOf.get(key)[axis] - position[axis], 0) / points.length);
        const result = findShift(region(), image.detail, [displacement[0] + start[0], displacement[1] + start[1]],
          isNeighbor ? NEIGHBORING_FRAME_DISTINCTNESS : undefined);
        if (result.refusal) { refusal ??= result.refusal; continue; }
        matches.push({ points, movement: [0, 1].map((axis) => result.shift[axis] - displacement[axis]) });
        break;
      }
    }

    // One piece that moved unlike the others most likely matched something
    // else. Over many frames they may have come to move apart, though.
    const middleOf = (some) => [0, 1].map((axis) => median(some.map(({ movement }) => movement[axis])));
    let followed = matches;
    if (matches.length > 2 && isNeighbor) {
      const middle = middleOf(matches);
      followed = matches.filter(({ movement }) =>
        Math.hypot(movement[0] - middle[0], movement[1] - middle[1]) <= MAXIMUM_STRAY_PIXELS * framesAhead);
    }
    const isFollowed = followed.length > 0 && followed.length >= MINIMUM_MATCHED_SHARE * groups.length;
    const movements = new Map();   // point key → its movement, in the layer's units
    for (const { points, movement } of isFollowed ? followed : []) {
      for (const { key } of points) movements.set(key, layerMovement(app, layer, movement));
    }

    // Pieces without a match of their own (hidden by a player, or outside the
    // frame) go along with the others.
    const common = isFollowed ? layerMovement(app, layer, middleOf(followed)) : { x: 0, y: 0 };
    const copies = items.map((item) => {
      const vertices = item.vertices.map(([x, y], index) => {
        const movement = movements.get(`${subject.identityOf(item)} ${index}`) ?? common;
        const moved = layer.snapLocalPoint({ x: x + movement.x, y: y + movement.y });
        return [moved.x, moved.y];
      });
      if (isClosedPolyline(item)) vertices[vertices.length - 1] = [...vertices[0]];
      return { item, vertices };
    });
    return { parts, sourceFrame: visit.frame, copies, reference,
      refusal: isFollowed ? null : refusal ?? 'its pieces seem to have moved apart' };
  }

  /* ---------- Remembering frames ---------- */

  /** Keep the current frame's image, if it has the annotation, for the next
      frames to start from. */
  function rememberVisit({ arrived = false } = {}) {
    const frame = app.currentFrame;
    const parts = partsOn(frame);
    const existing = session.visits.find((visit) => visit.frame === frame);
    if (parts.length > 0 && isFrameOnScreen(app, session.videoLayer)) {
      const visit = existing ?? { frame, image: null, placed: new Map(), references: new Map() };
      const positions = positionsOf(parts.flatMap((part) => session.subject.itemsOn(part, frame)));
      if (!visit.image?.covers(positions)) visit.image = readImage(positions);
      if (arrived || !existing) {
        session.visits = [...session.visits.filter((other) => other !== visit), visit];
      }
    }
    if (!arrived) return;
    // Forget the oldest, but never the frame a part would start from.
    const live = session.visits.filter((visit) => partsOn(visit.frame).length > 0);
    const needed = new Set(session.subject.parts.map((part) =>
      live.findLast((visit) => hasPart(part, visit.frame))));
    session.visits = live.filter((visit, index) => index >= live.length - MAXIMUM_VISITS || needed.has(visit));
  }

  /** After undoing or redoing a copy: go to the frame the annotation is now
      on, with it selected. */
  function followHistory(action, command) {
    const journey = session.journeys.get(command);
    if (!journey || app.isScrubbing) return;
    const frame = action === 'undo' ? journey.from : action === 'redo' ? journey.to : null;
    if (frame === null || partsOn(frame).length === 0) return;
    if (app.isPlaying) app.pausePlayback();
    session.waitingSteps = 0;
    if (app.currentFrame !== frame) app.seekToFrame(frame);
    session.subject.select(frame);
  }

  app.undoHistory.addEventListener('history-changed', ({ detail: { action, command } }) => {
    if (!session) return;
    const { subject, known, skipped, paused } = session;
    for (const part of subject.parts) {
      const now = subject.framesWith(part);
      // Gone by the user's own doing, not by undoing how it got there.
      if (action !== 'undo') {
        for (const frame of known.get(part)) if (!now.has(frame)) skipped.get(part).add(frame);
      }
      for (const frame of now) skipped.get(part).delete(frame);
      known.set(part, now);
    }
    if (session.handledFrame === app.currentFrame && !app.isPlaying) {
      try {
        rememberVisit();
      } catch (error) {
        stop(`Tracking stopped, because ${error.message ?? error}.`);
        return;
      }
    }
    followHistory(action, command);
    if (paused && pausedGeometry(paused.frame) !== paused.geometry) resume();
    else reflect();
  });

  /* ---------- Stepping ---------- */

  /**
   * Called before stepping by a frame: returns whether to leave it to tracking
   * mode, which steps on once it is done with the current frame. Keys held
   * down are only slowed to that pace, while separate presses are counted.
   */
  function deferStep(delta, { isRepeat = false } = {}) {
    if (!session || app.isPlaying) return false;
    if (!isRepeat) session.ignoreHeldKey = false;
    if (session.paused) return session.ignoreHeldKey;
    if (session.handledFrame === app.currentFrame) return false;
    if (!isRepeat) session.waitingSteps += delta;
    return true;
  }

  function takeWaitingStep() {
    if (!session?.waitingSteps || session.paused) return;
    const direction = Math.sign(session.waitingSteps);
    session.waitingSteps -= direction;
    const frame = app.currentFrame;
    app.seekToFrame(frame + direction);
    if (app.currentFrame === frame) session.waitingSteps = 0;   // the first or last frame
  }

  /* ---------- Keeping up with the app ---------- */

  function reflect() {
    button.classList.toggle('mode-active', session !== null);
    button.classList.toggle('mode-paused', Boolean(session?.paused));
    const canStart = session !== null || Boolean(app.engine && findSubject().subject);
    button.classList.toggle('rail-button-unavailable', !canStart);
    button.title = session?.paused ? 'Accept the annotation as it is and go on tracking (t)'
      : session ? 'Stop tracking (t)'
        : canStart ? 'Track the selected annotation onto the frames you visit (t)'
          : 'Track an annotation onto the frames you visit (t): select one first';
    if (!session) return;
    const { subject, added, paused, bar } = session;
    const frames = [...added].filter((frame) => subject.parts.some((part) => session.known.get(part).has(frame)));
    bar.setCount(frames.length);
    bar.setPaused(paused);
  }

  button.addEventListener('click', (event) => toggle({ all: event.shiftKey }));
  app.addEventListener('frame-changed', () => {
    if (app.isPlaying) return;
    if (session) {
      if (app.isScrubbing) session.waitingSteps = 0;
      if (session.handledFrame !== app.currentFrame) session.bar.setNote('');
      arrive();
    } else {
      reflect();
    }
  });
  app.addEventListener('playback-changed', () => { if (session) arrive(); });
  app.addEventListener('selection-changed', () => { if (!session) reflect(); });
  app.addEventListener('document-changed', () => { if (!session) reflect(); });
  app.addEventListener('video-loaded', () => reflect());
  app.addEventListener('layers-changed', () => {
    if (session && !app.viewer.layers.includes(session.layer)) stop();
    else reflect();
  });
  reflect();

  /** Whether undoing or redoing this command is followed here (it made a
      copy while tracking is on), so nothing else should move the timeline. */
  function followsHistory(command) {
    return Boolean(session?.journeys.has(command));
  }

  /** Treat this frame as dealt with, so arriving on it adds no copy and keeps
      the selection: for undo and redo, which go to a frame to show what they
      changed, and must not make a new step there (that would end redo). */
  function leaveFrameAlone(frame) {
    if (!session) return;
    session.handledFrame = frame;
    session.waitingSteps = 0;
    session.bar.setNote('');
    latestArrival += 1;
  }

  return {
    get isActive() { return session !== null; },
    toggle, stop: () => stop(), deferStep, followsHistory, leaveFrameAlone,
  };
}
