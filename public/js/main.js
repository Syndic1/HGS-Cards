/* Home page: join a game by code, start a new one, or upload a deck. */
(() => {
  const { toast, deckPicker } = UI;
  const $ = (id) => document.getElementById(id);
  const nameInput = $('player-name');
  let picker = null;

  nameInput.value = localStorage.getItem('playerName') || '';

  /** The name, or nothing (after pointing the player at the field) if it is empty. */
  function playerName() {
    const name = nameInput.value.trim();
    if (!name) {
      toast('Enter your name first', 'warning');
      nameInput.focus();
      return null;
    }
    localStorage.setItem('playerName', name);
    sessionStorage.setItem('playerName', name); // the game page joins with this
    return name;
  }

  async function loadDecks() {
    try {
      const decks = await (await fetch('/api/decks')).json();
      if (!Array.isArray(decks)) throw new Error(decks.error);
      picker = deckPicker($('deck-picker'), decks,
        () => localStorage.setItem('decks', JSON.stringify(picker.checked())),
        deleteDeck);
      // First visit: start from the two most-played decks (the list arrives most-played first).
      const saved = JSON.parse(localStorage.getItem('decks') || 'null') || decks.slice(0, 2).map(d => d.id);
      picker.set(new Set(saved));
    } catch (err) {
      $('deck-picker').textContent = 'The decks could not be loaded. Refresh to try again.';
    }
  }

  async function deleteDeck(deck) {
    if (!confirm(`Delete the deck "${deck.name}" for everyone? This cannot be undone.`)) return;
    const res = await fetch(`/api/decks/${deck.id}`, { method: 'DELETE' });
    if (res.ok) toast(`Deleted "${deck.name}"`, 'success');
    else toast((await res.json()).error, 'warning');
    loadDecks();
  }

  $('join-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const code = $('game-code').value.trim().toUpperCase();
    if (!code) return $('game-code').focus();
    if (!playerName()) return;
    const res = await fetch(`/api/games/${encodeURIComponent(code)}`).catch(() => null);
    if (!res || !res.ok) return toast(res && res.status === 404 ? `There is no game with the code ${code}` : 'The server could not be reached', 'warning');
    location.href = `/game/${code}`;
  });

  $('create-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!picker) return;
    if (!playerName()) return;
    const button = $('create-game-btn');
    button.disabled = true;
    try {
      const res = await fetch('/api/games', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deckIds: picker.checked() })
      });
      const data = await res.json();
      if (!res.ok) return toast(data.error, 'warning');
      location.href = `/game/${data.code}`;
    } catch (err) {
      toast('The server could not be reached', 'warning');
    } finally {
      button.disabled = false;
    }
  });

  $('upload-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const result = $('upload-result');
    const button = $('upload-deck-btn');
    button.disabled = true;
    try {
      const res = await fetch('/api/decks/upload', { method: 'POST', body: new FormData(e.target) });
      const data = await res.json();
      if (res.ok) {
        const skipped = data.skipped.length ? ` ${data.skipped.length} rows were skipped (first: row ${data.skipped[0].row}, ${data.skipped[0].reason}).` : '';
        result.textContent = `Uploaded ${data.imported} cards.${skipped}`;
        e.target.reset();
        loadDecks();
      } else {
        result.textContent = data.error;
      }
    } catch (err) {
      result.textContent = 'The upload did not reach the server. Try again.';
    } finally {
      button.disabled = false;
    }
  });

  loadDecks();
})();
