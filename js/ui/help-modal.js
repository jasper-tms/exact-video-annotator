// The Help window, opened from the toolbar's Help button or with "?": every
// hotkey, grouped by what it is for, then those of the plugins in use, and
// where to read about plugins. A native <dialog>, built once; the plugins'
// hotkeys are looked up whenever it opens.
//
// A new hotkey belongs in HOTKEY_GROUPS here as well as in ARCHITECTURE.md's
// keyboard map (test/smoke-test.mjs checks the ones shown on buttons).

import { findPlugin } from '../plugins/registry.js';

/** The wiki's guide to building, publishing and adding plugins (the same text
    as the building-video-examiner-plugins skill). */
export const PLUGIN_GUIDE_URL =
  'https://github.com/jasper-tms/exact-video-annotator/wiki/Building-plugins';

const COMMAND_OR_CONTROL = /Mac|iPhone|iPad/.test(navigator.platform) ? 'Cmd' : 'Ctrl';

// Each hotkey: the ways to press it, each a list of keys held together, and
// what it does. Plugins list theirs in the same form (`hotkeys` in their
// description). 'CommandOrControl' is shown as what the user's computer has.
const HOTKEY_GROUPS = [
  { name: 'Opening files', hotkeys: [
    { keys: [['CommandOrControl', 'V']],
      description: 'Open a copied video or image, or the one at a copied web address' },
  ] },
  { name: 'Moving through the video', hotkeys: [
    { keys: [['Space']], description: 'Play or pause' },
    { keys: [['←'], ['→']], description: 'Step one frame back or forward' },
    { keys: [[','], ['.']], description: 'The same' },
    { keys: [['['], [']']], description: 'Jump to the previous or next annotated frame' },
  ] },
  { name: 'View', hotkeys: [
    { keys: [['F']], description: 'Fit the view to the content' },
    { keys: [['V']], description: 'Show or hide the selected layer' },
    { keys: [['0']], description: 'Open or close the details panel' },
    { keys: [['?']], description: 'Open or close this window' },
  ] },
  { name: 'Drawing', hotkeys: [
    { keys: [['1']], description: 'Pan the view' },
    { keys: [['2']], description: 'Add points' },
    { keys: [['3']], description: 'Draw lines' },
    { keys: [['4']], description: 'Draw polylines' },
    { keys: [['Enter'], ['Esc']], description: 'Finish a polyline, leaving it open' },
    { keys: [['Backspace']], description: 'Take back the last corner while drawing' },
    { keys: [['A']], description: 'Make new annotations show on every frame, or only on their own' },
  ] },
  { name: 'Editing', hotkeys: [
    { keys: [['S']], description: 'Select the point or corner nearest the cursor' },
    { keys: [['Shift', 'arrows']], description: 'Move the selection by one pixel' },
    { keys: [['Shift', 'Alt', 'arrows']],
      description: 'Move it by a tenth of a pixel, where the layer allows fractional coordinates' },
    { keys: [['Delete']], description: 'Delete the selection' },
    { keys: [['Esc']], description: 'Clear the selection' },
    { keys: [['CommandOrControl', 'Z']], description: 'Undo, going to the frame of what it changed' },
    { keys: [['Shift', 'CommandOrControl', 'Z']], description: 'Redo, going to the frame of what it changed' },
    { keys: [['Right-click']], description: 'On another frame\'s annotation: go to its frame, or delete it' },
  ] },
  { name: 'Copying to other frames', hotkeys: [
    { keys: [['CommandOrControl', 'C'], ['CommandOrControl', 'V']],
      description: 'Copy the selected annotation, and paste it onto another frame' },
    { keys: [['Ctrl', 'A']], description: 'Align what you just pasted with the image' },
    { keys: [['T']], description: 'Track the selected annotation: each frame you visit gets a copy, aligned '
      + 'with the image. Again to stop, or to go on after a pause' },
  ] },
];

function createElement(tagName, { className = '', text = '' } = {}, children = []) {
  const element = document.createElement(tagName);
  if (className) element.className = className;
  if (text) element.textContent = text;
  element.append(...children);
  return element;
}

/** One way to press a hotkey, as key caps joined by plus signs. */
function keyCombination(keys) {
  return createElement('span', { className: 'help-key-combination' }, keys.flatMap((key, index) => {
    const cap = createElement('kbd', { text: key === 'CommandOrControl' ? COMMAND_OR_CONTROL : key });
    return index === 0 ? [cap] : ['+', cap];
  }));
}

function hotkeyGroup({ name, hotkeys }) {
  return createElement('section', { className: 'help-hotkey-group' }, [
    createElement('h4', { text: name }),
    createElement('dl', {}, hotkeys.flatMap(({ keys, description }) => [
      createElement('dt', {}, keys.map(keyCombination)),
      createElement('dd', { text: description }),
    ])),
  ]);
}

/** The hotkeys of each plugin that some layer belongs to and that lists them. */
function pluginHotkeyGroups(app) {
  const pluginIds = new Set(app.annotationLayers.map((layer) => layer.plugin?.id).filter(Boolean));
  return [...pluginIds].flatMap((pluginId) => {
    const plugin = findPlugin(pluginId);
    if (!plugin?.hotkeys?.length) return [];
    try {
      return [hotkeyGroup({ name: `${plugin.name} plugin`, hotkeys: plugin.hotkeys })];
    } catch (error) {
      // A plugin's mistake must not keep the rest of the window from opening.
      console.warn(`The plugin ${pluginId} lists its hotkeys in a form that can't be shown:`, error);
      return [];
    }
  });
}

export function initializeHelpModal(app, triggerButtonElement) {
  const dialogElement = createElement('dialog', { className: 'settings-dialog help-dialog' });
  // Focusable (but not by Tab), so that opening it highlights no link or button.
  dialogElement.tabIndex = -1;

  const closeButton = createElement('button', { className: 'settings-dialog-close', text: 'Close' });
  closeButton.type = 'button';
  closeButton.addEventListener('click', () => dialogElement.close());

  const pluginGuideLink = createElement('a', { text: 'How to add and build plugins' });
  pluginGuideLink.href = PLUGIN_GUIDE_URL;
  pluginGuideLink.target = '_blank';
  pluginGuideLink.rel = 'noopener';

  const hotkeyGroupsElement = createElement('div', { className: 'help-hotkey-groups' });

  dialogElement.append(
    createElement('h2', { text: 'Help' }),
    createElement('section', { className: 'settings-section' }, [
      createElement('h3', { className: 'settings-section-heading', text: 'Hotkeys' }),
      hotkeyGroupsElement,
      createElement('p', { className: 'settings-section-hint', text: 'Event types have keys of their own, '
        + 'which you choose in the details panel of a Frames layer. They win over S, T, ? and plugins\' keys.' }),
    ]),
    createElement('section', { className: 'settings-section' }, [
      createElement('h3', { className: 'settings-section-heading', text: 'Plugins' }),
      createElement('p', { className: 'help-plugins' }, [pluginGuideLink]),
    ]),
    closeButton,
  );

  // A click on the backdrop lands on the dialog itself, outside its box.
  dialogElement.addEventListener('click', (event) => {
    if (event.target !== dialogElement) return;
    const panel = dialogElement.getBoundingClientRect();
    if (event.clientX < panel.left || event.clientX > panel.right
      || event.clientY < panel.top || event.clientY > panel.bottom) dialogElement.close();
  });
  // Trying out a hotkey while reading about it must not change anything
  // behind the window.
  dialogElement.addEventListener('keydown', (event) => {
    event.stopPropagation();
    if (event.key === '?') dialogElement.close();
  });
  document.body.appendChild(dialogElement);

  app.openHelp = () => {
    if (dialogElement.open) return;
    hotkeyGroupsElement.replaceChildren(...HOTKEY_GROUPS.map(hotkeyGroup), ...pluginHotkeyGroups(app));
    dialogElement.showModal();
    dialogElement.focus();
    dialogElement.scrollTop = 0;
  };
  triggerButtonElement.addEventListener('click', () => app.openHelp());
}
