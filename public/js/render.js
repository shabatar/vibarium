// Redraws everything from the current state.
import { renderGrid } from './cards.js';
import { renderChat } from './chat.js';
import { renderDrawer } from './drawer.js';
import { settlePending } from './state.js';

export function render() {
  settlePending();
  renderGrid();
  renderDrawer();
  renderChat();
}
