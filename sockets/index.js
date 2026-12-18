/**
 * The real-time layer. Clients send a handful of intents (join_game, update_settings,
 * toggle_deck, start_game, play_cards, czar_pick_winner, play_again); after anything changes,
 * every connected player is sent one `state` event holding their whole view of the game.
 * There are no incremental events to fall out of step with, so a reconnect is just a join.
 *
 * Who a socket is, and which game it is in, always comes from the players table, never from
 * what the client sends.
 */
const gameService = require('../services/gameService');
const { UserError } = gameService;

const ROUND_MS = 90_000;      // time to play white cards
const RESULT_MS = 8_000;      // pause on the result before the next round
const CZAR_GRACE_MS = 60_000; // an absent Czar gets this long before a winner is drawn at random
const HOST_GRACE_MS = 10_000; // a host who drops gets this long to return before the role moves on
const SETTLE_MS = 5_000;      // after a restart, time for everyone to reconnect before the round moves on
const POINT_OPTIONS = [5, 7, 10, 15];

/**
 * The timers of each game's current round, by game code: { round, phase, deadline, timer, czarTimer }.
 * The phase itself is stored on the game; the copy here is what the timers and handlers check
 * without a query, and it is rebuilt from the game after a restart (see join_game).
 */
const rounds = new Map();
/** The browser key each player last joined with, by player id (see join_game). */
const keys = new Map();

module.exports = function setupSockets(io) {
  const logErr = (where) => (err) => console.error(`[${where}]`, err);
  /** setTimeout for async work: a rejection is logged instead of taking the process down. */
  const later = (ms, where, fn) => setTimeout(() => Promise.resolve().then(fn).catch(logErr(where)), ms);
  const starting = new Set(); // games whose first round is being dealt, against a double "start"

  async function broadcast(code) {
    const live = rounds.get(code);
    const snapshot = await gameService.getState(code, live && live.deadline);
    if (!snapshot) return;
    await Promise.all(snapshot.players
      .filter(p => p.is_connected && p.socket_id)
      .map(async (p) => io.to(p.socket_id).emit('state', await gameService.stateFor(snapshot, p.id))));
  }

  function setRound(code, live) {
    const old = rounds.get(code);
    if (old) {
      clearTimeout(old.timer);
      clearTimeout(old.czarTimer);
    }
    if (live) rounds.set(code, live);
    else rounds.delete(code);
  }

  function armPlayTimer(code, live) {
    clearTimeout(live.timer);
    live.deadline = Date.now() + ROUND_MS;
    live.timer = later(ROUND_MS, 'round_timer', () => reveal(code, true).then(() => broadcast(code)));
  }

  async function startRound(code) {
    setRound(code, null);
    const round = await gameService.startRound(code);
    if (!round) return false;
    const live = { round, phase: 'play' };
    setRound(code, live);
    armPlayTimer(code, live);
    await broadcast(code);
    return true;
  }

  /**
   * Move from playing to judging once every connected player has played, or when the clock
   * runs out. Anyone who has not played by then sits the round out, as at a real table.
   * If nobody has played at all there is nothing to judge, so the clock runs again.
   */
  async function reveal(code, timedOut = false) {
    const live = rounds.get(code);
    const game = await gameService.getGame(code);
    if (!game) return setRound(code, null);
    if (!live || live.phase !== 'play' || game.status !== 'playing' || live.round !== game.current_round) return;
    const { waiting, submitted } = await gameService.roundProgress(game);
    if (rounds.get(code) !== live || live.phase !== 'play') return;
    if (!submitted) {
      if (timedOut) armPlayTimer(code, live);
      return;
    }
    if (waiting && !timedOut) return;
    clearTimeout(live.timer);
    live.phase = 'judge';
    await gameService.startJudging(code);
    armCzarTimer(code, live);
  }

  /** If the Czar is still offline when this fires, draw the winner at random so the game moves on. */
  function armCzarTimer(code, live) {
    clearTimeout(live.czarTimer);
    live.czarTimer = later(CZAR_GRACE_MS, 'czar_timer', async () => {
      const game = await gameService.getGame(code);
      if (!game || rounds.get(code) !== live || live.phase !== 'judge') return;
      const czar = await gameService.getPlayerById(game.card_czar_player_id);
      if (czar && czar.is_connected) return;
      const subs = await gameService.getRoundSubmissions(code, live.round);
      if (subs.length) await finishRound(code, live, subs[Math.floor(Math.random() * subs.length)].playerId);
    });
  }

  async function finishRound(code, live, winnerId) {
    if (live.phase !== 'judge') return; // set below before any await, so a second pick cannot score twice
    live.phase = 'result';
    clearTimeout(live.czarTimer);
    const gameOver = await gameService.awardPoint(code, winnerId);
    await broadcast(code);
    if (!gameOver) scheduleNextRound(code, live);
  }

  function scheduleNextRound(code, live) {
    live.timer = later(RESULT_MS, 'next_round', async () => {
      if (!(await startRound(code))) {
        io.to(code).emit('game_error', { message: 'The next round could not start: nobody is connected, or the decks have no black cards.' });
      }
    });
  }

  io.on('connection', (socket) => {
    const on = (event, fn) => socket.on(event, async (data) => {
      try {
        await fn(data || {});
      } catch (err) {
        const expected = err instanceof UserError;
        if (!expected) console.error(`[${event}] socket=${socket.id}`, err);
        socket.emit('game_error', { message: expected ? err.message : 'That did not work. Try again.', event });
      }
    });

    /** The player and game this socket belongs to. */
    const me = async () => {
      const player = await gameService.getPlayerBySocketId(socket.id);
      const game = player && await gameService.getGame(player.game_id);
      if (!game) throw new UserError('Your place in the game was lost. Refresh the page to rejoin.');
      return { player, game };
    };

    const asHost = async (status, what) => {
      const ctx = await me();
      if (!ctx.player.is_host) throw new UserError(`Only the host can ${what}`);
      if (ctx.game.status !== status) throw new UserError(`You can't ${what} right now`);
      return ctx;
    };

    /**
     * Join, or rejoin under the same name. Players are identified by name within a game, so
     * that a refresh, a dropped connection or a change of device all get the same seat back.
     * `key` is a random value kept by the browser: while a name's holder is online, only the
     * browser that holds their key can take the seat over.
     */
    on('join_game', async ({ gameCode, playerName, key }) => {
      const code = String(gameCode || '').trim().toUpperCase();
      const name = String(playerName || '').trim().slice(0, 20);
      if (!code || !name) throw new UserError('Enter your name to join');
      const game = await gameService.getGame(code);
      if (!game) throw new UserError('There is no game with that code');

      let player = await gameService.getPlayerByName(code, name);
      if (player) {
        const online = player.socket_id !== socket.id && io.sockets.sockets.has(player.socket_id);
        if (online && keys.get(player.id) !== key) throw new UserError('Someone in this game is already using that name');
        await gameService.updatePlayerSocket(player.id, socket.id);
      } else {
        player = { id: await gameService.addPlayer(game, name, socket.id) };
      }
      keys.set(player.id, key);
      socket.join(code);
      socket.emit('joined', { playerId: player.id, playerName: name });

      const live = rounds.get(code);
      if (game.status === 'playing' && (!live || live.round !== game.current_round)) {
        // The server restarted mid-round: pick the round up in the phase the game records, with fresh timers.
        const restored = { round: game.current_round, phase: game.round_phase || 'play' };
        setRound(code, restored);
        if (restored.phase === 'play') {
          armPlayTimer(code, restored);
          later(SETTLE_MS, 'restore', () => reveal(code).then(() => broadcast(code)));
        } else if (restored.phase === 'judge') {
          armCzarTimer(code, restored);
        } else {
          scheduleNextRound(code, restored);
        }
      }
      await broadcast(code);
    });

    on('update_settings', async ({ maxPoints }) => {
      const { game } = await asHost('lobby', 'change the settings');
      if (!POINT_OPTIONS.includes(maxPoints)) throw new UserError('Pick one of the listed point targets');
      await gameService.setMaxPoints(game.id, maxPoints);
      await broadcast(game.id);
    });

    on('toggle_deck', async ({ deckId, enabled }) => {
      const { game } = await asHost('lobby', 'change the decks');
      if (!Number.isInteger(deckId)) throw new UserError('That deck no longer exists');
      await gameService.toggleDeck(game.id, deckId, !!enabled);
      await broadcast(game.id);
    });

    on('start_game', async () => {
      const { game } = await asHost('lobby', 'start the game');
      const players = await gameService.getPlayers(game.id);
      if (players.filter(p => p.is_connected).length < 3) throw new UserError('You need at least 3 players to start');
      if (starting.has(game.id)) return;
      starting.add(game.id);
      try {
        if (!(await startRound(game.id))) throw new UserError('The chosen decks have no black cards. Add another deck.');
        await gameService.incrementDeckPlayCounts(game.id);
      } finally {
        starting.delete(game.id);
      }
    });

    on('play_cards', async ({ cardIds }) => {
      const { player, game } = await me();
      const live = rounds.get(game.id);
      if (game.status !== 'playing' || !live || live.phase !== 'play') throw new UserError('Too late: this round is already being judged');
      if (player.id === game.card_czar_player_id) throw new UserError('The Card Czar does not play a card');
      await gameService.submitCards(game, player.id, cardIds);
      await reveal(game.id);
      await broadcast(game.id);
    });

    /** The Czar names the winning play by any one of its cards; clients never learn who played what. */
    on('czar_pick_winner', async ({ cardId }) => {
      const { player, game } = await me();
      const live = rounds.get(game.id);
      if (game.status !== 'playing' || !live || live.phase !== 'judge') throw new UserError('There is nothing to judge yet');
      if (player.id !== game.card_czar_player_id) throw new UserError('Only the Card Czar picks the winner');
      const subs = await gameService.getRoundSubmissions(game.id, game.current_round);
      const winner = subs.find(s => s.cards.some(c => c.id === cardId));
      if (!winner) throw new UserError('That card was not played this round');
      await finishRound(game.id, live, winner.playerId);
    });

    on('play_again', async () => {
      const { game } = await asHost('finished', 'start a new game');
      setRound(game.id, null);
      await gameService.resetGame(game.id);
      await broadcast(game.id);
    });

    socket.on('disconnect', async () => {
      try {
        const player = await gameService.getPlayerBySocketId(socket.id);
        if (!player) return; // never joined, or the seat has already moved to a newer socket
        const code = player.game_id;
        await gameService.disconnectPlayer(socket.id);

        await reveal(code); // they may have been the last one everybody was waiting for
        const game = await gameService.getGame(code);
        const live = rounds.get(code);
        if (game && live && live.phase === 'judge' && game.card_czar_player_id === player.id) armCzarTimer(code, live);
        await broadcast(code);

        if (player.is_host) {
          later(HOST_GRACE_MS, 'reassign_host', async () => {
            if (await gameService.reassignHost(code)) await broadcast(code);
          });
        }
      } catch (err) {
        console.error(`[disconnect] socket=${socket.id}`, err);
      }
    });
  });
};
