/**
 * @file Lobby Socket Handlers
 * @description Registers Socket.IO event handlers for the pre-game lobby phase. Covers
 *   player joining (including reconnection to in-progress games), game settings updates
 *   (max points), and deck toggling. All lobby mutations broadcast a `lobby_update` event
 *   to keep every client in sync.
 *
 *   Reconnection behaviour: if a player with a matching name already exists in the game,
 *   they are treated as reconnecting rather than joining fresh. Their socket is rebound
 *   and any pending Card Czar disconnect timer is cancelled. If the game is in progress,
 *   a full state restore payload is sent so the client can resume seamlessly.
 *
 *   Error handling: All catch blocks log with a `[handler_name]` prefix including the
 *   game code and socket ID, and emit an `error` event to the client so failures are
 *   never silent.
 * @requires ../services/gameService
 * @requires ../db/connection
 */

const gameService = require('../services/gameService');
const pool = require('../db/connection');

/**
 * Register lobby-phase Socket.IO event handlers on the given socket.
 *
 * @param {import('socket.io').Server} io - The Socket.IO server instance (used for
 *   broadcasting to game rooms).
 * @param {import('socket.io').Socket} socket - The individual client socket to attach
 *   event listeners to.
 */
module.exports = function (io, socket) {

  /**
   * Socket.IO 'join_game' event handler.
   *
   * Handles both first-time joins and reconnections. Flow:
   *   1. Validate inputs (game code and player name).
   *   2. Check whether the player already exists in the game (by name).
   *      - If yes: treat as reconnection — update the socket binding and cancel any
   *        pending disconnect timer.
   *      - If no: create a new player record. The first player to join becomes the host.
   *   3. Join the Socket.IO room for this game.
   *   4. Broadcast a lobby update to all players.
   *   5. For reconnections to active games, send a full `reconnect_state` payload.
   *
   * @param {Object} data - Event payload.
   * @param {string} data.gameCode - The 6-character game code to join.
   * @param {string} data.playerName - The display name chosen by the player.
   */
  socket.on('join_game', async ({ gameCode, playerName }) => {
    try {
      // Basic input validation — both fields are required
      if (!gameCode || !playerName || !playerName.trim()) {
        return socket.emit('error', { message: 'Game code and player name are required' });
      }

      // Normalise the game code to uppercase for case-insensitive matching
      gameCode = gameCode.toUpperCase().trim();
      playerName = playerName.trim();

      // Verify the game exists
      const game = await gameService.getGame(gameCode);
      if (!game) {
        return socket.emit('error', { message: 'Game not found' });
      }

      // Check whether a player with this name already exists in the game,
      // which indicates a reconnection attempt
      const [existingPlayers] = await pool.execute(
        'SELECT * FROM players WHERE game_id = ? AND name = ?',
        [gameCode, playerName]
      );

      let playerId;
      let isReconnect = false;

      if (existingPlayers.length > 0) {
        // --- Reconnection path ---
        const existing = existingPlayers[0];
        playerId = existing.id;
        // Bind the new socket to the existing player record
        await gameService.updatePlayerSocket(playerId, socket.id);
        isReconnect = true;

        // Cancel any pending Card Czar disconnect timer for this player,
        // because they have reconnected within the grace period
        const disconnectTimers = require('./index').disconnectTimers;
        if (disconnectTimers && disconnectTimers.has(playerId)) {
          clearTimeout(disconnectTimers.get(playerId));
          disconnectTimers.delete(playerId);
        }
      } else {
        // --- New player path ---
        // New players can only join while the game is in the lobby phase
        if (game.status !== 'lobby') {
          return socket.emit('error', { message: 'Game already in progress' });
        }

        // The first player to join an empty game is automatically the host
        const players = await gameService.getPlayers(gameCode);
        const isHost = players.length === 0;
        playerId = await gameService.addPlayer(gameCode, playerName, socket.id, isHost);
      }

      // Subscribe this socket to the game's Socket.IO room for broadcast events
      socket.join(gameCode);

      // Attach game context to the socket for quick access in other handlers
      socket.gameCode = gameCode;
      socket.playerId = playerId;
      socket.playerName = playerName;

      // Fetch the current player list and deck configuration for the lobby update
      const players = await gameService.getPlayers(gameCode);
      const decks = await gameService.getGameDecks(gameCode);

      // Map database rows to a clean client-facing format
      const playerList = players.map(p => ({
        id: p.id,
        name: p.name,
        score: p.score,
        isHost: !!p.is_host,       // Convert MySQL tinyint to boolean
        isConnected: !!p.is_connected
      }));

      // Broadcast the updated lobby state to all players in the game room
      io.to(gameCode).emit('lobby_update', {
        players: playerList,
        decks,
        settings: { maxPoints: game.max_points }
      });

      if (isReconnect) {
        // Notify other players that this person has come back online
        socket.to(gameCode).emit('player_reconnected', { playerName });

        // If the game is already in progress or finished, send the reconnecting
        // player a full state snapshot so their client can restore the UI
        if (game.status === 'playing' || game.status === 'finished') {
          const reconnectState = await gameService.reconnectPlayer(gameCode, playerId);
          if (reconnectState) {
            socket.emit('reconnect_state', reconnectState);
          }
        }
      } else {
        // Notify other players that someone new has joined the lobby
        socket.to(gameCode).emit('player_joined', {
          player: { id: playerId, name: playerName, score: 0, isHost: false, isConnected: true }
        });
      }

      // Confirm the join to the requesting client with their assigned player ID
      socket.emit('joined', { playerId, gameCode, playerName });

    } catch (err) {
      console.error(`[join_game] game=${gameCode} player=${playerName} socket=${socket.id}`, err);
      // MySQL duplicate-entry error means the player name is taken in this game
      if (err.code === 'ER_DUP_ENTRY') {
        socket.emit('error', { message: 'That name is already taken in this game' });
      } else {
        socket.emit('error', { message: 'Failed to join game' });
      }
    }
  });

  /**
   * Socket.IO 'update_settings' event handler.
   *
   * Allows the host to change the game's max points setting from the lobby.
   * Only the host player may invoke this; other players receive an error.
   *
   * @param {Object} data - Event payload.
   * @param {string} data.gameCode - The 6-character game code.
   * @param {number} data.maxPoints - The new max points value. Must be one of the
   *   allowed values: 5, 7, 10, or 15.
   */
  socket.on('update_settings', async ({ gameCode, maxPoints }) => {
    try {
      // Verify the requesting player is the host
      const player = await gameService.getPlayerBySocketId(socket.id);
      if (!player || !player.is_host) {
        return socket.emit('error', { message: 'Only the host can change settings' });
      }

      // Only accept whitelisted max point values to prevent arbitrary input
      if ([5, 7, 10, 15].includes(maxPoints)) {
        await pool.execute('UPDATE games SET max_points = ? WHERE id = ?', [maxPoints, gameCode]);
      }

      // Broadcast the updated lobby state so all players see the new settings
      const game = await gameService.getGame(gameCode);
      const players = await gameService.getPlayers(gameCode);
      const decks = await gameService.getGameDecks(gameCode);

      io.to(gameCode).emit('lobby_update', {
        players: players.map(p => ({
          id: p.id, name: p.name, score: p.score,
          isHost: !!p.is_host, isConnected: !!p.is_connected
        })),
        decks,
        settings: { maxPoints: game.max_points }
      });
    } catch (err) {
      console.error(`[update_settings] game=${gameCode} maxPoints=${maxPoints} socket=${socket.id}`, err);
      socket.emit('error', { message: 'Failed to update settings' });
    }
  });

  /**
   * Socket.IO 'toggle_deck' event handler.
   *
   * Allows the host to enable or disable a card deck for the upcoming game.
   * The default deck cannot be disabled — it is always included to guarantee
   * a minimum card pool.
   *
   * @param {Object} data - Event payload.
   * @param {string} data.gameCode - The 6-character game code.
   * @param {number} data.deckId - The deck ID to toggle.
   * @param {boolean} data.enabled - Whether to enable (`true`) or disable (`false`) the deck.
   */
  socket.on('toggle_deck', async ({ gameCode, deckId, enabled }) => {
    try {
      // Verify the requesting player is the host
      const player = await gameService.getPlayerBySocketId(socket.id);
      if (!player || !player.is_host) {
        return socket.emit('error', { message: 'Only the host can change decks' });
      }

      // Prevent disabling the default deck — it must always be active
      const [deck] = await pool.execute('SELECT * FROM decks WHERE id = ?', [deckId]);
      if (deck.length > 0 && deck[0].is_default && !enabled) {
        return socket.emit('error', { message: 'Cannot disable the default deck' });
      }

      if (enabled) {
        // Add the deck to this game's selection; INSERT IGNORE avoids duplicate errors
        // if the deck is already enabled
        await pool.execute('INSERT IGNORE INTO game_decks (game_id, deck_id) VALUES (?, ?)', [gameCode, deckId]);
      } else {
        // Remove the deck from this game's selection
        await pool.execute('DELETE FROM game_decks WHERE game_id = ? AND deck_id = ?', [gameCode, deckId]);
      }

      // Broadcast the updated lobby state so all players see the deck change
      const decks = await gameService.getGameDecks(gameCode);
      const players = await gameService.getPlayers(gameCode);
      const game = await gameService.getGame(gameCode);

      io.to(gameCode).emit('lobby_update', {
        players: players.map(p => ({
          id: p.id, name: p.name, score: p.score,
          isHost: !!p.is_host, isConnected: !!p.is_connected
        })),
        decks,
        settings: { maxPoints: game.max_points }
      });
    } catch (err) {
      console.error(`[toggle_deck] game=${gameCode} deck=${deckId} enabled=${enabled} socket=${socket.id}`, err);
      socket.emit('error', { message: 'Failed to toggle deck' });
    }
  });
};
