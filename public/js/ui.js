/* Shared by the home page and the game page. Everything is built with textContent:
   names and card text come from other players and uploaded decks, so none of it is ever parsed as HTML. */
/* Table colours. Each player picks their own; it is remembered in this browser. */
const TABLES = {
  'Dusty blue': ['#3d5a80', '#2b4160'],
  'Cobalt': ['#2a3fd6', '#1c2b9c'],
  'Card-table green': ['#1f6b4a', '#154d35'],
  'Midnight navy': ['#1f2a44', '#151d31'],
  'Aubergine': ['#4a2545', '#331830'],
  'Deep teal': ['#1d5560', '#133b43'],
  'Brick red': ['#a63d2f', '#7c2c21'],
  'Charcoal': ['#2e2e33', '#1e1e22']
};

function setTable(name) {
  if (!TABLES[name]) name = 'Dusty blue';
  document.documentElement.style.setProperty('--table', TABLES[name][0]);
  document.documentElement.style.setProperty('--table-deep', TABLES[name][1]);
  localStorage.setItem('table', name);
  for (const b of document.querySelectorAll('.swatch')) b.setAttribute('aria-pressed', b.title === name);
}
setTable(localStorage.getItem('table')); // this script is in <head>, so the colour is set before first paint

document.addEventListener('DOMContentLoaded', () => {
  for (const holder of document.querySelectorAll('.colour-picker')) {
    holder.append(UI.el('span', 'label', 'Table colour'), ...Object.keys(TABLES).map((name) => {
      const b = UI.el('button', 'swatch');
      b.type = 'button';
      b.title = name;
      b.setAttribute('aria-label', name);
      b.style.background = TABLES[name][0];
      b.addEventListener('click', () => setTable(name));
      return b;
    }));
  }
  setTable(localStorage.getItem('table'));
});

const UI = {
  el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  },

  toast(message, type = '') {
    const toast = UI.el('div', `toast ${type}`, message);
    toast.setAttribute('role', 'status');
    document.getElementById('toasts').append(toast);
    setTimeout(() => toast.remove(), 4000);
  },

  /**
   * A searchable checklist of decks inside `root`. `onToggle(deck, checked)` fires on each change.
   * Returns { set(ids, editable), checked() }. When not editable it collapses to a one-line
   * summary of the chosen decks, which is what players who are not the host see.
   */
  deckPicker(root, decks, onToggle) {
    const { el } = UI;
    const filter = el('input', 'deck-filter');
    filter.type = 'search';
    filter.placeholder = `Search ${decks.length} decks`;
    filter.setAttribute('aria-label', 'Search decks');
    const list = el('div', 'deck-list');
    const summary = el('p', 'deck-summary');

    const rows = decks.map((deck) => {
      const label = el('label', 'deck');
      const input = el('input');
      input.type = 'checkbox';
      input.addEventListener('change', () => {
        summarise();
        onToggle(deck, input.checked);
      });
      label.append(input, el('span', 'deck-name', deck.name),
        el('span', 'deck-count', `${deck.black_count} prompts, ${deck.white_count} answers`));
      list.append(label);
      return { deck, label, input };
    });

    filter.addEventListener('input', () => {
      const q = filter.value.trim().toLowerCase();
      for (const r of rows) r.label.hidden = !r.deck.name.toLowerCase().includes(q);
    });

    function summarise() {
      const chosen = rows.filter(r => r.input.checked).map(r => r.deck);
      const sum = (k) => chosen.reduce((n, d) => n + Number(d[k]), 0).toLocaleString();
      const names = root.classList.contains('read-only') ? `${chosen.map(d => d.name).join(', ')}: ` : '';
      summary.textContent = chosen.length
        ? `${names}${chosen.length} deck${chosen.length > 1 ? 's' : ''}, ${sum('black_count')} prompts and ${sum('white_count')} answers`
        : 'No decks chosen yet';
    }

    root.replaceChildren(...(decks.length > 8 ? [filter] : []), list, summary);
    return {
      set(ids, editable = true) {
        root.classList.toggle('read-only', !editable);
        for (const r of rows) {
          r.input.checked = !!r.deck.is_default || ids.has(r.deck.id);
          r.input.disabled = !editable || !!r.deck.is_default;
        }
        summarise();
      },
      checked: () => rows.filter(r => r.input.checked).map(r => r.deck.id)
    };
  }
};
