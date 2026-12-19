/**
 * Drawing and holding cards. A game's decks behave like physical decks: a drawn card
 * goes to the discard pile and is not drawn again until its colour runs out, at which
 * point that colour's discards are shuffled back in.
 */
const pool = require('../db/connection');

const reshuffle = (conn, gameId, type) => conn.execute(
  `DELETE dp FROM discard_pile dp JOIN cards c ON c.id = dp.card_id
   WHERE dp.game_id = ? AND c.card_type = ?`, [gameId, type]);

/** Draw the round's black card and discard it. Null if the game's decks have none. */
async function drawBlackCard(gameId, conn) {
  const draw = () => conn.execute(
    `SELECT c.id, c.text, c.pick FROM cards c
     JOIN game_decks gd ON gd.deck_id = c.deck_id
     WHERE gd.game_id = ? AND c.card_type = 'black'
       AND c.id NOT IN (SELECT card_id FROM discard_pile WHERE game_id = ?)
     ORDER BY RAND() LIMIT 1`, [gameId, gameId]);

  let [rows] = await draw();
  if (!rows.length) {
    await reshuffle(conn, gameId, 'black');
    [rows] = await draw();
  }
  if (!rows.length) return null;
  await conn.execute('INSERT IGNORE INTO discard_pile (game_id, card_id) VALUES (?, ?)', [gameId, rows[0].id]);
  return rows[0];
}

/** Draw up to `count` white cards that are neither discarded nor in anyone's hand. */
async function drawWhiteCards(gameId, count, conn) {
  const draw = (n) => conn.query(
    `SELECT c.id FROM cards c
     JOIN game_decks gd ON gd.deck_id = c.deck_id
     WHERE gd.game_id = ? AND c.card_type = 'white'
       AND c.id NOT IN (SELECT card_id FROM discard_pile WHERE game_id = ?)
       AND c.id NOT IN (SELECT ph.card_id FROM player_hand ph JOIN players p ON p.id = ph.player_id WHERE p.game_id = ?)
     ORDER BY RAND() LIMIT ?`, [gameId, gameId, gameId, n]);

  let [rows] = await draw(count);
  if (rows.length < count) {
    await reshuffle(conn, gameId, 'white');
    const [more] = await draw(count - rows.length);
    const seen = new Set(rows.map(r => r.id));
    rows = rows.concat(more.filter(r => !seen.has(r.id)));
  }
  return rows;
}

/** Top a player's hand up to `target` white cards. */
async function fillPlayerHand(playerId, gameId, target, conn) {
  const [[{ held }]] = await conn.execute('SELECT COUNT(*) AS held FROM player_hand WHERE player_id = ?', [playerId]);
  if (held >= target) return;
  for (const card of await drawWhiteCards(gameId, target - held, conn)) {
    await conn.execute('INSERT IGNORE INTO player_hand (player_id, card_id) VALUES (?, ?)', [playerId, card.id]);
  }
}

/** A player's hand, in the order the cards were dealt (stable between refreshes). */
async function getPlayerHand(playerId) {
  const [rows] = await pool.execute(
    `SELECT c.id, c.text, d.name AS deck FROM player_hand ph
     JOIN cards c ON c.id = ph.card_id JOIN decks d ON d.id = c.deck_id
     WHERE ph.player_id = ? ORDER BY ph.id`, [playerId]);
  return rows;
}

async function getCard(cardId) {
  const [rows] = await pool.execute(
    'SELECT c.id, c.text, c.pick, d.name AS deck FROM cards c JOIN decks d ON d.id = c.deck_id WHERE c.id = ?', [cardId]);
  return rows[0] || null;
}

module.exports = { drawBlackCard, fillPlayerHand, getPlayerHand, getCard };
