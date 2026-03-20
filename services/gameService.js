/**
 * @file Game Service
 * @description Core business logic for managing Cards Against Humanity games. Covers the
 *   full game lifecycle: creation, lobby management, round progression, card submission,
 *   scoring, reconnection state restoration, and cleanup of abandoned games.
 *
 *   Key domain concepts:
 *   - **Game** — identified by a 6-character alphanumeric code; progresses through
 *     statuses: "lobby" -> "playing" -> "finished".
 *   - **Round** — each round a black card (prompt) is drawn and a Card Czar is chosen.
 *     Non-czar players submit white cards; the Card Czar picks the funniest response.
 *   - **Card Czar** — rotates each round in join-order.
 *   - **Hand** — each player holds 10 white cards, replenished at round start.
 *   - **Deck** — one or more card decks selected during lobby; the default deck is
 *     always included.
 * @requires ../db/connection
 * @requires ./cardService
 */

const pool = require('../db/connection');
const cardService = require('./cardService');

/**
 * Generate a random 6-character game code using an unambiguous character set.
 *
 * Characters like 0/O, 1/I are excluded to avoid confusion when players type the
 * code manually.
 *
 * @returns {string} A 6-character uppercase alphanumeric code.
 */
function generateGameCode() {
  // Excludes visually ambiguous characters: 0, O, I, 1
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

/**
 * Create a new game with the specified decks and return its unique code.
 *
 * The function generates a random game code, verifying uniqueness against the database
 * (up to 10 attempts). The default deck is always included alongside any user-selected
 * decks. All operations are wrapped in a transaction so a failure leaves no orphan rows.
 *
 * @param {Array<number>} deckIds - IDs of additional decks the host selected.
 * @returns {Promise<string>} The 6-character game code.
 * @throws {Error} If a unique code cannot be generated after 10 attempts, or if the
 *   database insert fails.
 */
async function createGame(deckIds) {
  let code;
  let attempts = 0;
  // Retry up to 10 times to find a code that is not already in use
  while (attempts < 10) {
    code = generateGameCode();
    // Check whether this code already exists in the games table
    const [existing] = await pool.execute('SELECT id FROM games WHERE id = ?', [code]);
    if (existing.length === 0) break;
    attempts++;
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    // Insert the new game row with default settings (status = "lobby", round = 0)
    await conn.execute(
      'INSERT INTO games (id) VALUES (?)',
      [code]
    );

    // Always include the default deck so every game has a baseline set of cards
    const [defaultDeck] = await conn.execute('SELECT id FROM decks WHERE is_default = TRUE LIMIT 1');
    const allDeckIds = new Set(deckIds || []);
    if (defaultDeck.length > 0) allDeckIds.add(defaultDeck[0].id);

    // Link each selected deck to the game via the game_decks junction table
    for (const deckId of allDeckIds) {
      await conn.execute('INSERT INTO game_decks (game_id, deck_id) VALUES (?, ?)', [code, deckId]);
    }

    await conn.commit();
    return code;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Fetch a single game record by its code.
 *
 * @param {string} gameId - The 6-character game code.
 * @returns {Promise<Object|null>} The game row, or `null` if not found.
 */
async function getGame(gameId) {
  const [rows] = await pool.execute('SELECT * FROM games WHERE id = ?', [gameId]);
  return rows[0] || null;
}

/**
 * Get all players in a game, ordered by when they joined.
 *
 * Join-order is important because it determines Card Czar rotation.
 *
 * @param {string} gameId - The 6-character game code.
 * @returns {Promise<Array<Object>>} Array of player rows sorted by `joined_at` ascending.
 */
async function getPlayers(gameId) {
  const [rows] = await pool.execute(
    'SELECT * FROM players WHERE game_id = ? ORDER BY joined_at ASC',
    [gameId]
  );
  return rows;
}

/**
 * Add a new player to a game.
 *
 * @param {string} gameId - The 6-character game code.
 * @param {string} playerName - The display name chosen by the player.
 * @param {string} socketId - The Socket.IO connection ID for this player.
 * @param {boolean} [isHost=false] - Whether this player is the game host. The first
 *   player to join is typically assigned host privileges.
 * @returns {Promise<number>} The auto-generated player ID.
 */
async function addPlayer(gameId, playerName, socketId, isHost = false) {
  const [result] = await pool.execute(
    'INSERT INTO players (game_id, name, socket_id, is_host) VALUES (?, ?, ?, ?)',
    [gameId, playerName, socketId, isHost]
  );
  return result.insertId;
}

/**
 * Look up a player by their current Socket.IO connection ID.
 *
 * This is the primary way socket event handlers identify which player is acting,
 * since the socket ID is the only reliable identifier available on each event.
 *
 * @param {string} socketId - The Socket.IO connection ID.
 * @returns {Promise<Object|null>} The player row, or `null` if no match is found.
 */
async function getPlayerBySocketId(socketId) {
  const [rows] = await pool.execute('SELECT * FROM players WHERE socket_id = ?', [socketId]);
  return rows[0] || null;
}

/**
 * Look up a player by their database ID.
 *
 * @param {number} playerId - The player's database ID.
 * @returns {Promise<Object|null>} The player row, or `null` if not found.
 */
async function getPlayerById(playerId) {
  const [rows] = await pool.execute('SELECT * FROM players WHERE id = ?', [playerId]);
  return rows[0] || null;
}

/**
 * Update a player's socket ID and mark them as connected.
 *
 * Called when a player reconnects after a temporary disconnection, binding
 * their new socket to the existing player record.
 *
 * @param {number} playerId - The player's database ID.
 * @param {string} socketId - The new Socket.IO connection ID.
 * @returns {Promise<void>}
 */
async function updatePlayerSocket(playerId, socketId) {
  await pool.execute('UPDATE players SET socket_id = ?, is_connected = TRUE WHERE id = ?', [socketId, playerId]);
}

/**
 * Mark a player as disconnected by their socket ID.
 *
 * The player record is preserved (not deleted) so they can reconnect and
 * resume play within the reconnection grace period.
 *
 * @param {string} socketId - The Socket.IO connection ID of the disconnected player.
 * @returns {Promise<void>}
 */
async function disconnectPlayer(socketId) {
  await pool.execute('UPDATE players SET is_connected = FALSE WHERE socket_id = ?', [socketId]);
}

/**
 * Retrieve all decks associated with a game.
 *
 * @param {string} gameId - The 6-character game code.
 * @returns {Promise<Array<Object>>} Array of deck rows linked to this game.
 */
async function getGameDecks(gameId) {
  // Join through the game_decks junction table to get full deck details
  const [rows] = await pool.execute(`
    SELECT d.* FROM decks d
    JOIN game_decks gd ON gd.deck_id = d.id
    WHERE gd.game_id = ?
  `, [gameId]);
  return rows;
}

/**
 * Get only connected (online) players for a game, sorted by join order.
 *
 * Used to check minimum player thresholds and to determine which players
 * are expected to submit cards in the current round.
 *
 * @param {string} gameId - The 6-character game code.
 * @returns {Promise<Array<Object>>} Connected player rows.
 */
async function getConnectedPlayers(gameId) {
  const [rows] = await pool.execute(
    'SELECT * FROM players WHERE game_id = ? AND is_connected = TRUE ORDER BY joined_at ASC',
    [gameId]
  );
  return rows;
}

/**
 * Start a new round in the game.
 *
 * This function orchestrates all round-start operations within a single transaction:
 *   1. Increments the round counter and sets the game status to "playing".
 *   2. Rotates the Card Czar role based on join order (round number modulo player count).
 *   3. Draws a black card for the round.
 *   4. Tops up every player's hand to 10 white cards.
 *
 * @param {string} gameId - The 6-character game code.
 * @returns {Promise<{roundNumber: number, blackCard: Object, czar: Object, players: Array<Object>}|null>}
 *   The round data needed by the socket layer to emit `new_round`, or `null` if no black
 *   cards are available (all decks exhausted even after reshuffle).
 * @throws {Error} On database errors.
 */
async function startRound(gameId) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    // Advance the round counter and ensure the game status is "playing"
    await conn.execute('UPDATE games SET current_round = current_round + 1, status = "playing" WHERE id = ?', [gameId]);
    const [gameRows] = await conn.execute('SELECT * FROM games WHERE id = ?', [gameId]);
    const game = gameRows[0];

    // Fetch all players in join order — this ordering is critical for deterministic
    // Card Czar rotation
    const [players] = await conn.execute(
      'SELECT * FROM players WHERE game_id = ? ORDER BY joined_at ASC',
      [gameId]
    );

    // Rotate the Card Czar: use modulo arithmetic so the role cycles through
    // all players in the order they joined
    const czarIndex = (game.current_round - 1) % players.length;
    const czar = players[czarIndex];

    // Persist the Card Czar assignment on the game record
    await conn.execute('UPDATE games SET card_czar_player_id = ? WHERE id = ?', [czar.id, gameId]);

    // Draw the black card (prompt) for this round
    const blackCard = await cardService.drawBlackCard(gameId, conn);
    if (!blackCard) {
      // No black cards available — cannot start a round
      await conn.rollback();
      return null;
    }

    // Store the current black card on the game record for reconnection state
    await conn.execute('UPDATE games SET current_black_card_id = ? WHERE id = ?', [blackCard.id, gameId]);

    // Refill each player's hand to 10 white cards (the standard hand size)
    for (const player of players) {
      await cardService.fillPlayerHand(player.id, gameId, 10, conn);
    }

    await conn.commit();

    return {
      roundNumber: game.current_round,
      blackCard,
      czar,
      players
    };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Record a player's white card submission for the current round.
 *
 * Each submitted card is inserted into `round_submissions` with a `play_order`
 * indicating the sequence in which the player arranged their cards (important for
 * multi-pick black cards). After recording, the cards are removed from the player's
 * hand and placed on the discard pile.
 *
 * @param {string} gameId - The 6-character game code.
 * @param {number} playerId - The submitting player's database ID.
 * @param {Array<number>} cardIds - Ordered array of white card IDs being played.
 * @returns {Promise<void>}
 * @throws {Error} On database errors (transaction is rolled back).
 */
async function submitCards(gameId, playerId, cardIds) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    // Look up the current round number from the game record
    const [gameRows] = await conn.execute('SELECT current_round FROM games WHERE id = ?', [gameId]);
    const roundNumber = gameRows[0].current_round;

    // Insert each card as a separate submission row, preserving play order
    // (play_order is 1-indexed for human readability)
    for (let i = 0; i < cardIds.length; i++) {
      await conn.execute(
        'INSERT INTO round_submissions (game_id, round_number, player_id, card_id, play_order) VALUES (?, ?, ?, ?, ?)',
        [gameId, roundNumber, playerId, cardIds[i], i + 1]
      );
    }

    // Move the played cards from the player's hand to the discard pile
    await cardService.playCards(playerId, gameId, cardIds, conn);

    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Retrieve all player submissions for a given round, grouped by player.
 *
 * The results are grouped so that each entry contains the player's identity and an
 * ordered array of their submitted white cards. This structure is consumed by the
 * reveal/judging UI.
 *
 * @param {string} gameId - The 6-character game code.
 * @param {number} roundNumber - The round number to fetch submissions for.
 * @returns {Promise<Array<{playerId: number, playerName: string, cards: Array<{id: number, text: string}>}>>}
 *   Submissions grouped by player.
 */
async function getRoundSubmissions(gameId, roundNumber) {
  // Fetch all submissions for this round, joining card text and player name,
  // ordered by player then play_order to maintain card sequence
  const [rows] = await pool.execute(`
    SELECT rs.player_id, rs.card_id, rs.play_order, c.text as card_text, p.name as player_name
    FROM round_submissions rs
    JOIN cards c ON c.id = rs.card_id
    JOIN players p ON p.id = rs.player_id
    WHERE rs.game_id = ? AND rs.round_number = ?
    ORDER BY rs.player_id, rs.play_order
  `, [gameId, roundNumber]);

  // Group the flat result rows by player_id into a structured format
  const grouped = {};
  for (const row of rows) {
    if (!grouped[row.player_id]) {
      grouped[row.player_id] = {
        playerId: row.player_id,
        playerName: row.player_name,
        cards: []
      };
    }
    grouped[row.player_id].cards.push({ id: row.card_id, text: row.card_text });
  }

  return Object.values(grouped);
}

/**
 * Award a point to the round winner and check whether the game has been won.
 *
 * The game ends when a player's score reaches or exceeds the configured `max_points`
 * threshold. If so, the game status is updated to "finished".
 *
 * @param {string} gameId - The 6-character game code.
 * @param {number} playerId - The winning player's database ID.
 * @returns {Promise<{gameOver: boolean, winner: Object}>} An object indicating whether
 *   the game is over and containing the updated winner player record.
 */
async function awardPoint(gameId, playerId) {
  // Increment the winner's score by 1
  await pool.execute('UPDATE players SET score = score + 1 WHERE id = ?', [playerId]);

  // Re-fetch the player to get the updated score
  const [playerRows] = await pool.execute('SELECT * FROM players WHERE id = ?', [playerId]);
  // Fetch the game's win condition threshold
  const [gameRows] = await pool.execute('SELECT max_points FROM games WHERE id = ?', [gameId]);

  const player = playerRows[0];
  const maxPoints = gameRows[0].max_points;

  // Check if this player has reached the score needed to win
  if (player.score >= maxPoints) {
    await pool.execute('UPDATE games SET status = "finished" WHERE id = ?', [gameId]);
    return { gameOver: true, winner: player };
  }

  return { gameOver: false, winner: player };
}

/**
 * Reset a game back to the lobby state for a "play again" scenario.
 *
 * All round-specific data (hands, submissions, discards) is cleared and player
 * scores are zeroed. The game returns to "lobby" status so the host can adjust
 * settings and start fresh.
 *
 * @param {string} gameId - The 6-character game code.
 * @returns {Promise<void>}
 * @throws {Error} On database errors (transaction is rolled back).
 */
async function resetGame(gameId) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    // Reset game metadata to initial lobby state
    await conn.execute('UPDATE games SET status = "lobby", current_round = 0, current_black_card_id = NULL, card_czar_player_id = NULL WHERE id = ?', [gameId]);
    // Zero all player scores
    await conn.execute('UPDATE players SET score = 0 WHERE game_id = ?', [gameId]);
    // Remove all cards from player hands
    await conn.execute('DELETE FROM player_hand WHERE player_id IN (SELECT id FROM players WHERE game_id = ?)', [gameId]);
    // Clear all round submission records
    await conn.execute('DELETE FROM round_submissions WHERE game_id = ?', [gameId]);
    // Clear the discard pile so all cards are available for the next game
    await conn.execute('DELETE FROM discard_pile WHERE game_id = ?', [gameId]);

    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Automatically play cards on behalf of a player who did not submit in time.
 *
 * Selects the first N cards from the player's current hand (where N equals the
 * black card's pick count) and submits them. This prevents the round from stalling
 * when a player is AFK or has disconnected.
 *
 * @param {string} gameId - The 6-character game code.
 * @param {number} playerId - The player who timed out.
 * @param {number} pickCount - Number of white cards required by the current black card.
 * @returns {Promise<Array<number>>} The IDs of the auto-played cards, or an empty array
 *   if the player's hand was empty.
 */
async function autoPlayCards(gameId, playerId, pickCount) {
  const hand = await cardService.getPlayerHand(playerId);
  if (hand.length === 0) return [];

  // Take the first `pickCount` cards from the hand — no strategic choice is made
  const cardIds = hand.slice(0, pickCount).map(c => c.id);
  await submitCards(gameId, playerId, cardIds);
  return cardIds;
}

/**
 * Build the full reconnection state payload for a player who has rejoined.
 *
 * This function reconstructs all information the client needs to seamlessly
 * resume an in-progress or finished game: the current black card, the player's
 * hand, whether they have already submitted this round, the current Card Czar,
 * and (if the player is the Card Czar during the reveal phase) the shuffled
 * submissions awaiting judgement.
 *
 * @param {string} gameCode - The 6-character game code.
 * @param {number} playerId - The reconnecting player's database ID.
 * @returns {Promise<Object|null>} The reconnection state payload, or `null` if the
 *   game no longer exists.
 */
async function reconnectPlayer(gameCode, playerId) {
  const game = await getGame(gameCode);
  if (!game) return null;

  const players = await getPlayers(gameCode);
  const playerList = players.map(p => ({
    id: p.id, name: p.name, score: p.score,
    isHost: !!p.is_host, isConnected: !!p.is_connected
  }));

  const hand = await cardService.getPlayerHand(playerId);
  const isCzar = game.card_czar_player_id === playerId;

  // Fetch the current black card details if a round is active
  let blackCard = null;
  if (game.current_black_card_id) {
    const [rows] = await pool.execute('SELECT id, text, pick FROM cards WHERE id = ?', [game.current_black_card_id]);
    blackCard = rows[0] || null;
  }

  const czar = game.card_czar_player_id ? await getPlayerById(game.card_czar_player_id) : null;

  // Determine whether the reconnecting player has already submitted white cards this round
  let hasPlayed = false;
  if (game.status === 'playing' && game.current_round > 0) {
    const [subs] = await pool.execute(
      'SELECT id FROM round_submissions WHERE game_id = ? AND round_number = ? AND player_id = ?',
      [gameCode, game.current_round, playerId]
    );
    hasPlayed = subs.length > 0;
  }

  // Determine the fine-grained game phase: during "playing" status, the round
  // can be in either the play phase (players are still submitting) or the reveal
  // phase (all have submitted and the Card Czar is judging)
  let gamePhase = game.status;
  if (game.status === 'playing' && game.current_round > 0) {
    // Check whether all connected non-czar players have submitted
    const nonCzarPlayers = players.filter(p => p.id !== game.card_czar_player_id && p.is_connected);
    const [allSubs] = await pool.execute(
      'SELECT DISTINCT player_id FROM round_submissions WHERE game_id = ? AND round_number = ?',
      [gameCode, game.current_round]
    );
    const submittedIds = new Set(allSubs.map(s => s.player_id));
    const allSubmitted = nonCzarPlayers.every(p => submittedIds.has(p.id));
    gamePhase = allSubmitted ? 'playing:reveal_phase' : 'playing:play_phase';
  }

  // If any player reconnects during the reveal phase, they need the submissions.
  // The Card Czar needs them to judge; other players need them to see what was played
  // (matching what they saw via the `all_played` event before disconnecting).
  // Submissions are shuffled so the Card Czar cannot identify players by order.
  let submissions = null;
  if (gamePhase === 'playing:reveal_phase') {
    submissions = await getRoundSubmissions(gameCode, game.current_round);
    // Fisher-Yates shuffle for unbiased randomisation
    for (let i = submissions.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [submissions[i], submissions[j]] = [submissions[j], submissions[i]];
    }
  }

  return {
    gamePhase,
    blackCard,
    hand,
    hasPlayed,
    isCzar,
    submissions,
    players: playerList,
    roundNumber: game.current_round,
    maxPoints: game.max_points,
    czarPlayerName: czar ? czar.name : '',
    czarPlayerId: czar ? czar.id : null,
    playerId
  };
}

/**
 * Increment the `times_played` counter for every deck used in a game.
 *
 * Called once when the host starts the game so deck popularity can be tracked
 * and displayed in the deck selection UI.
 *
 * @param {string} gameCode - The 6-character game code.
 * @returns {Promise<void>}
 */
async function incrementDeckPlayCounts(gameCode) {
  // Subquery fetches all deck IDs linked to this game via the junction table
  await pool.execute(
    'UPDATE decks SET times_played = times_played + 1 WHERE id IN (SELECT deck_id FROM game_decks WHERE game_id = ?)',
    [gameCode]
  );
}

/**
 * Remove abandoned games and all their associated data from the database.
 *
 * A game is considered abandoned if:
 *   - It is "playing" with no connected players for over 30 minutes.
 *   - It has been in "lobby" status for over 60 minutes (never started).
 *   - It has been "finished" for over 10 minutes (results already shown).
 *
 * Each game is deleted within its own transaction so a failure on one game does
 * not prevent cleanup of others. Deletion order respects foreign key constraints:
 * child tables are cleared before parent rows.
 *
 * This function is designed to be called periodically (e.g. every 5 minutes) and
 * also once on server startup.
 *
 * @returns {Promise<void>}
 */
async function cleanupAbandonedGames() {
  try {
    // Identify games that qualify as abandoned based on status-specific timeout thresholds
    const [abandoned] = await pool.execute(`
      SELECT g.id, g.status,
        (SELECT COUNT(*) FROM players p WHERE p.game_id = g.id) as player_count,
        (SELECT COUNT(*) FROM players p WHERE p.game_id = g.id AND p.is_connected = TRUE) as connected_count
      FROM games g
      WHERE
        (g.status = 'playing' AND g.updated_at < NOW() - INTERVAL 30 MINUTE
          AND NOT EXISTS (SELECT 1 FROM players p WHERE p.game_id = g.id AND p.is_connected = TRUE))
        OR (g.status = 'lobby' AND g.updated_at < NOW() - INTERVAL 60 MINUTE)
        OR (g.status = 'finished' AND g.updated_at < NOW() - INTERVAL 10 MINUTE)
    `);

    for (const game of abandoned) {
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();

        // Delete in dependency order to satisfy foreign key constraints:
        // 1. Discard pile references cards and games
        await conn.execute('DELETE FROM discard_pile WHERE game_id = ?', [game.id]);
        // 2. Round submissions reference games, players, and cards
        await conn.execute('DELETE FROM round_submissions WHERE game_id = ?', [game.id]);
        // 3. Player hands reference players and cards
        await conn.execute('DELETE FROM player_hand WHERE player_id IN (SELECT id FROM players WHERE game_id = ?)', [game.id]);
        // 4. Clear the Card Czar foreign key on the game before removing players
        await conn.execute('UPDATE games SET card_czar_player_id = NULL WHERE id = ?', [game.id]);
        // 5. Players reference games
        await conn.execute('DELETE FROM players WHERE game_id = ?', [game.id]);
        // 6. Game-deck associations
        await conn.execute('DELETE FROM game_decks WHERE game_id = ?', [game.id]);
        // 7. Finally, the game record itself
        await conn.execute('DELETE FROM games WHERE id = ?', [game.id]);

        await conn.commit();
        console.log(`[Cleanup] Removed abandoned game ${game.id} (status: ${game.status}, players: ${game.player_count})`);
      } catch (err) {
        await conn.rollback();
        console.error(`[Cleanup] Failed to clean game ${game.id}:`, err.message);
      } finally {
        conn.release();
      }
    }

    if (abandoned.length > 0) {
      console.log(`[Cleanup] Cleaned up ${abandoned.length} abandoned game(s)`);
    }
  } catch (err) {
    console.error('[Cleanup] Error during cleanup:', err.message);
  }
}

module.exports = {
  generateGameCode, createGame, getGame, getPlayers, addPlayer,
  getPlayerBySocketId, getPlayerById, updatePlayerSocket, disconnectPlayer,
  getGameDecks, getConnectedPlayers, startRound, submitCards,
  getRoundSubmissions, awardPoint, resetGame, autoPlayCards,
  reconnectPlayer, incrementDeckPlayCounts, cleanupAbandonedGames
};
