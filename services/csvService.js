const { parse } = require('csv-parse/sync');
const pool = require('../db/connection');

/** A problem with the uploaded file, worded for the person who uploaded it. */
class CsvError extends Error {}

/**
 * Import a deck from CSV. Columns: card_type (black|white), text, and optionally pick
 * (1-3, black cards only). Bad rows are skipped and reported; the deck and its cards are
 * written in one transaction.
 * @returns {Promise<{deckId: number, imported: number, skipped: Array<{row: number, reason: string}>}>}
 */
async function parseAndImportCSV(buffer, deckName, deckDescription) {
  let records;
  try {
    records = parse(buffer.toString('utf-8'), { columns: true, skip_empty_lines: true, trim: true, bom: true });
  } catch (err) {
    throw new CsvError('That file is not valid CSV: ' + err.message);
  }
  if (!records.length) throw new CsvError('The CSV has no rows');
  if (!('card_type' in records[0]) || !('text' in records[0])) {
    throw new CsvError('The CSV needs "card_type" and "text" columns');
  }

  const cards = [];
  const skipped = [];
  records.forEach((row, i) => {
    const rowNum = i + 2; // row 1 is the header
    const cardType = (row.card_type || '').toLowerCase();
    const pick = parseInt(row.pick, 10) || 1;
    if (cardType !== 'black' && cardType !== 'white') return skipped.push({ row: rowNum, reason: `Unknown card_type "${row.card_type}"` });
    if (!row.text) return skipped.push({ row: rowNum, reason: 'No text' });
    if (pick < 1 || pick > 3) return skipped.push({ row: rowNum, reason: `pick must be 1 to 3, not "${row.pick}"` });
    cards.push([cardType, row.text, cardType === 'white' ? 1 : pick]);
  });
  if (!cards.length) throw new CsvError('None of the rows in the CSV are usable cards');

  const deckId = await pool.tx(async (conn) => {
    const [deck] = await conn.execute('INSERT INTO decks (name, description) VALUES (?, ?)', [deckName, deckDescription || null]);
    for (const card of cards) {
      await conn.execute('INSERT INTO cards (deck_id, card_type, text, pick) VALUES (?, ?, ?, ?)', [deck.insertId, ...card]);
    }
    return deck.insertId;
  });
  return { deckId, imported: cards.length, skipped };
}

module.exports = { parseAndImportCSV, CsvError };
