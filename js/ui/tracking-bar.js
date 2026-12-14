// The bar at the top of the canvas while tracking mode is on: what is being
// tracked, how it is aligned, and how to go on when it lost track. The mode
// itself is js/alignment/track.js.

import { createPillSlider } from './pill-slider.js';

/**
 * @param {HTMLElement} container  What to float the bar in.
 * @param {object} options
 * @param {string} options.name  What is being tracked.
 * @param {Array<[string, string]>} options.choices  The ways to align it, as
 *   [id, text]; the first is chosen. With only one there is no switch.
 */
export function createTrackingBar(container, { name, choices, onChoose, onAccept, onStop }) {
  const element = document.createElement('div');
  element.className = 'tracking-bar';
  element.setAttribute('role', 'status');

  const dot = document.createElement('span');
  dot.className = 'tracking-bar-dot';
  const message = document.createElement('span');
  message.className = 'tracking-bar-message';
  const acceptButton = document.createElement('button');
  acceptButton.type = 'button';
  acceptButton.className = 'tracking-bar-accept';
  acceptButton.textContent = 'Accept as is';
  const shortcut = document.createElement('kbd');
  shortcut.textContent = 'T';
  acceptButton.append(shortcut);
  acceptButton.addEventListener('click', onAccept);
  const stopButton = document.createElement('button');
  stopButton.type = 'button';
  stopButton.className = 'tracking-bar-stop';
  stopButton.title = 'Stop tracking (Escape)';
  stopButton.setAttribute('aria-label', 'Stop tracking');
  stopButton.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4 12 12M12 4 4 12"/></svg>';
  stopButton.addEventListener('click', onStop);

  element.append(dot, message, acceptButton);
  if (choices.length > 1) {
    element.append(createPillSlider({
      options: choices, value: choices[0][0], onChange: onChoose, label: 'How to align it',
    }).element);
  }
  element.append(stopButton);
  container.appendChild(element);

  let count = 0;
  let note = '';
  let paused = null;
  function update() {
    element.classList.toggle('tracking-bar-paused', paused !== null);
    acceptButton.hidden = paused === null;
    message.textContent = paused
      ? `No clear match on frame ${paused.frame}: correct it to go on`
      : `Tracking ${name} · ${note || `${count} frame${count === 1 ? '' : 's'} added`}`;
    message.title = paused ? `Not aligned, because ${paused.refusal}.` : '';
  }
  update();

  return {
    setCount(value) { count = value; update(); },
    /** Something to say about the current frame, in place of the count. */
    setNote(value) { note = value; update(); },
    /** { frame, refusal } while tracking waits for the user, or null. */
    setPaused(value) { paused = value; update(); },
    setBusy(busy) { element.classList.toggle('tracking-bar-busy', busy); },
    remove() { element.remove(); },
  };
}
