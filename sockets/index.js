/**
 * @file Socket.IO Entry Point
 * @description Initialises Socket.IO event handling for the Cards Against Humanity server.
 *   Registers lobby and gameplay socket handlers for each connecting client, and manages
 *   player disconnection logic including a 120-second grace period for the Card Czar to
 *   reconnect before the round is auto-resolved.
 *
 *   The `disconnectTimers` map is shared across modules (via the exported property) so
 *   that the lobby handler can cancel a pending timer when a player reconnects.
 *
 *   Error handling: Disconnect/timeout catch blocks log with `[handler_name]` prefixes
 *   including the game code and player identity for diagnosability.
 * @requires ../services/gameService
 * @requires ./lobby
 * @requires ./game
 * @requires ../db/connection
 */

const gameService = require('../services/gameService');
const lobbyHandlers = require('./lobby');
const gameHandlers = require('./game');
const pool = require('../db/connection');

/**
 * Map of player IDs to active disconnect timeout handles.
 *
 * When the Card Czar disconnects during a round, a 120-second timer is set.
 * If they reconnect before it fires, the lobby handler clears the timer. If
 * the timer fires, the round is auto-resolved by picking a random winner.
 *
 * @type {Map<number, NodeJS.Timeout>}
 */
const disconnectTimers = new Map();

/**
 * Set up all Socket.IO event listeners on the given server instance.
 *
 * For each new socket connection, this function:
 *   1. Registers lobby event handlers (join, settings, deck toggling).
 *   2. Registers gameplay event handlers (start, play cards, czar pick, play again).
 *   3. Attaches a `disconnect` handler that manages player departure gracefully.
 *
 * @param {import('socket.io').Server} io - The Socket.IO server instance.
 */
function setupSockets(io) {
  // Listen for new Socket.IO connections
  io.on('connection', (socket) => {
    console.log(`Socket connected: ${socket.id}`);

    // Register domain-specific handlers — each module attaches its own `socket.on` listeners
    lobbyHandlers(io, socket);
    gameHandlers(io, socket);

    /**
     * Socket.IO 'disconnect' event handler.
     *
     * When a player disconnects (browser closed, network drop, etc.) this handler:
     *   - Marks the player as disconnected in the database.
     *   - Notifies other players in the game room.
     *   - If fewer than 3 players remain connected, warns the room.
     *   - If the disconnected player is the Card Czar, starts a 120-second countdown
     *     before auto-resolving the round with a random winner.
     */
    socket.on('disconnect', async () => {
      console.log(`Socket disconnected: ${socket.id}`);
      try {
        // Look up which player owned this socket
        const player = await gameService.getPlayerBySocketId(socket.id);
        if (!player) return; // Socket was not associated with any player

        // Mark the player as disconnected but preserve their record for reconnection
        await gameService.disconnectPlayer(socket.id);

        // Notify all remaining players in the game room
        io.to(player.game_id).emit('player_disconnected', { playerName: player.name });

        const game = await gameService.getGame(player.game_id);
        // Only apply in-game disconnect logic if the game is actively being played
        if (!game || game.status !== 'playing') return;

        const connected = await gameService.getConnectedPlayers(player.game_id);

        // 3 is the minimum player count for a valid game — warn if we drop below
        if (connected.length < 3) {
          io.to(player.game_id).emit('error', { message: 'Waiting for players to reconnect... (need at least 3)' });
        }

        // Special handling when the Card Czar disconnects: start a 120-second
        // reconnection window. If the Czar does not return, auto-pick a winner
        // so the game does not stall indefinitely.
        if (game.card_czar_player_id === player.id) {
          const timer = setTimeout(async () => {
            // Clean up the timer reference
            disconnectTimers.delete(player.id);
            try {
              // Re-fetch game state — it may have changed during the 120-second wait
              const currentGame = await gameService.getGame(player.game_id);
              if (!currentGame || currentGame.status !== 'playing') return;

              // Verify the Czar is still disconnected and still assigned as Czar
              const czarPlayer = await gameService.getPlayerById(player.id);
              if (czarPlayer && !czarPlayer.is_connected && currentGame.card_czar_player_id === player.id) {
                // Fetch this round's submissions to pick a random winner from
                const submissions = await gameService.getRoundSubmissions(player.game_id, currentGame.current_round);
                if (submissions.length > 0) {
                  // Select a random submission as the winner — not ideal, but
                  // preferable to blocking the game indefinitely
                  const randomWinner = submissions[Math.floor(Math.random() * submissions.length)];
                  const result = await gameService.awardPoint(player.game_id, randomWinner.playerId);

                  // Build the scoreboard for the round_winner event
                  const allPlayers = await gameService.getPlayers(player.game_id);
                  const scoreboard = allPlayers.map(p => ({
                    id: p.id, name: p.name, score: p.score,
                    isHost: !!p.is_host, isConnected: !!p.is_connected
                  }));
                  const winner = await gameService.getPlayerById(randomWinner.playerId);

                  // Emit the round result to all players in the game room
                  io.to(player.game_id).emit('round_winner', {
                    winnerName: winner.name,
                    winnerPlayerId: randomWinner.playerId,
                    winningCards: randomWinner.cards,
                    allSubmissions: submissions,
                    scoreboard
                  });

                  if (result.gameOver) {
                    // The random winner reached max points — end the game
                    io.to(player.game_id).emit('game_over', { scoreboard });
                  } else {
                    // Start the next round after a 5-second delay to let players
                    // see the round results
                    const { startNewRound } = require('./game');
                    if (startNewRound) {
                      setTimeout(() => startNewRound(io, player.game_id), 5000); // 5-second delay between rounds
                    }
                  }
                }
              }
            } catch (err) {
              console.error(`[czar_disconnect_timeout] game=${player.game_id} czar=${player.id} (${player.name})`, err);
            }
          }, 120000); // 120 000 ms = 2-minute reconnection grace period

          disconnectTimers.set(player.id, timer);
        }
      } catch (err) {
        console.error(`[disconnect] socket=${socket.id}`, err);
      }
    });
  });
}

// Expose the disconnect timers map so the lobby handler can cancel timers on reconnect
setupSockets.disconnectTimers = disconnectTimers;
module.exports = setupSockets;
