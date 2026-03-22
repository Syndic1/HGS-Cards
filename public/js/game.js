/**
 * @file game.js
 * @description Real-time game client for Cards Against Humanity.
 *
 * This module manages the entire in-game experience once a player navigates
 * to `/game/:code`. It uses Socket.IO for bidirectional communication with
 * the server and handles three distinct views:
 *
 *  1. **Lobby view** -- Players wait here before the game starts. The host
 *     can configure settings (points to win, deck selection) and start the game.
 *  2. **Game view** -- The active gameplay area. Each round, a black card is
 *     displayed and players select white cards from their hand to submit.
 *     The Card Czar then reviews all anonymous submissions and picks a winner.
 *  3. **Game-over view** -- Displays the final scoreboard when a player reaches
 *     the target score.
 *
 * Reconnection: On every Socket.IO (re)connect, the client re-emits `join_game`
 * so the server always has a fresh socket ID. If the game is in progress the
 * server responds with `reconnect_state` to restore the full UI.
 *
 * Debug logging: All socket events are logged to the browser console with a
 * `[CaH]` prefix.  Filter the console by "CaH" to see only game traffic.
 * Set the `DEBUG` constant to `false` to silence routine logs.
 *
 * Depends on:
 *  - Socket.IO client (`/socket.io/socket.io.js`)
 *  - Card rendering utilities (`/js/cards.js` -- the global `Cards` object)
 *
 * Wrapped in an IIFE to keep all state and helpers out of the global scope.
 */
(function () {
  /* ==================================================================
   * Socket.IO connection and game identification
   * ================================================================== */

  /** @type {Socket} The Socket.IO client instance */
  const socket = io();

  /* ==================================================================
   * Client-side debug logging
   *
   * All socket events are logged to the browser console with a [CaH]
   * prefix for easy filtering.  Open DevTools → Console and filter by
   * "CaH" to see only game traffic.
   * ================================================================== */
  const DEBUG = true; // flip to false to silence console noise
  function log(...args) { if (DEBUG) console.log('[CaH]', ...args); }
  function warn(...args) { console.warn('[CaH]', ...args); }
  function error(...args) { console.error('[CaH]', ...args); }

  /* ==================================================================
   * Card Czar notification sound (Web Audio API)
   *
   * Plays a short two-tone ascending "ding" to alert the player that
   * they are the new Card Czar.  The AudioContext is lazily created on
   * first call — by that point the player has already interacted with
   * the page, satisfying browser autoplay policies.
   * ================================================================== */
  let audioCtx = null;
  function playCzarSound() {
    try {
      if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      const now = audioCtx.currentTime;

      // First tone: 880 Hz (A5) for 150 ms
      const osc1 = audioCtx.createOscillator();
      const gain1 = audioCtx.createGain();
      osc1.type = 'sine';
      osc1.frequency.value = 880;
      gain1.gain.setValueAtTime(0.3, now);
      gain1.gain.exponentialRampToValueAtTime(0.01, now + 0.15);
      osc1.connect(gain1).connect(audioCtx.destination);
      osc1.start(now);
      osc1.stop(now + 0.15);

      // Second tone: 1320 Hz (E6) for 200 ms, starts after the first
      const osc2 = audioCtx.createOscillator();
      const gain2 = audioCtx.createGain();
      osc2.type = 'sine';
      osc2.frequency.value = 1320;
      gain2.gain.setValueAtTime(0.3, now + 0.15);
      gain2.gain.exponentialRampToValueAtTime(0.01, now + 0.35);
      osc2.connect(gain2).connect(audioCtx.destination);
      osc2.start(now + 0.15);
      osc2.stop(now + 0.35);
    } catch (e) {
      warn('Could not play czar notification sound:', e);
    }
  }

  /**
   * The unique game code extracted from the URL path.
   * E.g. for `/game/A3F8KQ` this will be `"A3F8KQ"`.
   */
  const gameCode = window.location.pathname.split('/').pop();

  /* ==================================================================
   * Client-side game state
   * ================================================================== */

  /** @type {number|null} This player's server-assigned ID */
  let myPlayerId = null;

  /** @type {string} This player's display name */
  let myName = '';

  /** @type {boolean} Whether this player is the Card Czar for the current round */
  let isCzar = false;

  /** @type {Object|null} The current round's black card data object */
  let currentBlackCard = null;

  /** @type {Array<Object>} White cards the player has selected from their hand this round */
  let selectedCards = [];

  /** @type {number} Number of white cards required by the current black card (usually 1) */
  let pickCount = 1;

  /** @type {number|null} Interval ID for the round countdown timer */
  let timerInterval = null;

  /** @type {Array<Object>} Accumulated round history entries for the history panel */
  let roundHistory = [];

  /* ==================================================================
   * DOM element references -- Lobby view
   * ================================================================== */

  /** @type {HTMLDivElement} The lobby view container (visible before game starts) */
  const lobbyView = document.getElementById('lobby-view');

  /** @type {HTMLDivElement} The active game view container */
  const gameView = document.getElementById('game-view');

  /** @type {HTMLDivElement} The game-over view container */
  const gameoverView = document.getElementById('gameover-view');

  /** @type {HTMLSpanElement} Displays the game code in the lobby header */
  const lobbyGameCode = document.getElementById('lobby-game-code');

  /** @type {HTMLButtonElement} Copies the game code to the clipboard */
  const copyCodeBtn = document.getElementById('copy-code-btn');

  /** @type {HTMLUListElement} List of players currently in the lobby */
  const lobbyPlayers = document.getElementById('lobby-players');

  /** @type {HTMLParagraphElement} Shows the connected player count */
  const lobbyPlayerCount = document.getElementById('lobby-player-count');

  /** @type {HTMLDivElement} Host-only settings panel (hidden for non-hosts) */
  const hostSettings = document.getElementById('host-settings');

  /** @type {HTMLDivElement} Deck toggle list within the lobby settings */
  const lobbyDecks = document.getElementById('lobby-decks');

  /** @type {HTMLDivElement} Button group for selecting the maximum points to win */
  const maxPointsGroup = document.getElementById('max-points-group');

  /** @type {HTMLButtonElement} Host-only button to start the game */
  const startGameBtn = document.getElementById('start-game-btn');

  /* ==================================================================
   * DOM element references -- Game view
   * ================================================================== */

  /** @type {HTMLSpanElement} Displays the current round number */
  const roundNumberEl = document.getElementById('round-number');

  /** @type {HTMLSpanElement} Small game code display in the top bar */
  const gameCodeSmall = document.getElementById('game-code-small');

  /** @type {HTMLDivElement} The animated timer bar fill element */
  const timerFill = document.getElementById('timer-fill');

  /** @type {HTMLUListElement} In-game scoreboard player list */
  const scoreboard = document.getElementById('game-players');

  /** @type {HTMLDivElement} The black card display area */
  const blackCardEl = document.getElementById('black-card');

  /** @type {HTMLDivElement} Label indicating who is the Card Czar */
  const czarLabel = document.getElementById('czar-label');

  /** @type {HTMLDivElement} Status message shown during gameplay (e.g. "Select 1 card") */
  const gameStatus = document.getElementById('game-status');

  /** @type {HTMLDivElement} Container for the submission groups during the reveal phase */
  const submissionsArea = document.getElementById('submissions-area');

  /** @type {HTMLDivElement} Inner list of submission group elements */
  const submissionsList = document.getElementById('submissions-list');

  /** @type {HTMLDivElement} Displays the round result (winner and winning cards) */
  const roundResult = document.getElementById('round-result');

  /** @type {HTMLDivElement} Horizontal scrollable area containing the player's hand of white cards */
  const playerHand = document.getElementById('player-hand');

  /** @type {HTMLDivElement} Label above the player's hand (changes when Card Czar) */
  const handLabel = document.getElementById('hand-label');

  /** @type {HTMLButtonElement} Button to submit the selected white cards */
  const submitCardsBtn = document.getElementById('submit-cards-btn');

  /* ==================================================================
   * DOM element references -- Game-over view
   * ================================================================== */

  /** @type {HTMLDivElement} Final scoreboard container */
  const finalScoreboard = document.getElementById('final-scoreboard');

  /** @type {HTMLButtonElement} Sends a "play again" request to the server */
  const playAgainBtn = document.getElementById('play-again-btn');

  /* ==================================================================
   * DOM element references -- Round history sidebar
   * ================================================================== */

  /** @type {HTMLDivElement} Phase indicator container in the top bar */
  const phaseIndicator = document.getElementById('phase-indicator');

  /** @type {HTMLSpanElement} Text label inside the phase indicator */
  const phaseText = document.getElementById('phase-text');

  /** @type {HTMLDivElement} Hamburger-style toggle button for the history panel */
  const historyToggle = document.getElementById('history-toggle');

  /** @type {HTMLDivElement} The slide-in panel showing round history */
  const historyPanel = document.getElementById('history-panel');

  /** @type {HTMLDivElement} Inner container for history item entries */
  const historyList = document.getElementById('history-list');

  /* ==================================================================
   * Initialisation
   * ================================================================== */

  // Display the game code in both the lobby header and the in-game top bar
  lobbyGameCode.textContent = gameCode;
  gameCodeSmall.textContent = gameCode;

  // Retrieve the player name from sessionStorage (set on the landing page)
  myName = sessionStorage.getItem('playerName') || '';
  if (!myName) {
    // Fallback: prompt the player for their name if sessionStorage is empty
    myName = prompt('Enter your name:');
    if (!myName || !myName.trim()) {
      // Redirect back to the home page if no name is provided
      window.location.href = '/';
      return;
    }
    myName = myName.trim();
  }

  // Emit the join event on every (re)connection.
  // Socket.IO silently reconnects with a new socket.id when the transport drops;
  // without this handler the server would not recognise the socket and all
  // 'play_cards' / 'czar_pick_winner' events would be silently dropped.
  socket.on('connect', () => {
    log('connected — socket.id:', socket.id);
    socket.emit('join_game', { gameCode, playerName: myName });
  });

  // Log transport-level disconnects so they are visible in the browser console
  socket.on('disconnect', (reason) => {
    warn('disconnected — reason:', reason);
    showToast('Connection lost — reconnecting...', 'warning');
  });

  // Log connection errors (e.g. server down, network unreachable)
  socket.io.on('error', (err) => {
    error('transport error:', err);
  });

  // Log each reconnect attempt so long pauses are visible
  socket.io.on('reconnect_attempt', (attempt) => {
    log('reconnect attempt', attempt);
  });

  socket.io.on('reconnect', (attempt) => {
    log('reconnected after', attempt, 'attempt(s)');
    showToast('Reconnected!', 'success');
  });

  socket.io.on('reconnect_failed', () => {
    error('reconnect failed — giving up');
    showToast('Unable to reconnect to server. Please refresh the page.', 'warning');
  });

  /* ==================================================================
   * Phase indicator helper
   * ================================================================== */

  /**
   * Update the phase indicator pill in the top bar.
   * @param {'waiting'|'playing'|'judging'|'results'} phase
   * @param {string} [label] - Optional custom label; defaults to the phase name.
   */
  function setPhase(phase, label) {
    phaseIndicator.dataset.phase = phase;
    phaseText.textContent = label || phase.charAt(0).toUpperCase() + phase.slice(1);
  }

  /* ==================================================================
   * Socket event handlers -- Lobby
   * ================================================================== */

  /**
   * Received after successfully joining. Stores the server-assigned player ID.
   */
  socket.on('joined', (data) => {
    myPlayerId = data.playerId;
    log('joined — playerId:', data.playerId, 'game:', data.gameCode);
  });

  /**
   * Received whenever the lobby state changes (player joins/leaves, settings update).
   * Re-renders the player list, deck toggles, and highlights the active points-to-win button.
   */
  socket.on('lobby_update', (data) => {
    renderLobbyPlayers(data.players);
    renderLobbyDecks(data.decks);

    // Only the host can see and interact with the settings panel
    const isHost = data.players.find(p => p.id === myPlayerId)?.isHost;
    hostSettings.style.display = isHost ? 'block' : 'none';

    // Highlight the currently selected max-points button
    maxPointsGroup.querySelectorAll('.btn').forEach(btn => {
      btn.classList.toggle('active', parseInt(btn.dataset.points) === data.settings.maxPoints);
    });
  });

  /**
   * A new player has joined the game -- show a toast notification.
   */
  socket.on('player_joined', (data) => {
    showToast(`${data.player.name} joined the game`);
  });

  /**
   * A player has disconnected -- show a warning toast.
   */
  socket.on('player_disconnected', (data) => {
    showToast(`${data.playerName} disconnected`, 'warning');
  });

  /**
   * A previously disconnected player has reconnected.
   */
  socket.on('player_reconnected', (data) => {
    showToast(`${data.playerName} reconnected`, 'success');
  });

  /**
   * A server-side error occurred -- display it as a warning toast.
   */
  socket.on('error', (data) => {
    warn('server error:', data.message);
    showToast(data.message, 'warning');
  });

  /* ==================================================================
   * Lobby UI interactions
   * ================================================================== */

  // Copy the game code to the clipboard so the host can share it with friends.
  // Uses the Clipboard API where available (secure contexts), with a fallback
  // to execCommand('copy') for non-HTTPS environments (e.g. local network).
  copyCodeBtn.addEventListener('click', () => {
    function onCopySuccess() {
      copyCodeBtn.textContent = 'Copied!';
      setTimeout(() => copyCodeBtn.textContent = 'Copy', 1500);
    }

    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(gameCode).then(onCopySuccess).catch(() => {
        fallbackCopy(gameCode) && onCopySuccess();
      });
    } else {
      fallbackCopy(gameCode) && onCopySuccess();
    }
  });

  /**
   * Fallback clipboard copy using a temporary textarea and execCommand.
   * Needed when the Clipboard API is unavailable (non-HTTPS contexts).
   * @param {string} text - The text to copy.
   * @returns {boolean} Whether the copy succeeded.
   */
  function fallbackCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (_) { /* ignore */ }
    ta.remove();
    return ok;
  }

  // Delegate click on the max-points button group to update the game setting
  maxPointsGroup.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-points]');
    if (!btn) return;
    socket.emit('update_settings', { gameCode, maxPoints: parseInt(btn.dataset.points) });
  });

  // The host clicks this to begin the game
  startGameBtn.addEventListener('click', () => {
    socket.emit('start_game', { gameCode });
  });

  /* ==================================================================
   * Socket event handlers -- Game flow
   * ================================================================== */

  /**
   * The game has started. Transition from the lobby view to the game view
   * and reset the round history.
   */
  socket.on('game_started', () => {
    log('game_started');
    showView('game');
    roundHistory = [];
    renderHistory();
  });

  /**
   * A new round has begun. Receives the black card, the Card Czar identity,
   * the player's hand, and the round number.
   *
   * Resets local selection state, renders the black card and the player's
   * hand, updates the Card Czar label, and starts the countdown timer.
   */
  socket.on('new_round', (data) => {
    log(`new_round #${data.roundNumber} — czar: ${data.czarPlayerName} (id=${data.czarPlayerId}), hand: ${data.yourHand.length} cards, black: pick ${data.blackCard?.pick || 1}`);
    showView('game');
    // Reset card selection state for the new round
    selectedCards = [];
    // Determine whether this client is the Card Czar
    isCzar = data.czarPlayerId === myPlayerId;
    if (isCzar) playCzarSound();
    currentBlackCard = data.blackCard;
    // How many white cards must be played this round
    pickCount = data.blackCard.pick || 1;

    // Display the current round number in the top bar
    roundNumberEl.textContent = data.roundNumber;

    // Render the black card prompt
    blackCardEl.innerHTML = '';
    blackCardEl.appendChild(Cards.createBlackCard(data.blackCard).querySelector('.card-text'));
    // Append a "PICK N" indicator for multi-pick black cards
    if (data.blackCard.pick > 1) {
      const pickInfo = document.createElement('div');
      pickInfo.className = 'pick-indicator';
      pickInfo.textContent = `PICK ${data.blackCard.pick}`;
      blackCardEl.appendChild(pickInfo);
    }

    // Update the Card Czar label -- highlighted in yellow if this player is the Czar
    czarLabel.textContent = isCzar ? "\u{1F451} You are the Card Czar!" : `Card Czar: ${data.czarPlayerName}`;
    czarLabel.classList.toggle('is-self', isCzar);

    // Hide previous round's submissions and results
    submissionsArea.classList.add('hidden');
    roundResult.classList.add('hidden');

    // Set the status message based on the player's role
    if (isCzar) {
      gameStatus.textContent = 'You are the Card Czar. Wait for others to play...';
      handLabel.textContent = 'Your Hand (Czar - not playing this round)';
    } else {
      gameStatus.textContent = `Select ${pickCount} card${pickCount > 1 ? 's' : ''} to play`;
      handLabel.textContent = 'Your Hand';
    }

    // Render the player's hand of white cards
    renderHand(data.yourHand);

    // Hide and re-enable the submit button for the new round
    submitCardsBtn.classList.add('hidden');
    submitCardsBtn.disabled = false;

    // Update phase indicator
    setPhase('playing');

    // Start the 90-second countdown timer for this round
    startTimer(90);

    // Important for Testing - attributes to test to verify round sync across clients
    roundNumberEl.dataset.round = data.roundNumber;
    czarLabel.dataset.round = data.roundNumber;
    gameStatus.dataset.round = data.roundNumber;
  });

  /**
   * A player has submitted their white cards. Updates the Card Czar's
   * status message with the number of players still pending.
   */
  socket.on('player_played', (data) => {
    if (data.playersRemaining > 0) {
      if (isCzar) {
        gameStatus.textContent = `Waiting for ${data.playersRemaining} player${data.playersRemaining > 1 ? 's' : ''} to play...`;
      }
    }
  });

  /**
   * All players have submitted their white cards. Stops the timer
   * and reveals the anonymous submissions.
   *
   * The Card Czar sees selectable submission groups; other players
   * see a read-only view while waiting for the Czar's decision.
   */
  socket.on('all_played', (data) => {
    log(`all_played — ${data.submissions.length} submissions, isCzar: ${isCzar}`);
    stopTimer();
    gameStatus.textContent = '';
    setPhase('judging');

    if (isCzar) {
      // Card Czar can click on submission groups to pick the winner
      renderSubmissionsForCzar(data.submissions);
      submissionsArea.classList.remove('hidden');
    } else {
      // Non-Czar players see submissions in read-only mode
      renderSubmissionsReadOnly(data.submissions);
      submissionsArea.classList.remove('hidden');
      document.querySelector('#submissions-area h3').textContent = 'The Card Czar is choosing...';
    }
  });

  /**
   * The Card Czar has picked a winner for this round.
   *
   * Hides submissions, displays the round result (winner name and winning cards),
   * updates the scoreboard, and appends the round to the history panel.
   */
  socket.on('round_winner', (data) => {
    log(`round_winner — ${data.winnerName} (id=${data.winnerPlayerId}), scores:`, data.scoreboard.map(p => `${p.name}=${p.score}`).join(', '));
    submissionsArea.classList.add('hidden');
    setPhase('results');
    showRoundResult(data);

    // Refresh the scoreboard with updated scores
    updateScoreboard(data.scoreboard);

    // Record this round in the local history for the sidebar panel
    roundHistory.push({
      round: parseInt(roundNumberEl.textContent),
      blackCard: currentBlackCard,
      winnerName: data.winnerName,
      winningCards: data.winningCards
    });
    renderHistory();
  });

  /**
   * A player has reached the target score and the game is over.
   *
   * After a short delay (to let players see the final round result),
   * transitions to the game-over view with the final scoreboard.
   */
  socket.on('game_over', (data) => {
    log('game_over — final scores:', data.scoreboard.map(p => `${p.name}=${p.score}`).join(', '));
    setTimeout(() => {
      showView('gameover');
      renderFinalScoreboard(data.scoreboard);
    }, 3000);
  });

  /**
   * Handles reconnection state restoration.
   *
   * When a player reconnects after a disconnect, the server sends the
   * full current game state so the client can rebuild its UI. This handler
   * covers all possible phases: lobby, playing (submission phase),
   * playing (reveal phase), and finished.
   */
  socket.on('reconnect_state', (data) => {
    log(`reconnect_state — phase: ${data.gamePhase}, round: ${data.roundNumber}, isCzar: ${data.isCzar}, hasPlayed: ${data.hasPlayed}, hand: ${data.hand?.length} cards`);
    // Restore essential client state from the server snapshot
    myPlayerId = data.playerId;
    isCzar = data.isCzar;
    if (isCzar) playCzarSound();
    currentBlackCard = data.blackCard;
    pickCount = data.blackCard ? (data.blackCard.pick || 1) : 1;
    selectedCards = [];

    // Rebuild the scoreboard
    updateScoreboard(data.players);

    // If the game has already finished, go straight to the game-over view
    if (data.gamePhase === 'finished') {
      showView('gameover');
      renderFinalScoreboard(data.players);
      return;
    }

    if (data.gamePhase.startsWith('playing')) {
      showView('game');
      roundNumberEl.textContent = data.roundNumber;

      // Re-render the black card if one is active
      if (data.blackCard) {
        blackCardEl.innerHTML = '';
        blackCardEl.appendChild(Cards.createBlackCard(data.blackCard).querySelector('.card-text'));
        if (data.blackCard.pick > 1) {
          const pickInfo = document.createElement('div');
          pickInfo.style.cssText = 'margin-top:12px;font-size:0.75rem;opacity:0.7;';
          pickInfo.textContent = `PICK ${data.blackCard.pick}`;
          blackCardEl.appendChild(pickInfo);
        }
      }

      // Restore the Card Czar label
      czarLabel.textContent = isCzar ? "You are the Card Czar!" : `Card Czar: ${data.czarPlayerName}`;
      czarLabel.style.color = isCzar ? '#f1c40f' : '';

      // Rebuild the player's hand
      renderHand(data.hand);

      // Default: hide submission and result areas
      submissionsArea.classList.add('hidden');
      roundResult.classList.add('hidden');
      submitCardsBtn.classList.add('hidden');

      if (data.gamePhase === 'playing:reveal_phase') {
        // Reconnected during the reveal phase -- the Card Czar is choosing a winner
        stopTimer();
        setPhase('judging');
        if (isCzar && data.submissions) {
          renderSubmissionsForCzar(data.submissions);
          submissionsArea.classList.remove('hidden');
          gameStatus.textContent = 'Pick a winner!';
        } else {
          gameStatus.textContent = 'The Card Czar is choosing...';
          if (data.submissions) {
            renderSubmissionsReadOnly(data.submissions);
            submissionsArea.classList.remove('hidden');
          }
        }
      } else {
        // Reconnected during the submission phase
        setPhase('playing');
        if (isCzar) {
          gameStatus.textContent = 'You are the Card Czar. Wait for others to play...';
          handLabel.textContent = 'Your Hand (Czar - not playing this round)';
        } else if (data.hasPlayed) {
          // This player already submitted before disconnecting
          gameStatus.textContent = 'Cards submitted! Waiting for others...';
          // Grey out the hand to indicate cards have already been played
          playerHand.querySelectorAll('.white-card').forEach(el => {
            el.style.pointerEvents = 'none';
            el.style.opacity = '0.5';
          });
        } else {
          // This player still needs to submit cards
          gameStatus.textContent = `Select ${pickCount} card${pickCount > 1 ? 's' : ''} to play`;
          handLabel.textContent = 'Your Hand';
          startTimer(90);
        }
      }
    }
  });

  /**
   * The host has requested to return to the lobby (e.g. after "Play Again").
   */
  socket.on('return_to_lobby', () => {
    showView('lobby');
  });

  /* ==================================================================
   * Card submission
   * ================================================================== */

  /**
   * Click handler for the "Play Card(s)" submit button.
   *
   * Sends the selected white card IDs to the server and disables
   * further interaction with the hand until the next round.
   */
  submitCardsBtn.addEventListener('click', () => {
    // Guard: only submit when the correct number of cards are selected
    if (selectedCards.length !== pickCount) return;

    // Emit the played cards to the server
    const cardIds = selectedCards.map(c => c.id);
    log('play_cards —', cardIds);
    socket.emit('play_cards', { gameCode, cardIds });
    submitCardsBtn.disabled = true;
    submitCardsBtn.textContent = 'Submitted!';
    gameStatus.textContent = 'Cards submitted! Waiting for others...';
    setPhase('waiting', 'Submitted');

    // Grey out the entire hand to prevent further interaction
    playerHand.querySelectorAll('.white-card').forEach(el => {
      el.style.pointerEvents = 'none';
      el.style.opacity = '0.5';
    });
    // Keep the selected cards visually highlighted at full opacity
    playerHand.querySelectorAll('.white-card.selected').forEach(el => {
      el.style.opacity = '1';
    });
  });

  /* ==================================================================
   * Play Again / History toggle
   * ================================================================== */

  // Request a new game with the same players and settings
  playAgainBtn.addEventListener('click', () => {
    socket.emit('play_again', { gameCode });
  });

  // Toggle the round history sidebar visibility
  historyToggle.addEventListener('click', () => {
    historyPanel.classList.toggle('visible');
    historyPanel.classList.toggle('hidden');
  });

  /* ==================================================================
   * Render functions -- Lobby
   * ================================================================== */

  /**
   * Render the player list in the lobby.
   *
   * Each player is shown as a list item with their name. Disconnected
   * players are dimmed, and the host receives a "HOST" badge.
   *
   * @param {Array<Object>} players - Array of player objects from the server.
   */
  function renderLobbyPlayers(players) {
    lobbyPlayers.innerHTML = '';
    for (const p of players) {
      const li = document.createElement('li');
      // Dim disconnected players with a CSS class
      if (!p.isConnected) li.classList.add('disconnected');

      const name = document.createElement('span');
      name.className = 'player-name';
      name.textContent = p.name;
      li.appendChild(name);

      // Display a badge for the game host
      if (p.isHost) {
        const badge = document.createElement('span');
        badge.className = 'host-badge';
        badge.textContent = 'HOST';
        li.appendChild(badge);
      }

      lobbyPlayers.appendChild(li);
    }
    // Show the number of currently connected players
    lobbyPlayerCount.textContent = `${players.filter(p => p.isConnected).length} player(s) connected`;
  }

  /**
   * Render the deck toggle list in the lobby settings.
   *
   * Fetches all available decks from the API and renders each with a
   * checkbox indicating whether it is included in the current game.
   * Default decks cannot be deselected. Toggling a checkbox emits
   * a `toggle_deck` event to the server.
   *
   * @param {Array<Object>} gameDecks - Decks currently selected for this game.
   */
  function renderLobbyDecks(gameDecks) {
    lobbyDecks.innerHTML = '';
    // Build a Set of currently active deck IDs for quick lookup
    const gameDeckIds = new Set(gameDecks.map(d => d.id));

    // Fetch the full list of decks to show all available options with toggle states
    fetch('/api/decks').then(r => r.json()).then(allDecks => {
      for (const deck of allDecks) {
        const item = document.createElement('div');
        item.className = 'deck-item';

        // Checkbox reflecting whether this deck is currently active in the game
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = gameDeckIds.has(deck.id);
        cb.disabled = !!deck.is_default; // Default decks are always included
        cb.addEventListener('change', () => {
          // Notify the server when the host toggles a deck on or off
          socket.emit('toggle_deck', { gameCode, deckId: deck.id, enabled: cb.checked });
        });

        const nameSpan = document.createElement('span');
        nameSpan.className = 'deck-name';
        nameSpan.textContent = deck.name;

        // Card count label: black cards (B) and white cards (W)
        const countSpan = document.createElement('span');
        countSpan.className = 'deck-count';
        countSpan.textContent = `${deck.black_count}B / ${deck.white_count}W`;

        item.appendChild(cb);
        item.appendChild(nameSpan);
        item.appendChild(countSpan);

        // Show the number of times this deck has been used in past games
        if (deck.times_played > 0) {
          const playedSpan = document.createElement('span');
          playedSpan.className = 'deck-played';
          playedSpan.textContent = `(played ${deck.times_played} time${deck.times_played !== 1 ? 's' : ''})`;
          item.appendChild(playedSpan);
        }

        lobbyDecks.appendChild(item);
      }
    });
  }

  /* ==================================================================
   * Render functions -- Player hand and card selection
   * ================================================================== */

  /**
   * Render the player's hand of white cards.
   *
   * Clears any previous hand content and selection state, then creates
   * a white card element for each card. Cards are only selectable when
   * the player is not the Card Czar.
   *
   * @param {Array<Object>} hand - Array of white card objects.
   */
  function renderHand(hand) {
    playerHand.innerHTML = '';
    selectedCards = [];

    for (const card of hand) {
      const cardEl = Cards.createWhiteCard(card, {
        selectable: !isCzar, // The Card Czar does not play white cards
        onSelect: (c, el) => handleCardSelect(c, el)
      });
      playerHand.appendChild(cardEl);
    }
  }

  /**
   * Handle toggling a white card's selection state in the player's hand.
   *
   * If the card is already selected, it is deselected. If the maximum
   * number of picks has been reached, the oldest selected card is
   * deselected first (FIFO behaviour). Pick-order badges are updated
   * for multi-pick rounds.
   *
   * @param {Object} card - The white card data object.
   * @param {HTMLDivElement} el - The card's DOM element.
   */
  function handleCardSelect(card, el) {
    const idx = selectedCards.findIndex(c => c.id === card.id);
    if (idx >= 0) {
      // Deselect this card
      selectedCards.splice(idx, 1);
      el.classList.remove('selected');
      // Remove any pick-order badge from the deselected card
      const badge = el.querySelector('.pick-badge');
      if (badge) badge.remove();
    } else {
      // If the player has already selected the maximum number of cards,
      // automatically deselect the first (oldest) selection
      if (selectedCards.length >= pickCount) {
        const firstCard = selectedCards.shift();
        const firstEl = playerHand.querySelector(`[data-card-id="${firstCard.id}"]`);
        if (firstEl) {
          firstEl.classList.remove('selected');
          const badge = firstEl.querySelector('.pick-badge');
          if (badge) badge.remove();
        }
      }
      // Select the new card
      selectedCards.push(card);
      el.classList.add('selected');

      // Add a pick-order badge for multi-pick rounds (e.g. PICK 2 or PICK 3)
      if (pickCount > 1) {
        const badge = document.createElement('div');
        badge.className = 'pick-badge';
        badge.textContent = selectedCards.length;
        el.appendChild(badge);
      }
    }

    // Re-number all pick badges to reflect the current ordering
    if (pickCount > 1) {
      selectedCards.forEach((c, i) => {
        const cardEl = playerHand.querySelector(`[data-card-id="${c.id}"]`);
        if (cardEl) {
          let badge = cardEl.querySelector('.pick-badge');
          if (!badge) {
            badge = document.createElement('div');
            badge.className = 'pick-badge';
            cardEl.appendChild(badge);
          }
          // Badge text is the 1-based position in the selection order
          badge.textContent = i + 1;
        }
      });
    }

    // Show the submit button only when the correct number of cards is selected
    if (selectedCards.length === pickCount) {
      submitCardsBtn.classList.remove('hidden');
      submitCardsBtn.textContent = `Play Card${pickCount > 1 ? 's' : ''}`;
    } else {
      submitCardsBtn.classList.add('hidden');
    }
  }

  /* ==================================================================
   * Render functions -- Submissions (reveal phase)
   * ================================================================== */

  /**
   * Render submission groups for the Card Czar to choose from.
   *
   * Each group is clickable. When the Czar selects a group, a "Pick Winner"
   * confirmation button appears. Clicking the confirm button emits the
   * `czar_pick_winner` event to the server.
   *
   * @param {Array<Object>} submissions - Array of anonymous submission objects,
   *   each containing a `playerId` and an array of `cards`.
   */
  function renderSubmissionsForCzar(submissions) {
    submissionsList.innerHTML = '';
    // BUG - Button already exists so we need to remove it
    const oldBtn = document.getElementById('czar-confirm-btn');
    if (oldBtn) oldBtn.remove();

    document.querySelector('#submissions-area h3').textContent = 'Pick a winner!';

    /** @type {HTMLDivElement|null} The currently highlighted submission group */
    let selectedGroup = null;

    for (const sub of submissions) {
      const group = Cards.createSubmissionGroup(sub, {
        selectable: true,
        onSelect: (submission, el) => {
          // Deselect the previously highlighted group, if any
          if (selectedGroup) selectedGroup.classList.remove('selected');
          el.classList.add('selected');
          selectedGroup = el;

          // Create or update the "Pick Winner" confirmation button
          let confirmBtn = document.getElementById('czar-confirm-btn');
          if (!confirmBtn) {
            confirmBtn = document.createElement('button');
            confirmBtn.id = 'czar-confirm-btn';
            confirmBtn.className = 'btn btn-primary btn-large';
            confirmBtn.style.marginTop = '16px';
            submissionsArea.appendChild(confirmBtn);
          }
          // Enable Button and set text
          confirmBtn.disabled = false;
          confirmBtn.textContent = 'Pick Winner';

          // Bind the confirm action to the currently selected submission
          confirmBtn.onclick = () => {
            log('czar_pick_winner — playerId:', submission.playerId);
            socket.emit('czar_pick_winner', { gameCode, playerId: submission.playerId });
            confirmBtn.disabled = true;
            confirmBtn.textContent = 'Chosen!';
          };
        }
      });
      submissionsList.appendChild(group);
    }
  }

  /**
   * Render submission groups in read-only mode for non-Czar players.
   *
   * Submissions are displayed but cannot be interacted with. Players
   * see this view while the Card Czar is making their decision.
   *
   * @param {Array<Object>} submissions - Array of anonymous submission objects.
   */
  function renderSubmissionsReadOnly(submissions) {
    submissionsList.innerHTML = '';
    for (const sub of submissions) {
      const group = Cards.createSubmissionGroup(sub, { selectable: false });
      submissionsList.appendChild(group);
    }
  }

  /* ==================================================================
   * Render functions -- Round result
   * ================================================================== */

  /**
   * Display the round result showing the winner and all submissions.
   *
   * Renders a congratulatory heading with the winner's name, the winning
   * white card(s), and a summary of all player submissions with attribution.
   *
   * @param {Object} data - Round result data from the server.
   * @param {string} data.winnerName - Display name of the round winner.
   * @param {number} data.winnerPlayerId - Player ID of the winner.
   * @param {Array<Object>} data.winningCards - The winning white card objects.
   * @param {Array<Object>} data.allSubmissions - All submissions with player names revealed.
   */
  function showRoundResult(data) {
    roundResult.classList.remove('hidden');
    roundResult.innerHTML = '';

    // Winner announcement heading with a trophy emoji
    const h3 = document.createElement('h3');
    h3.innerHTML = `&#127942; ${data.winnerName} wins this round!`;
    roundResult.appendChild(h3);

    // Render the winning white card(s) prominently
    const cardsDiv = document.createElement('div');
    cardsDiv.className = 'winning-cards';
    for (const card of data.winningCards) {
      cardsDiv.appendChild(Cards.createWhiteCard(card));
    }
    roundResult.appendChild(cardsDiv);

    // Show all submissions with player names now revealed (no longer anonymous)
    const allDiv = document.createElement('div');
    allDiv.className = 'all-submissions-reveal';
    for (const sub of data.allSubmissions) {
      const row = document.createElement('div');
      row.className = 'submission-reveal';
      const isWinner = sub.playerId === data.winnerPlayerId;
      // Concatenate multiple card texts with " + " for multi-pick rounds
      const cardTexts = sub.cards.map(c => c.text).join(' + ');
      row.innerHTML = `<span class="${isWinner ? 'winner-name' : ''}">${sub.playerName}</span>: ${cardTexts}`;
      allDiv.appendChild(row);
    }
    roundResult.appendChild(allDiv);
  }

  /* ==================================================================
   * Render functions -- Scoreboard
   * ================================================================== */

  /**
   * Update the in-game scoreboard sidebar.
   *
   * Players are sorted by score in descending order. Disconnected
   * players are dimmed with reduced opacity.
   *
   * @param {Array<Object>} players - Array of player objects with `name`,
   *   `score`, and `isConnected` properties.
   */
  function updateScoreboard(players) {
    scoreboard.innerHTML = '';
    // Sort players by score (highest first) for leaderboard ordering
    const sorted = [...players].sort((a, b) => b.score - a.score);
    for (const p of sorted) {
      const li = document.createElement('li');
      if (!p.isConnected) li.classList.add('disconnected');
      if (p.isCzar) li.classList.add('is-czar');

      const name = document.createElement('span');
      name.className = 'player-name';
      name.textContent = p.name;
      li.appendChild(name);

      // Show Czar badge if this player is the current Card Czar
      if (p.isCzar) {
        const badge = document.createElement('span');
        badge.className = 'czar-badge';
        badge.textContent = 'CZAR';
        li.appendChild(badge);
      }

      const score = document.createElement('span');
      score.className = 'player-score';
      score.textContent = p.score;
      li.appendChild(score);

      scoreboard.appendChild(li);
    }
  }

  /**
   * Render the final scoreboard on the game-over screen.
   *
   * Players are ranked by score. The first-place row receives special
   * styling via CSS (`:first-child` selector with accent background).
   *
   * @param {Array<Object>} players - Array of player objects with `name` and `score`.
   */
  function renderFinalScoreboard(players) {
    finalScoreboard.innerHTML = '';
    const sorted = [...players].sort((a, b) => b.score - a.score);
    sorted.forEach((p, i) => {
      const row = document.createElement('div');
      row.className = 'score-row';

      // Numerical rank (1-indexed)
      const rank = document.createElement('span');
      rank.className = 'rank';
      rank.textContent = `#${i + 1}`;

      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = p.name;

      const score = document.createElement('span');
      score.className = 'score';
      score.textContent = `${p.score} pts`;

      row.appendChild(rank);
      row.appendChild(name);
      row.appendChild(score);
      finalScoreboard.appendChild(row);
    });
  }

  /* ==================================================================
   * Render functions -- Round history sidebar
   * ================================================================== */

  /**
   * Render the round history list in the sidebar panel.
   *
   * Entries are displayed in reverse chronological order (most recent
   * round first). Each entry shows the round number, the black card
   * prompt text, and the winning player's name with their white card(s).
   */
  function renderHistory() {
    historyList.innerHTML = '';
    // Iterate in reverse so the most recent round appears at the top
    for (let i = roundHistory.length - 1; i >= 0; i--) {
      const entry = roundHistory[i];
      const item = document.createElement('div');
      item.className = 'history-item';

      // Round number label
      const roundLabel = document.createElement('div');
      roundLabel.className = 'history-round';
      roundLabel.textContent = `Round ${entry.round}`;

      // The black card prompt text for this round
      const black = document.createElement('div');
      black.className = 'history-black';
      black.textContent = entry.blackCard.text;

      // The winner and their white card(s) concatenated
      const winner = document.createElement('div');
      winner.className = 'history-winner';
      winner.textContent = `${entry.winnerName}: ${entry.winningCards.map(c => c.text).join(' + ')}`;

      item.appendChild(roundLabel);
      item.appendChild(black);
      item.appendChild(winner);
      historyList.appendChild(item);
    }
  }

  /* ==================================================================
   * Timer -- Round countdown
   * ================================================================== */

  /**
   * Start the round countdown timer.
   *
   * Animates the timer bar from 100% to 0% over the given duration.
   * The bar colour changes from the default accent to yellow (warning)
   * below 40% and to red (danger) below 20%.
   *
   * @param {number} seconds - Total countdown duration in seconds.
   */
  function startTimer(seconds) {
    // Clear any existing timer before starting a new one
    stopTimer();
    let remaining = seconds;
    timerFill.style.width = '100%';
    timerFill.className = 'timer-fill';

    timerInterval = setInterval(() => {
      remaining--;
      const pct = (remaining / seconds) * 100;
      // The CSS transition on `width` creates a smooth animation each tick
      timerFill.style.width = pct + '%';

      // Change the bar colour as time runs out
      if (pct < 20) timerFill.className = 'timer-fill danger';
      else if (pct < 40) timerFill.className = 'timer-fill warning';

      // Stop the timer when time expires
      if (remaining <= 0) stopTimer();
    }, 1000);
  }

  /**
   * Stop the round countdown timer and reset the bar to empty.
   */
  function stopTimer() {
    if (timerInterval) {
      clearInterval(timerInterval);
      timerInterval = null;
    }
    timerFill.style.width = '0%';
  }

  /* ==================================================================
   * View switching
   * ================================================================== */

  /**
   * Switch the active view between lobby, game, and game-over.
   *
   * Hides all three view containers and then reveals the requested one
   * by removing its `hidden` class.
   *
   * @param {'lobby'|'game'|'gameover'} view - The view to display.
   */
  function showView(view) {
    lobbyView.classList.add('hidden');
    gameView.classList.add('hidden');
    gameoverView.classList.add('hidden');

    if (view === 'lobby') lobbyView.classList.remove('hidden');
    else if (view === 'game') gameView.classList.remove('hidden');
    else if (view === 'gameover') gameoverView.classList.remove('hidden');
  }

  /* ==================================================================
   * Toast notifications
   * ================================================================== */

  /**
   * Display a temporary toast notification at the bottom-right of the screen.
   *
   * The toast slides in from the right, remains for 3 seconds, then fades
   * out and is removed from the DOM. The left border colour varies by type.
   *
   * @param {string} message - The notification text to display.
   * @param {string} [type=''] - Optional CSS modifier: 'success', 'warning', or 'error'.
   */
  function showToast(message, type = '') {
    const container = document.getElementById('toast-container');
    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.textContent = message;
    container.appendChild(toast);
    // Auto-remove after 3 seconds (CSS handles the fade-out animation at 2.7s)
    setTimeout(() => toast.remove(), 3000);
  }
})();
