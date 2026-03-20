/**
 * @file Card Service
 * @description Manages the card lifecycle for a Cards Against Humanity game. Provides
 *   functions for drawing black cards (prompts) and white cards (responses) from the
 *   game's selected decks, filling player hands, retrieving hand contents, and moving
 *   played cards to the discard pile.
 *
 *   The deck behaves like a physical deck of cards: once a card is drawn it is placed
 *   on the discard pile so it cannot be drawn again. When the available pool is exhausted
 *   the discard pile is "reshuffled" (cleared) and drawing resumes from the full set.
 * @requires ../db/connection
 */

const pool = require('../db/connection');

/**
 * Draw a single random black card from the game's configured decks.
 *
 * Black cards are the round prompts that the Card Czar reads aloud. The function
 * excludes any card already in the discard pile so the same prompt does not repeat
 * until all black cards have been used at least once. If no unused black cards remain,
 * the black-card portion of the discard pile is cleared (reshuffled) and the draw is
 * retried.
 *
 * @param {string} gameId - The unique game identifier (6-character code).
 * @param {import('mysql2/promise').PoolConnection} conn - An active database connection,
 *   typically from within an ongoing transaction.
 * @returns {Promise<{id: number, text: string, pick: number}|null>} The drawn black card
 *   object, or `null` if the game's decks contain no black cards at all.
 */
async function drawBlackCard(gameId, conn) {
  // Select a random unused black card from any deck associated with this game.
  // ORDER BY RAND() is acceptable here because the card pool per game is small
  // (typically hundreds, not millions).
  let [rows] = await conn.execute(`
    SELECT c.id, c.text, c.pick FROM cards c
    JOIN game_decks gd ON gd.deck_id = c.deck_id
    WHERE gd.game_id = ? AND c.card_type = 'black'
    AND c.id NOT IN (SELECT card_id FROM discard_pile WHERE game_id = ?)
    ORDER BY RAND() LIMIT 1
  `, [gameId, gameId]);

  if (rows.length === 0) {
    // All black cards have been used — reshuffle by removing black cards from the
    // discard pile so they become available for drawing again.
    await conn.execute(`
      DELETE dp FROM discard_pile dp
      JOIN cards c ON c.id = dp.card_id
      WHERE dp.game_id = ? AND c.card_type = 'black'
    `, [gameId]);

    // Retry the draw after reshuffling
    [rows] = await conn.execute(`
      SELECT c.id, c.text, c.pick FROM cards c
      JOIN game_decks gd ON gd.deck_id = c.deck_id
      WHERE gd.game_id = ? AND c.card_type = 'black'
      ORDER BY RAND() LIMIT 1
    `, [gameId]);
  }

  // If still empty the game simply has no black cards configured
  if (rows.length === 0) return null;

  // Immediately discard the drawn card so it will not be drawn again this cycle.
  // INSERT IGNORE prevents a duplicate-key error if the card is somehow already discarded.
  await conn.execute(
    'INSERT IGNORE INTO discard_pile (game_id, card_id) VALUES (?, ?)',
    [gameId, rows[0].id]
  );

  return rows[0];
}

/**
 * Draw a specified number of random white cards from the game's configured decks.
 *
 * White cards are the response cards that players hold in their hand. The query
 * excludes cards that are already discarded or currently held by any player in the
 * same game, preventing duplicates. If insufficient cards remain the white-card
 * discard pile is reshuffled (cleared) and the draw continues.
 *
 * @param {string} gameId - The unique game identifier.
 * @param {number} count - How many white cards to draw.
 * @param {import('mysql2/promise').PoolConnection} conn - An active database connection.
 * @returns {Promise<Array<{id: number, text: string}>>} An array of drawn white card
 *   objects. May contain fewer than `count` items if the total white card pool is smaller
 *   than the number of cards already held by all players.
 */
async function drawWhiteCards(gameId, count, conn) {
  // First attempt: draw from white cards not in the discard pile and not in any player's hand
  let [rows] = await conn.execute(`
    SELECT c.id, c.text FROM cards c
    JOIN game_decks gd ON gd.deck_id = c.deck_id
    WHERE gd.game_id = ? AND c.card_type = 'white'
    AND c.id NOT IN (SELECT card_id FROM discard_pile WHERE game_id = ?)
    AND c.id NOT IN (SELECT card_id FROM player_hand ph JOIN players p ON p.id = ph.player_id WHERE p.game_id = ?)
    ORDER BY RAND() LIMIT ?
  `, [gameId, gameId, gameId, count]);

  if (rows.length < count) {
    // Not enough white cards available — reshuffle the discard pile by clearing
    // all white cards from it. Cards currently in players' hands remain protected.
    await conn.execute(`
      DELETE dp FROM discard_pile dp
      JOIN cards c ON c.id = dp.card_id
      WHERE dp.game_id = ? AND c.card_type = 'white'
    `, [gameId]);

    // Draw only the remaining deficit after the reshuffle
    const needed = count - rows.length;
    const [moreRows] = await conn.execute(`
      SELECT c.id, c.text FROM cards c
      JOIN game_decks gd ON gd.deck_id = c.deck_id
      WHERE gd.game_id = ? AND c.card_type = 'white'
      AND c.id NOT IN (SELECT card_id FROM player_hand ph JOIN players p ON p.id = ph.player_id WHERE p.game_id = ?)
      AND c.id NOT IN (SELECT card_id FROM discard_pile WHERE game_id = ?)
      ORDER BY RAND() LIMIT ?
    `, [gameId, gameId, gameId, needed]);

    rows = rows.concat(moreRows);
  }

  return rows;
}

/**
 * Top up a player's hand to the target number of white cards.
 *
 * Called at the start of each round (and on initial deal) to ensure every player
 * holds exactly `targetCount` white cards. If the player already has enough cards
 * the function is a no-op.
 *
 * @param {number} playerId - The database ID of the player whose hand to fill.
 * @param {string} gameId - The unique game identifier.
 * @param {number} targetCount - The desired hand size (typically 10 white cards).
 * @param {import('mysql2/promise').PoolConnection} conn - An active database connection.
 * @returns {Promise<void>}
 */
async function fillPlayerHand(playerId, gameId, targetCount, conn) {
  // Check how many white cards the player currently holds
  const [currentHand] = await conn.execute(
    'SELECT card_id FROM player_hand WHERE player_id = ?',
    [playerId]
  );

  const needed = targetCount - currentHand.length;
  // Player already has enough (or more) cards — nothing to do
  if (needed <= 0) return;

  const cards = await drawWhiteCards(gameId, needed, conn);
  for (const card of cards) {
    // INSERT IGNORE guards against the unlikely scenario of a duplicate hand entry
    await conn.execute(
      'INSERT IGNORE INTO player_hand (player_id, card_id) VALUES (?, ?)',
      [playerId, card.id]
    );
  }
}

/**
 * Retrieve all white cards currently in a player's hand.
 *
 * Uses the shared pool rather than a dedicated connection because this is a
 * read-only, standalone query with no transactional requirements.
 *
 * @param {number} playerId - The database ID of the player.
 * @returns {Promise<Array<{id: number, text: string}>>} The white cards in the player's hand.
 */
async function getPlayerHand(playerId) {
  const [rows] = await pool.execute(`
    SELECT c.id, c.text FROM player_hand ph
    JOIN cards c ON c.id = ph.card_id
    WHERE ph.player_id = ?
  `, [playerId]);
  return rows;
}

/**
 * Remove the specified white cards from a player's hand and add them to the game's
 * discard pile. This is called when a player submits their chosen card(s) for a round.
 *
 * @param {number} playerId - The database ID of the player who played the cards.
 * @param {string} gameId - The unique game identifier.
 * @param {Array<number>} cardIds - The IDs of the white cards being played.
 * @param {import('mysql2/promise').PoolConnection} conn - An active database connection
 *   (should be within a transaction to keep hand and discard in sync).
 * @returns {Promise<void>}
 */
async function playCards(playerId, gameId, cardIds, conn) {
  for (const cardId of cardIds) {
    // Remove the card from the player's hand
    await conn.execute('DELETE FROM player_hand WHERE player_id = ? AND card_id = ?', [playerId, cardId]);
    // Place the card on the discard pile so it is not re-drawn this cycle
    await conn.execute('INSERT IGNORE INTO discard_pile (game_id, card_id) VALUES (?, ?)', [gameId, cardId]);
  }
}

module.exports = { drawBlackCard, drawWhiteCards, fillPlayerHand, getPlayerHand, playCards };
