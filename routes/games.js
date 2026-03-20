/**
 * @file Game Management Routes
 * @description Express router handling REST API endpoints for game lifecycle operations:
 *   creating a new game (which generates a shareable game code) and retrieving the
 *   current state of an existing game. These endpoints complement the Socket.IO
 *   real-time layer by providing HTTP access to game data for initial page loads and
 *   reconnection scenarios.
 * @requires express
 * @requires ../services/gameService
 * @requires ../services/cardService
 */

const express = require('express');
const gameService = require('../services/gameService');
const cardService = require('../services/cardService');

const router = express.Router();

/**
 * POST /api/games
 *
 * Create a new game and return its unique 6-character code. The code is used by
 * players to join the game lobby. An optional array of deck IDs can be provided;
 * the default deck is always included automatically.
 *
 * @param {Array<number>} [req.body.deckIds] - Optional deck IDs to include in the game.
 * @returns {Object} JSON with a `code` property containing the 6-character game code.
 * @throws {500} On database or game creation errors.
 */
router.post('/', async (req, res) => {
  try {
    const { deckIds } = req.body;
    const code = await gameService.createGame(deckIds || []);
    res.json({ code });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/games/:code
 *
 * Retrieve the full state of a game by its code. Returns game metadata, the player
 * list with scores and connection status, associated decks, and the current black
 * card (if a round is in progress). This endpoint is used by the client on page
 * load to restore the UI before establishing a Socket.IO connection.
 *
 * @param {string} req.params.code - The 6-character game code.
 * @returns {Object} JSON object containing the game record spread with additional
 *   `players`, `decks`, and `blackCard` properties.
 * @throws {404} If no game exists with the given code.
 * @throws {500} On database errors.
 */
router.get('/:code', async (req, res) => {
  try {
    const game = await gameService.getGame(req.params.code);
    if (!game) {
      return res.status(404).json({ error: 'Game not found' });
    }

    const players = await gameService.getPlayers(game.id);
    const decks = await gameService.getGameDecks(game.id);

    // Fetch the current black card details if a round is active
    let blackCard = null;
    if (game.current_black_card_id) {
      const pool = require('../db/connection');
      const [rows] = await pool.execute('SELECT id, text, pick FROM cards WHERE id = ?', [game.current_black_card_id]);
      blackCard = rows[0] || null;
    }

    res.json({
      ...game,
      // Map player rows to a clean client-friendly format, converting MySQL
      // tinyint booleans to proper JavaScript booleans
      players: players.map(p => ({
        id: p.id,
        name: p.name,
        score: p.score,
        isHost: !!p.is_host,
        isConnected: !!p.is_connected
      })),
      decks,
      blackCard
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
