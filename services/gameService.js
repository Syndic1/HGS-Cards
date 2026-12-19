/**
 * Game rules and storage. A game is a 6-character code that moves lobby -> playing -> finished.
 * Each round one player is the Card Czar, a black card is drawn, everyone else plays white
 * cards from a hand of ten, and the Czar picks the winner, who scores a point.
 */
const pool = require('../db/connection');
const cardService = require('./cardService');

const HAND_SIZE = 10;

/** An error whose message is meant for the player; anything else is logged and shown as a generic failure. */
class UserError extends Error {}

function generateGameCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I: they get misread
  let code = '';
  for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
}

async function createGame(deckIds) {
  const ids = new Set((Array.isArray(deckIds) ? deckIds : []).filter(Number.isInteger));
  const [defaults] = await pool.execute('SELECT id FROM decks WHERE is_default = TRUE');
  for (const d of defaults) ids.add(d.id);
  if (!ids.size) throw new UserError('Choose at least one deck');

  let code;
  for (let attempt = 0; attempt < 10; attempt++) {
    code = generateGameCode();
    const [taken] = await pool.execute('SELECT id FROM games WHERE id = ?', [code]);
    if (!taken.length) break;
  }
  return pool.tx(async (conn) => {
    await conn.execute('INSERT INTO games (id) VALUES (?)', [code]);
    for (const id of ids) await conn.execute('INSERT INTO game_decks (game_id, deck_id) VALUES (?, ?)', [code, id]);
    return code;
  });
}

async function getGame(gameId) {
  const [rows] = await pool.execute('SELECT * FROM games WHERE id = ?', [gameId]);
  return rows[0] || null;
}

/** Players in seat order (the order they joined), which is the order the Czar rotates in. */
async function getPlayers(gameId) {
  const [rows] = await pool.execute('SELECT * FROM players WHERE game_id = ? ORDER BY id', [gameId]);
  return rows;
}

async function getPlayerBySocketId(socketId) {
  const [rows] = await pool.execute('SELECT * FROM players WHERE socket_id = ?', [socketId]);
  return rows[0] || null;
}

async function getPlayerById(playerId) {
  const [rows] = await pool.execute('SELECT * FROM players WHERE id = ?', [playerId]);
  return rows[0] || null;
}

async function getPlayerByName(gameId, name) {
  const [rows] = await pool.execute('SELECT * FROM players WHERE game_id = ? AND name = ?', [gameId, name]);
  return rows[0] || null;
}

/** Add a player; the first one in is the host. Anyone joining mid-game is dealt in straight away. */
async function addPlayer(game, name, socketId) {
  return pool.tx(async (conn) => {
    const [[{ n }]] = await conn.execute('SELECT COUNT(*) AS n FROM players WHERE game_id = ?', [game.id]);
    const [result] = await conn.execute(
      'INSERT INTO players (game_id, name, socket_id, is_host) VALUES (?, ?, ?, ?)',
      [game.id, name, socketId, n === 0]);
    if (game.status === 'playing') await cardService.fillPlayerHand(result.insertId, game.id, HAND_SIZE, conn);
    return result.insertId;
  });
}

const updatePlayerSocket = (playerId, socketId) =>
  pool.execute('UPDATE players SET socket_id = ?, is_connected = TRUE WHERE id = ?', [socketId, playerId]);

const disconnectPlayer = (socketId) =>
  pool.execute('UPDATE players SET is_connected = FALSE WHERE socket_id = ?', [socketId]);

/** After a restart no socket survives, whatever the table says. */
const disconnectEveryone = () => pool.execute('UPDATE players SET is_connected = FALSE');

/** If the host is offline, hand the role to the next connected player. True if it moved. */
async function reassignHost(gameId) {
  const players = await getPlayers(gameId);
  const host = players.find(p => p.is_host);
  const next = players.find(p => p.is_connected);
  if (!next || (host && host.is_connected)) return false;
  await pool.execute('UPDATE players SET is_host = (id = ?) WHERE game_id = ?', [next.id, gameId]);
  return true;
}

async function setMaxPoints(gameId, maxPoints) {
  await pool.execute('UPDATE games SET max_points = ? WHERE id = ?', [maxPoints, gameId]);
}

async function toggleDeck(gameId, deckId, enabled) {
  const [decks] = await pool.execute('SELECT is_default FROM decks WHERE id = ?', [deckId]);
  if (!decks.length) throw new UserError('That deck no longer exists');
  if (enabled) {
    await pool.execute('INSERT IGNORE INTO game_decks (game_id, deck_id) VALUES (?, ?)', [gameId, deckId]);
  } else {
    if (decks[0].is_default) throw new UserError('The default deck is always included');
    await pool.execute('DELETE FROM game_decks WHERE game_id = ? AND deck_id = ?', [gameId, deckId]);
  }
}

async function getGameDeckIds(gameId) {
  const [rows] = await pool.execute('SELECT deck_id FROM game_decks WHERE game_id = ?', [gameId]);
  return rows.map(r => r.deck_id);
}

const incrementDeckPlayCounts = (gameId) => pool.execute(
  'UPDATE decks SET times_played = times_played + 1 WHERE id IN (SELECT deck_id FROM game_decks WHERE game_id = ?)',
  [gameId]);

/**
 * Begin the next round: pass the Czar to the next connected player in seat order, draw a
 * black card and top every hand up to ten. On a Pick 3 everyone but the Czar draws two
 * extra first, as the printed rules say. Returns the round number, or null if it cannot
 * start (nobody connected, or the game's decks have no black cards).
 */
async function startRound(gameId) {
  return pool.tx(async (conn) => {
    const [[game]] = await conn.execute('SELECT * FROM games WHERE id = ?', [gameId]);
    const [players] = await conn.execute('SELECT * FROM players WHERE game_id = ? ORDER BY id', [gameId]);
    const seats = players.filter(p => p.is_connected);
    if (!game || !seats.length) return null;
    const czar = seats.find(p => p.id > (game.card_czar_player_id || 0)) || seats[0];

    const blackCard = await cardService.drawBlackCard(gameId, conn);
    if (!blackCard) return null;

    await conn.execute(
      `UPDATE games SET status = 'playing', current_round = current_round + 1, round_phase = 'play',
         round_winner_id = NULL, card_czar_player_id = ?, current_black_card_id = ? WHERE id = ?`,
      [czar.id, blackCard.id, gameId]);
    for (const p of players) {
      const extra = blackCard.pick === 3 && p.id !== czar.id ? 2 : 0;
      await cardService.fillPlayerHand(p.id, gameId, HAND_SIZE + extra, conn);
    }
    return game.current_round + 1;
  });
}

/** Play white cards for the current round, in the order given. Everything is checked here. */
async function submitCards(game, playerId, cardIds) {
  return pool.tx(async (conn) => {
    const [[black]] = await conn.execute('SELECT pick FROM cards WHERE id = ?', [game.current_black_card_id]);
    const pick = (black && black.pick) || 1;
    if (!Array.isArray(cardIds) || cardIds.length !== pick || new Set(cardIds).size !== pick) {
      throw new UserError(`Play exactly ${pick} card${pick > 1 ? 's' : ''}`);
    }
    const [played] = await conn.execute(
      'SELECT id FROM round_submissions WHERE game_id = ? AND round_number = ? AND player_id = ? LIMIT 1',
      [game.id, game.current_round, playerId]);
    if (played.length) throw new UserError('You have already played this round');

    const [hand] = await conn.execute('SELECT card_id FROM player_hand WHERE player_id = ?', [playerId]);
    const held = new Set(hand.map(h => h.card_id));
    if (!cardIds.every(id => held.has(id))) throw new UserError('That card is not in your hand');

    for (let i = 0; i < cardIds.length; i++) {
      await conn.execute(
        'INSERT INTO round_submissions (game_id, round_number, player_id, card_id, play_order) VALUES (?, ?, ?, ?, ?)',
        [game.id, game.current_round, playerId, cardIds[i], i + 1]);
      await conn.execute('DELETE FROM player_hand WHERE player_id = ? AND card_id = ?', [playerId, cardIds[i]]);
      await conn.execute('INSERT IGNORE INTO discard_pile (game_id, card_id) VALUES (?, ?)', [game.id, cardIds[i]]);
    }
  });
}

/** The round's plays as [{ playerId, playerName, cards: [{ id, text, deck }] }], cards in play order. */
async function getRoundSubmissions(gameId, roundNumber) {
  const [rows] = await pool.execute(
    `SELECT rs.player_id, rs.card_id, c.text, p.name, d.name AS deck
     FROM round_submissions rs
     JOIN cards c ON c.id = rs.card_id
     JOIN decks d ON d.id = c.deck_id
     JOIN players p ON p.id = rs.player_id
     WHERE rs.game_id = ? AND rs.round_number = ?
     ORDER BY rs.player_id, rs.play_order`, [gameId, roundNumber]);
  const byPlayer = new Map();
  for (const row of rows) {
    if (!byPlayer.has(row.player_id)) byPlayer.set(row.player_id, { playerId: row.player_id, playerName: row.name, cards: [] });
    byPlayer.get(row.player_id).cards.push({ id: row.card_id, text: row.text, deck: row.deck });
  }
  return [...byPlayer.values()];
}

/** How the play phase stands: connected players still to play, and plays made so far. */
async function roundProgress(game) {
  const [players, subs] = await Promise.all([getPlayers(game.id), getRoundSubmissions(game.id, game.current_round)]);
  const played = new Set(subs.map(s => s.playerId));
  const waiting = players.filter(p => p.is_connected && p.id !== game.card_czar_player_id && !played.has(p.id)).length;
  return { waiting, submitted: subs.length };
}

/** The round moves from playing to judging. */
const startJudging = (gameId) => pool.execute("UPDATE games SET round_phase = 'judge' WHERE id = ?", [gameId]);

/**
 * End the round: its winner scores a point and the round is marked as decided, in one
 * transaction, so that no restart can leave a point given for a round still open to judging.
 * The game finishes when the winner reaches the target. Returns whether it did.
 */
async function awardPoint(gameId, playerId) {
  return pool.tx(async (conn) => {
    await conn.execute('UPDATE players SET score = score + 1 WHERE id = ? AND game_id = ?', [playerId, gameId]);
    const [[row]] = await conn.execute(
      'SELECT p.score >= g.max_points AS won FROM players p JOIN games g ON g.id = p.game_id WHERE p.id = ?', [playerId]);
    const gameOver = !!(row && row.won);
    await conn.execute(
      "UPDATE games SET round_phase = 'result', round_winner_id = ?, status = ? WHERE id = ?",
      [playerId, gameOver ? 'finished' : 'playing', gameId]);
    return gameOver;
  });
}

/** Back to the lobby with the same players: scores, hands, plays and discards cleared. */
async function resetGame(gameId) {
  await pool.tx(async (conn) => {
    await conn.execute(
      `UPDATE games SET status = 'lobby', current_round = 0, current_black_card_id = NULL, card_czar_player_id = NULL,
         round_phase = NULL, round_winner_id = NULL WHERE id = ?`,
      [gameId]);
    await conn.execute('UPDATE players SET score = 0 WHERE game_id = ?', [gameId]);
    await conn.execute('DELETE FROM player_hand WHERE player_id IN (SELECT id FROM players WHERE game_id = ?)', [gameId]);
    await conn.execute('DELETE FROM round_submissions WHERE game_id = ?', [gameId]);
    await conn.execute('DELETE FROM discard_pile WHERE game_id = ?', [gameId]);
  });
}

/**
 * Everything the clients are shown, minus the per-player parts (see stateFor). `deadline` is
 * when the socket layer's play clock runs out; the rest is the database.
 * While the Czar is judging, plays go out without names, ordered by card id so that the order
 * says nothing about who played what and is the same on every screen.
 */
async function getState(gameId, deadline) {
  const game = await getGame(gameId);
  if (!game) return null;
  const [players, deckIds] = await Promise.all([getPlayers(gameId), getGameDeckIds(gameId)]);
  const state = {
    code: game.id,
    status: game.status,
    round: game.current_round,
    maxPoints: game.max_points,
    deckIds,
    players: players.map(p => ({
      id: p.id, name: p.name, score: p.score,
      isHost: !!p.is_host, isConnected: !!p.is_connected, hasPlayed: false
    }))
  };
  let subs = [];
  if (game.status !== 'lobby' && game.current_black_card_id) {
    subs = await getRoundSubmissions(gameId, game.current_round);
    const played = new Set(subs.map(s => s.playerId));
    for (const p of state.players) p.hasPlayed = played.has(p.id);
    state.czarId = game.card_czar_player_id;
    state.blackCard = await cardService.getCard(game.current_black_card_id);
    state.phase = game.round_phase || 'play';
    if (state.phase === 'play') {
      state.msLeft = Math.max(0, (deadline || 0) - Date.now());
    } else if (state.phase === 'judge') {
      state.submissions = subs.map(s => ({ cards: s.cards })).sort((a, b) => a.cards[0].id - b.cards[0].id);
    } else {
      state.submissions = subs;
      state.winnerId = game.round_winner_id;
    }
  }
  return { state, players, subs };
}

/** One player's view of a getState() snapshot: adds who they are, their hand and their own play. */
async function stateFor(snapshot, playerId) {
  const { state, subs } = snapshot;
  const mine = subs.find(s => s.playerId === playerId);
  return {
    ...state,
    you: playerId,
    hand: state.status === 'playing' ? await cardService.getPlayerHand(playerId) : [],
    yourPlay: mine ? mine.cards : null
  };
}

/** Delete games nobody is connected to that have not changed for 30 minutes. */
async function cleanupAbandonedGames() {
  try {
    const [stale] = await pool.execute(
      `SELECT g.id FROM games g
       WHERE g.updated_at < NOW() - INTERVAL 30 MINUTE
         AND NOT EXISTS (SELECT 1 FROM players p WHERE p.game_id = g.id AND p.is_connected = TRUE)`);
    for (const { id } of stale) {
      await pool.tx(async (conn) => {
        // games points at its Czar and players point at their game; break the loop before the cascade
        await conn.execute('UPDATE games SET card_czar_player_id = NULL, current_black_card_id = NULL WHERE id = ?', [id]);
        await conn.execute('DELETE FROM games WHERE id = ?', [id]);
      }).catch(err => console.error(`[cleanup] game ${id}:`, err.message));
    }
    if (stale.length) console.log(`[cleanup] removed ${stale.length} abandoned game(s)`);
  } catch (err) {
    console.error('[cleanup]', err.message);
  }
}

module.exports = {
  UserError, createGame, getGame, getPlayers, getPlayerBySocketId, getPlayerById, getPlayerByName,
  addPlayer, updatePlayerSocket, disconnectPlayer, disconnectEveryone, reassignHost,
  setMaxPoints, toggleDeck, incrementDeckPlayCounts, startRound, submitCards,
  getRoundSubmissions, roundProgress, startJudging, awardPoint, resetGame, getState, stateFor, cleanupAbandonedGames
};
