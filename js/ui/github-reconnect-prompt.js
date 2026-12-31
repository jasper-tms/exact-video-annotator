// The small box shown at startup when private plugins cannot load because the
// GitHub connection has expired (or was never made in this browser). A browser
// blocks a GitHub popup that no click started, so the app cannot reconnect on
// its own: this box is there to be clicked. It closes by itself once the
// connection comes through, from here or anywhere else in the app.

import { hadSession, hasSession } from '../plugins/private-github-loader.js';

export function showGitHubReconnectPrompt(app) {
  const isExpired = hadSession();
  const buttonText = isExpired ? 'Reconnect GitHub' : 'Connect GitHub';

  const dialogElement = document.createElement('dialog');
  dialogElement.className = 'settings-dialog github-reconnect-dialog';
  const title = document.createElement('p');
  title.id = 'github-reconnect-title';
  title.className = 'github-reconnect-title';
  title.textContent = isExpired ? 'Your GitHub connection expired' : 'GitHub is not connected';
  dialogElement.setAttribute('aria-labelledby', title.id);
  const explanation = document.createElement('p');
  explanation.className = 'github-reconnect-explanation';
  explanation.textContent = isExpired
    ? 'Click to restore access to your private plugins'
    : 'Click to load your private plugins';
  const connectButton = document.createElement('button');
  connectButton.type = 'button';
  connectButton.className = 'github-reconnect-button';
  connectButton.textContent = buttonText;
  const dismissButton = document.createElement('button');
  dismissButton.type = 'button';
  dismissButton.className = 'github-reconnect-dismiss';
  dismissButton.textContent = 'Not now';
  dialogElement.append(title, explanation, connectButton, dismissButton);

  connectButton.addEventListener('click', async () => {
    connectButton.disabled = true;
    connectButton.textContent = 'Connecting to GitHub…';
    // On success the event below closes the box. Otherwise a message has said
    // why, and the box stays for another try.
    await app.reconnectGitHub();
    connectButton.disabled = false;
    connectButton.textContent = buttonText;
  });
  dismissButton.addEventListener('click', () => dialogElement.close());

  const closeOnceConnected = () => { if (hasSession()) dialogElement.close(); };
  app.addEventListener('plugin-sources-changed', closeOnceConnected);
  // Also follows Escape.
  dialogElement.addEventListener('close', () => {
    app.removeEventListener('plugin-sources-changed', closeOnceConnected);
    dialogElement.remove();
  });

  document.body.appendChild(dialogElement);
  dialogElement.showModal();
  connectButton.focus();
}
