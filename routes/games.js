const express = require('express');
const gameService = require('../services/gameService');

const router = express.Router();

/** POST /api/games { deckIds } -> { code }. Default decks are always added. */
router.post('/', async (req, res) => {
  try {
    res.json({ code: await gameService.createGame(req.body.deckIds) });
  } catch (err) {
    if (err instanceof gameService.UserError) return res.status(400).json({ error: err.message });
    console.error('[POST /api/games]', err);
    res.status(500).json({ error: 'The game could not be created' });
  }
});

/** GET /api/games/:code -> { code, status, players }. Lets the home page check a code before joining. */
router.get('/:code', async (req, res) => {
  try {
    const game = await gameService.getGame(req.params.code.toUpperCase());
    if (!game) return res.status(404).json({ error: 'There is no game with that code' });
    const players = await gameService.getPlayers(game.id);
    res.json({ code: game.id, status: game.status, players: players.length });
  } catch (err) {
    console.error('[GET /api/games/:code]', err);
    res.status(500).json({ error: 'The game could not be looked up' });
  }
});

module.exports = router;
