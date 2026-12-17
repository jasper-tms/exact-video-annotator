// Right-clicking an annotation that belongs to another frame (one drawn
// faintly on the frame on screen) opens a tiny menu: "Go to frame" goes to the
// annotation's frame and selects it there, and "Delete" deletes it, as one
// undo step. Right-clicking anything else opens nothing.
//
// The menu closes when one of its entries is chosen, on Escape, on a press
// anywhere outside it, on the mouse wheel, and whenever the frame or the
// document changes.

import { hitTestLayer } from '../tools/annotation-dragging.js';

/**
 * @param {object} app
 * @param {HTMLCanvasElement} stageCanvas  The canvas annotations are drawn on.
 */
export function initializeAnnotationContextMenu(app, stageCanvas) {
  let menu = null;

  stageCanvas.addEventListener('contextmenu', (event) => {
    closeMenu();
    const target = offFrameAnnotationAt(app, app.viewer.worldFromPointerEvent(event));
    if (target) openMenu(target, event.clientX, event.clientY);
  });

  function openMenu({ layer, item }, clientX, clientY) {
    menu = document.createElement('div');
    menu.className = 'annotation-context-menu';
    menu.setAttribute('role', 'menu');
    menu.append(
      menuEntry('Go to frame', () => goToItem(app, layer, item)),
      menuEntry('Delete', () => deleteItem(app, layer, item)),
    );
    document.body.appendChild(menu);
    // Open at the pointer, but kept inside the window.
    const { width, height } = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(0, Math.min(clientX, window.innerWidth - width))}px`;
    menu.style.top = `${Math.max(0, Math.min(clientY, window.innerHeight - height))}px`;
  }

  function menuEntry(text, action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('role', 'menuitem');
    button.textContent = text;
    button.addEventListener('click', () => {
      closeMenu();
      action();
    });
    return button;
  }

  function closeMenu() {
    menu?.remove();
    menu = null;
  }

  window.addEventListener('pointerdown', (event) => {
    if (menu && !menu.contains(event.target)) closeMenu();
  }, { capture: true });
  window.addEventListener('keydown', (event) => {
    if (menu && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeMenu();
    }
  }, { capture: true });
  window.addEventListener('wheel', closeMenu, { capture: true, passive: true });
  window.addEventListener('blur', closeMenu);
  window.addEventListener('resize', closeMenu);
  app.addEventListener('frame-changed', closeMenu);
  app.addEventListener('document-changed', closeMenu);
}

/**
 * The annotation under worldPoint, when it belongs to a frame other than the
 * one on screen: { layer, item }, or null. Every visible coordinates layer is
 * asked, the active one first and then the rest from the top down; the first
 * annotation hit decides, so one on the current frame opens no menu.
 */
function offFrameAnnotationAt(app, worldPoint) {
  const active = app.findAnnotationLayerForType('coordinates');
  const layers = [active, ...app.annotationLayers.slice().reverse()]
    .filter((layer, index, all) => layer && all.indexOf(layer) === index)
    .filter((layer) => layer.type === 'coordinates' && layer.visible && layer.hitTest);
  for (const layer of layers) {
    const hit = hitTestLayer(app, layer, worldPoint);
    if (!hit) continue;
    const item = layer.getItem(hit.itemId);
    if (!item || item.frame === null || item.frame === app.currentFrame) return null;
    return { layer, item };
  }
  return null;
}

function goToItem(app, layer, item) {
  if (!layer.getItem(item.id)) return;
  if (app.isPlaying) app.pausePlayback();
  app.seekToFrame(item.frame);
  app.setSelection({ layerId: layer.id, itemId: item.id, vertexIndex: null });
}

function deleteItem(app, layer, item) {
  const command = layer.isEditable ? layer.commandDeleteItem(item.id) : null;
  if (!command) return;
  if (app.selection?.layerId === layer.id && app.selection.itemId === item.id) app.setSelection(null);
  app.undoHistory.execute(command);
}
