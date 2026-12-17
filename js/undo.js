// Undo/redo history. Every mutation of the annotation document flows through
// execute() as a command object { label, apply(), revert() } whose two
// functions are exact inverses. Every change dispatches 'history-changed',
// whose detail.action is 'execute', 'undo', 'redo' or 'clear', and whose
// detail.command is the command concerned (none for 'clear'). Just before an
// undo or redo changes anything, 'history-changing' is dispatched with the
// same detail, so a listener can see the document as it was.

const MAXIMUM_HISTORY_LENGTH = 500;

export class UndoHistory extends EventTarget {
  #undoStack = [];
  #redoStack = [];

  execute(command) {
    command.apply();
    this.#undoStack.push(command);
    if (this.#undoStack.length > MAXIMUM_HISTORY_LENGTH) this.#undoStack.shift();
    this.#redoStack.length = 0;
    this.dispatchEvent(new CustomEvent('history-changed', { detail: { action: 'execute', command } }));
  }

  undo() {
    const command = this.#undoStack.at(-1);
    if (!command) return;
    this.dispatchEvent(new CustomEvent('history-changing', { detail: { action: 'undo', command } }));
    this.#undoStack.pop();
    command.revert();
    this.#redoStack.push(command);
    this.dispatchEvent(new CustomEvent('history-changed', { detail: { action: 'undo', command } }));
  }

  redo() {
    const command = this.#redoStack.at(-1);
    if (!command) return;
    this.dispatchEvent(new CustomEvent('history-changing', { detail: { action: 'redo', command } }));
    this.#redoStack.pop();
    command.apply();
    this.#undoStack.push(command);
    this.dispatchEvent(new CustomEvent('history-changed', { detail: { action: 'redo', command } }));
  }

  get canUndo() { return this.#undoStack.length > 0; }
  get canRedo() { return this.#redoStack.length > 0; }
  get nextUndoLabel() { return this.#undoStack.at(-1)?.label ?? null; }
  get nextRedoLabel() { return this.#redoStack.at(-1)?.label ?? null; }

  clear() {
    this.#undoStack.length = 0;
    this.#redoStack.length = 0;
    this.dispatchEvent(new CustomEvent('history-changed', { detail: { action: 'clear' } }));
  }
}
