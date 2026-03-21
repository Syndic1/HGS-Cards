/**
 * @file Gameplay Socket Handlers
 * @description Registers Socket.IO event handlers for active gameplay in Cards Against
 *   Humanity. Manages the full round lifecycle: starting the game, playing white cards,
 *   Card Czar winner selection, round timeouts with auto-play, submission reveal, and
 *   the "play again" flow that resets the game back to the lobby.
 *
 *   Key timing constants:
 *   - 90 seconds per round before auto-play kicks in for idle players.
 *   - 5-second pause between rounds so players can view the results.
 *
 *   Error handling: Every catch block logs with a `[handler_name]` prefix followed by
 *   the game code, socket ID, and any relevant IDs so that failures are diagnosable
 *   from server logs alone. Every failure also emits an `error` event to the affected
 *   client(s) so players see a toast rather than a silent freeze.
 *
 *   The `startNewRound` function is exported as a property on the handler function
 *   so that the disconnect handler in `sockets/index.js` can trigger a new round
 *   after auto-resolving a Card Czar timeout.
 * @requires ../services/gameService
 * @requires ../services/cardService
 * @requires ../db/connection
 */

const gameService = require('../services/gameService');
const cardService = require('../services/cardService');
const pool = require('../db/connection');

/**
 * Active round timers keyed by game code.
 *
 * Each entry holds a `setTimeout` handle for the 90-second round deadline.
 * The timer is cleared when all players submit or when the round otherwise ends.
 *
 * @type {Object.<string, NodeJS.Timeout>}
 */
const roundTimers = {};

/**
 * Produce a shuffled copy of an array using the Fisher-Yates algorithm.
 *
 * This is used to randomise the order of submissions shown to the Card Czar,
 * preventing them from identifying players by submission order.
 *
 * @param {Array} arr - The array to shuffle.
 * @returns {Array} A new array with the same elements in random order.
 */
function shuffleArray(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * Clear and remove the round timer for a given game, if one exists.
 *
 * Called when all players have submitted (no need to wait further) or when
 * the round is ending for any other reason.
 *
 * @param {string} gameCode - The 6-character game code.
 */
function clearRoundTimer(gameCode) {
  if (roundTimers[gameCode]) {
    clearTimeout(roundTimers[gameCode]);
    delete roundTimers[gameCode];
  }
}

/**
 * Register gameplay-phase Socket.IO event handlers on the given socket.
 *
 * @param {import('socket.io').Server} io - The Socket.IO server instance.
 * @param {import('socket.io').Socket} socket - The individual client socket.
 */
function registerGameHandlers(io, socket) {

  /**
   * Socket.IO 'start_game' event handler.
   *
   * Transitions the game from the lobby to active play. Only the host can trigger
   * this, and at least 3 connected players are required (the game needs a Card Czar
   * plus at least 2 players submitting white cards).
   *
   * @param {Object} data - Event payload.
   * @param {string} data.gameCode - The 6-character game code.
   */
  socket.on('start_game', async ({ gameCode }) => {
    try {
      // Only the host can start the game
      const player = await gameService.getPlayerBySocketId(socket.id);
      if (!player || !player.is_host) {
        return socket.emit('error', { message: 'Only the host can start the game' });
      }

      // Enforce the minimum player count of 3 (Card Czar + 2 submitters)
      const players = await gameService.getPlayers(gameCode);
      const connectedCount = players.filter(p => p.is_connected).length;
      if (connectedCount < 3) {
        return socket.emit('error', { message: 'Need at least 3 players to start' });
      }

      // Track deck usage statistics before the game begins
      await gameService.incrementDeckPlayCounts(gameCode);

      // Notify all clients that the game has started (triggers UI transition)
      io.to(gameCode).emit('game_started', {});

      // Begin the first round
      await startNewRound(io, gameCode);
    } catch (err) {
      console.error(`[start_game] game=${gameCode} socket=${socket.id}`, err);
      socket.emit('error', { message: 'Failed to start game' });
    }
  });

  /**
   * Socket.IO 'play_cards' event handler.
   *
   * Submits the player's chosen white card(s) for the current round. Performs
   * extensive validation:
   *   - Player must exist and the game must be in "playing" status.
   *   - The Card Czar is not allowed to play cards.
   *   - All submitted card IDs must be present in the player's hand.
   *   - The player must not have already submitted this round.
   *   - The number of cards must match the black card's pick count.
   *
   * After a successful submission, checks whether all non-czar players have now
   * submitted. If so, clears the round timer and reveals submissions to the Card Czar.
   *
   * @param {Object} data - Event payload.
   * @param {string} data.gameCode - The 6-character game code.
   * @param {Array<number>} data.cardIds - Ordered array of white card IDs to play.
   */
  socket.on('play_cards', async ({ gameCode, cardIds }) => {
    try {
      const player = await gameService.getPlayerBySocketId(socket.id);
      if (!player) return socket.emit('error', { message: 'Player not found' });

      const game = await gameService.getGame(gameCode);
      if (!game || game.status !== 'playing') return socket.emit('error', { message: 'Game is not in progress.' });

      // The Card Czar judges but does not play white cards
      if (player.id === game.card_czar_player_id) {
        return socket.emit('error', { message: 'The Card Czar cannot play cards' });
      }

      // Verify every submitted card is actually in the player's hand to prevent
      // tampering or stale-state submissions
      const hand = await cardService.getPlayerHand(player.id);
      const handIds = hand.map(c => c.id);
      for (const cardId of cardIds) {
        if (!handIds.includes(cardId)) {
          return socket.emit('error', { message: 'Card not in your hand' });
        }
      }

      // Prevent double-submission for the same round
      const [existing] = await pool.execute(
        'SELECT id FROM round_submissions WHERE game_id = ? AND round_number = ? AND player_id = ?',
        [gameCode, game.current_round, player.id]
      );
      if (existing.length > 0) {
        return socket.emit('error', { message: 'You already played this round' });
      }

      // Look up how many white cards the current black card requires
      const [blackCardRows] = await pool.execute('SELECT pick FROM cards WHERE id = ?', [game.current_black_card_id]);
      const pickCount = blackCardRows[0]?.pick || 1; // Default to 1 if lookup fails

      // Ensure the player has submitted the exact number of cards required
      if (cardIds.length !== pickCount) {
        return socket.emit('error', { message: `You must play exactly ${pickCount} card(s)` });
      }

      // Record the submission (moves cards from hand to discard within a transaction)
      await gameService.submitCards(gameCode, player.id, cardIds);

      // Determine how many non-czar players still need to submit
      const players = await gameService.getPlayers(gameCode);
      const nonCzarPlayers = players.filter(p => p.id !== game.card_czar_player_id && p.is_connected);

      const [submissions] = await pool.execute(
        'SELECT DISTINCT player_id FROM round_submissions WHERE game_id = ? AND round_number = ?',
        [gameCode, game.current_round]
      );
      const submittedPlayerIds = new Set(submissions.map(s => s.player_id));

      const remaining = nonCzarPlayers.filter(p => !submittedPlayerIds.has(p.id)).length;

      // Broadcast progress to all players (UI can show "X players remaining")
      io.to(gameCode).emit('player_played', { playersRemaining: remaining });

      // If everyone has submitted, proceed to the reveal phase immediately
      if (remaining === 0) {
        clearRoundTimer(gameCode);
        await revealSubmissions(io, gameCode, game.current_round);
      }
    } catch (err) {
      console.error(`[play_cards] game=${gameCode} socket=${socket.id} cards=${JSON.stringify(cardIds)}`, err);
      socket.emit('error', { message: 'Failed to play cards' });
    }
  });

  /**
   * Socket.IO 'czar_pick_winner' event handler.
   *
   * The Card Czar selects the winning submission. A point is awarded to the winner
   * and the scoreboard is broadcast. If the winner has reached the max points
   * threshold, the game ends; otherwise, a new round begins after a 5-second delay.
   *
   * @param {Object} data - Event payload.
   * @param {string} data.gameCode - The 6-character game code.
   * @param {number} data.playerId - The database ID of the player whose submission won.
   */
  socket.on('czar_pick_winner', async ({ gameCode, playerId }) => {
    try {
      const player = await gameService.getPlayerBySocketId(socket.id);
      if (!player) return socket.emit('error', { message: 'Session not recognised — please refresh the page.' });

      const game = await gameService.getGame(gameCode);
      if (!game || game.status !== 'playing') return socket.emit('error', { message: 'Game is not in progress.' });

      // Only the designated Card Czar for this round can pick the winner
      if (player.id !== game.card_czar_player_id) {
        return socket.emit('error', { message: 'Only the Card Czar can pick a winner' });
      }

      // Award the point and check for game-over condition
      const result = await gameService.awardPoint(gameCode, playerId);

      // Gather all submissions for the round results display
      const submissions = await gameService.getRoundSubmissions(gameCode, game.current_round);
      const winnerSubmission = submissions.find(s => s.playerId === playerId);

      // Build the updated scoreboard
      const allPlayers = await gameService.getPlayers(gameCode);
      const scoreboard = allPlayers.map(p => ({
        id: p.id, name: p.name, score: p.score,
        isHost: !!p.is_host, isConnected: !!p.is_connected
      }));

      // Re-fetch the winner to get their updated score
      const winner = await gameService.getPlayerById(playerId);

      // Broadcast the round result to all players
      io.to(gameCode).emit('round_winner', {
        winnerName: winner.name,
        winnerPlayerId: playerId,
        winningCards: winnerSubmission ? winnerSubmission.cards : [],
        allSubmissions: submissions,
        scoreboard
      });

      if (result.gameOver) {
        // The winner has reached the max points — end the game
        io.to(gameCode).emit('game_over', { scoreboard });
      } else {
        // Pause for 5 seconds so players can review the round results,
        // then automatically start the next round
        setTimeout(() => startNewRound(io, gameCode), 5000);
      }
    } catch (err) {
      console.error(`[czar_pick_winner] game=${gameCode} socket=${socket.id} winnerId=${playerId}`, err);
      socket.emit('error', { message: 'Failed to pick winner' });
    }
  });

  /**
   * Socket.IO 'play_again' event handler.
   *
   * Resets the game back to the lobby state so the host can adjust settings and
   * start a fresh game. Only the host can trigger this action.
   *
   * @param {Object} data - Event payload.
   * @param {string} data.gameCode - The 6-character game code.
   */
  socket.on('play_again', async ({ gameCode }) => {
    try {
      // Only the host can restart the game
      const player = await gameService.getPlayerBySocketId(socket.id);
      if (!player || !player.is_host) {
        return socket.emit('error', { message: 'Only the host can restart' });
      }

      // Reset all game state (scores, hands, submissions, discards)
      await gameService.resetGame(gameCode);

      // Rebuild the lobby state for broadcast
      const players = await gameService.getPlayers(gameCode);
      const decks = await gameService.getGameDecks(gameCode);
      const game = await gameService.getGame(gameCode);

      // Send the lobby update so all clients can render the lobby UI
      io.to(gameCode).emit('lobby_update', {
        players: players.map(p => ({
          id: p.id, name: p.name, score: p.score,
          isHost: !!p.is_host, isConnected: !!p.is_connected
        })),
        decks,
        settings: { maxPoints: game.max_points }
      });

      // Tell all clients to switch their view back to the lobby
      io.to(gameCode).emit('return_to_lobby', {});
    } catch (err) {
      console.error(`[play_again] game=${gameCode} socket=${socket.id}`, err);
      socket.emit('error', { message: 'Failed to restart game' });
    }
  });
}

/**
 * Start a new round and distribute hands to all players via Socket.IO.
 *
 * This function is called both from the `start_game` handler (for the first round)
 * and after each `czar_pick_winner` (for subsequent rounds). It is also invoked
 * by the disconnect handler in `sockets/index.js` when the Card Czar times out.
 *
 * After dealing, a 90-second round timer is started. If any players have not submitted
 * by the deadline, their cards are auto-played.
 *
 * @param {import('socket.io').Server} io - The Socket.IO server instance.
 * @param {string} gameCode - The 6-character game code.
 * @returns {Promise<void>}
 */
async function startNewRound(io, gameCode) {
  try {
    const roundData = await gameService.startRound(gameCode);
    if (!roundData) {
      // No black cards remain — cannot start another round
      io.to(gameCode).emit('error', { message: 'No more black cards available' });
      return;
    }

    const { roundNumber, blackCard, czar, players } = roundData;

    // Send each player their individual hand via a targeted emit to their socket.
    // We cannot broadcast the hand because each player's hand is private.
    for (const player of players) {
      const hand = await cardService.getPlayerHand(player.id);
      // Look up the player's current socket ID from the database
      const [sockets] = await pool.execute('SELECT socket_id FROM players WHERE id = ?', [player.id]);
      const socketId = sockets[0]?.socket_id;
      if (socketId) {
        // Emit the new_round event with the black card, Card Czar identity,
        // and this player's personal hand of white cards
        io.to(socketId).emit('new_round', {
          roundNumber,
          blackCard,
          czarPlayerName: czar.name,
          czarPlayerId: czar.id,
          yourHand: hand,
          playerId: player.id
        });
      }
    }

    // Start the 90-second round timer; when it fires, idle players' cards
    // are auto-played so the round can proceed
    clearRoundTimer(gameCode);
    roundTimers[gameCode] = setTimeout(async () => {
      await handleRoundTimeout(io, gameCode);
    }, 90000); // 90 000 ms = 90 seconds per round

  } catch (err) {
    console.error(`[startNewRound] game=${gameCode}`, err);
    io.to(gameCode).emit('error', { message: 'Failed to start next round — please refresh the page.' });
  }
}

/**
 * Handle the expiry of the 90-second round timer.
 *
 * For each non-czar player who has not yet submitted, their cards are auto-played
 * (selecting the first N cards from their hand, where N is the black card's pick count).
 * After all missing submissions are filled in, the reveal phase is triggered.
 *
 * @param {import('socket.io').Server} io - The Socket.IO server instance.
 * @param {string} gameCode - The 6-character game code.
 * @returns {Promise<void>}
 */
async function handleRoundTimeout(io, gameCode) {
  try {
    const game = await gameService.getGame(gameCode);
    // The game may have ended or been reset during the timeout period
    if (!game || game.status !== 'playing') return;

    const players = await gameService.getPlayers(gameCode);
    // Only non-czar players are expected to submit white cards
    const nonCzarPlayers = players.filter(p => p.id !== game.card_czar_player_id);

    // Determine which players have already submitted
    const [submissions] = await pool.execute(
      'SELECT DISTINCT player_id FROM round_submissions WHERE game_id = ? AND round_number = ?',
      [gameCode, game.current_round]
    );
    const submittedIds = new Set(submissions.map(s => s.player_id));

    // Look up how many white cards the current black card requires
    const [blackCardRows] = await pool.execute('SELECT pick FROM cards WHERE id = ?', [game.current_black_card_id]);
    const pickCount = blackCardRows[0]?.pick || 1;

    // Auto-play for every player who missed the deadline.
    // Each auto-play is wrapped individually: if a player submitted manually
    // in the same instant as the timeout fired, submitCards would throw a
    // duplicate-entry error. Catching per-player ensures the loop completes
    // and revealSubmissions is always called.
    for (const player of nonCzarPlayers) {
      if (!submittedIds.has(player.id)) {
        try {
          await gameService.autoPlayCards(gameCode, player.id, pickCount);
        } catch (err) {
          console.warn(`autoPlayCards skipped for player ${player.id}:`, err.message);
        }
      }
    }

    // Notify all clients that submissions are complete
    io.to(gameCode).emit('player_played', { playersRemaining: 0 });

    // Proceed to the Card Czar reveal/judging phase
    await revealSubmissions(io, gameCode, game.current_round);
  } catch (err) {
    console.error(`[handleRoundTimeout] game=${gameCode}`, err);
    io.to(gameCode).emit('error', { message: 'Round timer failed — please refresh the page.' });
  }
}

/**
 * Shuffle and broadcast all round submissions to the game room.
 *
 * Submissions are shuffled before sending so the Card Czar cannot determine
 * which player submitted which cards based on display order. This preserves
 * the anonymity that is central to the game's humour.
 *
 * @param {import('socket.io').Server} io - The Socket.IO server instance.
 * @param {string} gameCode - The 6-character game code.
 * @param {number} roundNumber - The current round number.
 * @returns {Promise<void>}
 */
async function revealSubmissions(io, gameCode, roundNumber) {
  try {
    let submissions = await gameService.getRoundSubmissions(gameCode, roundNumber);
    // Shuffle to anonymise submission order
    submissions = shuffleArray(submissions);

    // Emit the 'all_played' event so the Card Czar can begin judging
    io.to(gameCode).emit('all_played', { submissions });
  } catch (err) {
    console.error(`[revealSubmissions] game=${gameCode} round=${roundNumber}`, err);
    io.to(gameCode).emit('error', { message: 'Failed to reveal submissions — please refresh the page.' });
  }
}

// Export startNewRound as a property so the disconnect handler in sockets/index.js
// can trigger a new round after auto-resolving a Card Czar timeout
registerGameHandlers.startNewRound = startNewRound;
module.exports = registerGameHandlers;
