// Transient notifications. Installs app.showToast; each toast fades in, dismisses
// itself after a timeout (longer for errors), can be dismissed early by clicking
// it, and is dropped oldest-first once more than a few are on screen. The toast
// container is pointer-events: none (see style.css) so it never blocks the
// canvas; each toast opts back into pointer events so its click still works.
//
// A sticky toast ({ sticky: true }) has no timeout and the user dismisses it only
// from its own close button, leaving its text selectable — for messages meant to be read
// slowly or copied from, like a load refusal carrying an ffmpeg command.
//
// An action ({ action: { label, onSelect } }) adds a button that runs onSelect
// and dismisses the toast — for a problem the user can fix from right there,
// like choosing a video's file again after it was moved. A toast offering an
// action is always sticky: the offer should not vanish on a timer.
//
// A toast about media that could not be opened ({ dismissOnMediaLoad: true })
// also dismisses, sticky or not, once some media does load, which
// app.dismissMediaLoadFailureToasts() announces.

const MAXIMUM_VISIBLE_TOASTS = 4;
const DEFAULT_DURATION_MILLISECONDS = 4000;
const ERROR_DURATION_MILLISECONDS = 8000;
// Long fallback so a toast is still removed if its fade-out never fires a
// transitionend (for example, when the tab is backgrounded).
const FADE_OUT_FALLBACK_MILLISECONDS = 600;

export function initializeToasts(app, containerElement) {
  // Toasts currently counted as "on screen" (front is oldest). A toast leaves
  // this list the moment it starts dismissing, even though its element lingers
  // briefly while it fades out.
  const liveToasts = [];

  function dismiss(toast) {
    const index = liveToasts.indexOf(toast);
    if (index === -1) return;   // already dismissing
    liveToasts.splice(index, 1);
    if (toast.dismissTimerId !== undefined) clearTimeout(toast.dismissTimerId);

    toast.classList.remove('toast-visible');
    toast.classList.add('toast-leaving');

    let removed = false;
    const removeFromDocument = () => {
      if (removed) return;
      removed = true;
      toast.remove();
    };
    toast.addEventListener('transitionend', removeFromDocument, { once: true });
    setTimeout(removeFromDocument, FADE_OUT_FALLBACK_MILLISECONDS);
  }

  app.dismissMediaLoadFailureToasts = () => {
    // Over a copy, since dismissing removes the toast from liveToasts.
    for (const toast of [...liveToasts]) {
      if (toast.dismissOnMediaLoad) dismiss(toast);
    }
  };

  app.showToast = (message, {
    kind = 'info', sticky = false, action = null, dismissOnMediaLoad = false,
  } = {}) => {
    const toast = document.createElement('div');
    toast.className = `toast toast-${kind}`;
    toast.dismissOnMediaLoad = dismissOnMediaLoad;
    if (action) sticky = true;

    if (sticky) {
      // A whole-body click target would eat the click that was trying to
      // select text, so only the close button of a sticky toast dismisses it
      // on a click.
      toast.classList.add('toast-sticky');
      const messageElement = document.createElement('span');
      messageElement.textContent = message;
      const closeButton = document.createElement('button');
      closeButton.type = 'button';
      closeButton.className = 'toast-close-button';
      closeButton.setAttribute('aria-label', 'Dismiss');
      closeButton.textContent = '✕';
      closeButton.addEventListener('click', () => dismiss(toast));
      toast.append(messageElement);
      if (action) {
        const actionButton = document.createElement('button');
        actionButton.type = 'button';
        actionButton.className = 'toast-action-button';
        actionButton.textContent = action.label;
        actionButton.addEventListener('click', () => {
          dismiss(toast);
          action.onSelect();
        });
        toast.append(actionButton);
      }
      toast.append(closeButton);
    } else {
      toast.textContent = message;
      toast.addEventListener('click', () => dismiss(toast));
    }

    containerElement.appendChild(toast);
    liveToasts.push(toast);

    // Keep at most a few on screen, dropping the oldest first — but never drop
    // a sticky toast to make room for a transient one: sticky means the user
    // has not finished with it until they say so.
    while (liveToasts.length > MAXIMUM_VISIBLE_TOASTS) {
      const oldestTransientToast =
        liveToasts.find((candidate) => !candidate.classList.contains('toast-sticky'));
      dismiss(oldestTransientToast ?? liveToasts[0]);
    }

    // Fade in on the next frame so the initial (hidden) state is painted first.
    requestAnimationFrame(() => toast.classList.add('toast-visible'));

    if (!sticky) {
      const duration = kind === 'error' ? ERROR_DURATION_MILLISECONDS : DEFAULT_DURATION_MILLISECONDS;
      toast.dismissTimerId = setTimeout(() => dismiss(toast), duration);
    }

    return toast;
  };
}
