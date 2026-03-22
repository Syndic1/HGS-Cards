/**
 * @file main.js
 * @description Landing page logic for Cards Against Humanity.
 *
 * Handles three primary user flows on the home page:
 *  1. **Create Game** -- Fetches available decks from the server, allows the
 *     player to select which decks to include, then sends a POST request to
 *     create a new game and redirects to the game page.
 *  2. **Join Game** -- Accepts a game code and player name, stores the name
 *     in sessionStorage, and navigates to the game URL.
 *  3. **Upload Custom Deck** -- Allows users to upload a CSV file containing
 *     custom black and white cards, which are imported into the database as
 *     a new deck.
 *
 * This script is loaded on `index.html` and wrapped in an IIFE to avoid
 * polluting the global scope.
 */
(function () {
  /* ------------------------------------------------------------------
   * DOM element references
   * ------------------------------------------------------------------ */

  /** @type {HTMLDivElement} Container where deck checkboxes are rendered */
  const deckListEl = document.getElementById('deck-list');

  /** @type {HTMLButtonElement} Triggers new game creation */
  const createGameBtn = document.getElementById('create-game-btn');

  /** @type {HTMLButtonElement} Triggers joining an existing game */
  const joinGameBtn = document.getElementById('join-game-btn');

  /** @type {HTMLInputElement} Text input for the six-character game code */
  const gameCodeInput = document.getElementById('game-code');

  /** @type {HTMLInputElement} Text input for the player's display name */
  const playerNameInput = document.getElementById('player-name');

  /** @type {HTMLInputElement} Text input for the creator's display name */
  const createPlayerNameInput = document.getElementById('create-player-name');

  /** @type {HTMLButtonElement} Triggers the custom deck CSV upload */
  const uploadBtn = document.getElementById('upload-deck-btn');

  /** @type {HTMLDivElement} Displays success or error messages after upload */
  const uploadResult = document.getElementById('upload-result');

  /** @type {Array<Object>} In-memory cache of deck metadata fetched from the server */
  let decks = [];

  /* ------------------------------------------------------------------
   * Deck loading and rendering
   * ------------------------------------------------------------------ */

  /**
   * Fetch the list of available decks from the API and render them.
   *
   * Each deck object includes an `id`, `name`, card counts
   * (`black_count`, `white_count`), `is_default` flag, and `times_played`.
   *
   * @async
   * @returns {Promise<void>}
   */
  async function loadDecks() {
    try {
      const res = await fetch('/api/decks');
      decks = await res.json();
      renderDecks();
    } catch (err) {
      deckListEl.innerHTML = '<p class="loading">Failed to load decks</p>';
    }
  }

  /**
   * Render the deck list as a series of checkbox items.
   *
   * Default decks are pre-checked and their checkbox is disabled so the
   * player cannot deselect them. Each non-default deck also receives a
   * delete button that sends a DELETE request to remove it from the server.
   */
  function renderDecks() {
    deckListEl.innerHTML = '';
    if (decks.length === 0) {
      deckListEl.innerHTML = '<p class="loading">No decks available</p>';
      return;
    }

    for (const deck of decks) {
      // Wrapper element for a single deck row
      const item = document.createElement('div');
      item.className = 'deck-item';

      // Checkbox -- default decks are always selected and non-toggleable
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = !!deck.is_default;
      cb.disabled = !!deck.is_default;
      cb.dataset.deckId = deck.id;

      // Deck display name
      const nameSpan = document.createElement('span');
      nameSpan.className = 'deck-name';
      nameSpan.textContent = deck.name;

      // Card count label showing black (B) and white (W) card totals
      const countSpan = document.createElement('span');
      countSpan.className = 'deck-count';
      countSpan.textContent = `${deck.black_count}B / ${deck.white_count}W`;

      item.appendChild(cb);
      item.appendChild(nameSpan);
      item.appendChild(countSpan);

      // Show a "played N time(s)" label when the deck has been used in past games
      if (deck.times_played > 0) {
        const playedSpan = document.createElement('span');
        playedSpan.className = 'deck-played';
        playedSpan.textContent = `(played ${deck.times_played} time${deck.times_played !== 1 ? 's' : ''})`;
        item.appendChild(playedSpan);
      }

      // Non-default decks can be deleted by the user
      if (!deck.is_default) {
        const delBtn = document.createElement('button');
        delBtn.className = 'deck-delete';
        delBtn.textContent = '\u00d7'; // multiplication sign used as a close/delete icon
        delBtn.title = 'Delete deck';
        delBtn.addEventListener('click', async () => {
          if (!confirm(`Delete deck "${deck.name}"?`)) return;
          try {
            await fetch(`/api/decks/${deck.id}`, { method: 'DELETE' });
            // Refresh the deck list after successful deletion
            loadDecks();
          } catch (err) {
            showToast('Failed to delete deck', 'error');
          }
        });
        item.appendChild(delBtn);
      }

      deckListEl.appendChild(item);
    }
  }

  /* ------------------------------------------------------------------
   * Create Game handler
   * ------------------------------------------------------------------ */

  /**
   * Click handler for the "Create Game" button.
   *
   * Gathers all selected deck IDs from the checkbox list, sends a POST
   * request to `/api/games` to create a new game session, prompts the
   * player for their display name, stores it in sessionStorage, and
   * redirects to the game lobby page.
   */
  createGameBtn.addEventListener('click', async () => {
    // Collect the IDs of every checked deck
    const selectedDecks = [];
    deckListEl.querySelectorAll('input[type="checkbox"]:checked').forEach(cb => {
      selectedDecks.push(parseInt(cb.dataset.deckId, 10));
    });

    try {
      // Disable the button to prevent duplicate submissions
      createGameBtn.disabled = true;
      const res = await fetch('/api/games', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deckIds: selectedDecks })
      });
      const data = await res.json();
      if (data.code) {
        // Read the creator's name from the input field
        const name = createPlayerNameInput.value.trim();
        if (!name) {
          createGameBtn.disabled = false;
          showToast('Enter your name', 'warning');
          createPlayerNameInput.focus();
          return;
        }
        // Persist the player name across page navigation via sessionStorage
        sessionStorage.setItem('playerName', name);
        window.location.href = `/game/${data.code}`;
      }
    } catch (err) {
      showToast('Failed to create game', 'error');
    } finally {
      createGameBtn.disabled = false;
    }
  });

  /* ------------------------------------------------------------------
   * Join Game handler
   * ------------------------------------------------------------------ */

  /**
   * Click handler for the "Join Game" button.
   *
   * Validates that the player has entered a game code and a name, stores
   * the name in sessionStorage, and navigates to the game page. The game
   * code is normalised to uppercase to match the server-generated format.
   */
  joinGameBtn.addEventListener('click', () => {
    const code = gameCodeInput.value.trim().toUpperCase();
    const name = playerNameInput.value.trim();

    if (!code) return showToast('Enter a game code', 'warning');
    if (!name) return showToast('Enter your name', 'warning');

    sessionStorage.setItem('playerName', name);
    window.location.href = `/game/${code}`;
  });

  /* ------------------------------------------------------------------
   * Keyboard shortcuts for the join form
   * ------------------------------------------------------------------ */

  // Pressing Enter in the player name field triggers the Join button
  playerNameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') joinGameBtn.click();
  });

  // Pressing Enter in the game code field moves focus to the name input
  gameCodeInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') playerNameInput.focus();
  });

  /* ------------------------------------------------------------------
   * Upload Custom Deck handler
   * ------------------------------------------------------------------ */

  /**
   * Click handler for the "Upload Deck" button.
   *
   * Reads the deck name, optional description, and CSV file from the form,
   * constructs a `FormData` payload, and sends it to `/api/decks/upload`.
   * On success the upload result area shows the imported/skipped counts
   * and the deck list is refreshed. On failure an error message is shown.
   */
  uploadBtn.addEventListener('click', async () => {
    const name = document.getElementById('deck-name').value.trim();
    const description = document.getElementById('deck-description').value.trim();
    const fileInput = document.getElementById('deck-file');
    const file = fileInput.files[0];

    // Basic client-side validation before sending
    if (!name) return showToast('Deck name is required', 'warning');
    if (!file) return showToast('Select a CSV file', 'warning');

    // Build multipart form data with deck metadata and the CSV file
    const formData = new FormData();
    formData.append('name', name);
    formData.append('description', description);
    formData.append('file', file);

    try {
      uploadBtn.disabled = true;
      const res = await fetch('/api/decks/upload', { method: 'POST', body: formData });
      const data = await res.json();

      if (res.ok) {
        // Display success feedback with import statistics
        uploadResult.className = 'upload-result success';
        uploadResult.textContent = `Imported ${data.imported} cards. ${data.skipped.length} skipped.`;
        // Reset the form fields after a successful upload
        document.getElementById('deck-name').value = '';
        document.getElementById('deck-description').value = '';
        fileInput.value = '';
        // Refresh deck list to include the newly uploaded deck
        loadDecks();
      } else {
        // Display the server-provided error message
        uploadResult.className = 'upload-result error';
        uploadResult.textContent = data.error;
      }
    } catch (err) {
      uploadResult.className = 'upload-result error';
      uploadResult.textContent = 'Upload failed';
    } finally {
      uploadBtn.disabled = false;
    }
  });

  /* ------------------------------------------------------------------
   * Toast notification helper
   * ------------------------------------------------------------------ */

  /**
   * Display a temporary toast notification at the bottom-right of the screen.
   *
   * The toast automatically removes itself after 3 seconds. CSS animations
   * handle the slide-in and fade-out behaviour.
   *
   * @param {string} message - The text to display.
   * @param {string} [type=''] - Optional modifier class: 'success', 'warning', or 'error'.
   */
  function showToast(message, type = '') {
    const container = document.getElementById('toast-container');
    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.textContent = message;
    container.appendChild(toast);
    // Auto-remove after the CSS animation completes (3 seconds total)
    setTimeout(() => toast.remove(), 3000);
  }

  /* ------------------------------------------------------------------
   * Initialisation
   * ------------------------------------------------------------------ */

  // Load available decks as soon as the page is ready
  loadDecks();
})();
