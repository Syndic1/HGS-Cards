/**
 * @file CSV Import Service
 * @description Handles parsing and importing card decks from CSV files. Each CSV must
 *   contain at least the columns `card_type` ("black" or "white") and `text`. An optional
 *   `pick` column specifies how many white cards a black card requires (1-3); white cards
 *   always have a pick value of 1. Invalid rows are collected and returned as skipped rather
 *   than aborting the entire import, giving users clear feedback on what was rejected.
 * @requires csv-parse/sync
 * @requires ../db/connection
 */

const { parse } = require('csv-parse/sync');
const pool = require('../db/connection');

/**
 * Parse a CSV buffer and import valid cards into a new deck within a single database transaction.
 *
 * The function performs two passes:
 *   1. **Validation pass** — iterates every CSV row, partitioning them into `imported` (valid)
 *      and `skipped` (invalid with reasons). This avoids partial writes.
 *   2. **Persistence pass** — within a transaction, creates the deck row and inserts all valid
 *      cards. If any SQL error occurs the entire transaction is rolled back, preventing orphan
 *      decks or partial card sets.
 *
 * @param {Buffer} buffer - Raw file content of the uploaded CSV.
 * @param {string} deckName - Display name for the new deck.
 * @param {string} deckDescription - Optional description text for the deck.
 * @returns {Promise<{deckId: number, imported: number, skipped: Array<{row: number, reason: string}>}>}
 *   An object containing the newly created deck's ID, the count of successfully imported cards,
 *   and an array of skipped rows with human-readable reasons.
 * @throws {Error} If the CSV cannot be parsed, is empty, lacks required columns, or contains
 *   no valid cards after validation.
 */
async function parseAndImportCSV(buffer, deckName, deckDescription) {
  const content = buffer.toString('utf-8');
  let records;
  try {
    records = parse(content, {
      columns: true,         // Use the first row as column headers
      skip_empty_lines: true,
      trim: true
    });
  } catch (err) {
    // Wrap the low-level parse error with a user-friendly prefix
    throw new Error('Invalid CSV format: ' + err.message);
  }

  // An empty CSV (header-only or completely blank) is not useful
  if (records.length === 0) {
    throw new Error('CSV file is empty');
  }

  // ---------------------------------------------------------------------------
  // Validate that the required columns exist in the CSV header
  // ---------------------------------------------------------------------------
  const headers = Object.keys(records[0]);
  if (!headers.includes('card_type') || !headers.includes('text')) {
    throw new Error('CSV must have "card_type" and "text" columns');
  }

  /** @type {Array<{cardType: string, text: string, pick: number}>} Successfully validated cards */
  const imported = [];

  /** @type {Array<{row: number, reason: string}>} Rows that failed validation */
  const skipped = [];

  // ---------------------------------------------------------------------------
  // Validation pass — classify each row as imported or skipped
  // ---------------------------------------------------------------------------
  for (let i = 0; i < records.length; i++) {
    const row = records[i];
    // +2 because rows are 0-indexed and we also skip the header row,
    // so the first data row corresponds to spreadsheet row 2
    const rowNum = i + 2;
    const cardType = (row.card_type || '').toLowerCase().trim();
    const text = (row.text || '').trim();
    const pick = parseInt(row.pick, 10) || 1; // Default to 1 if pick is absent or NaN

    // Card type must be either "black" (prompt card) or "white" (response card)
    if (cardType !== 'black' && cardType !== 'white') {
      skipped.push({ row: rowNum, reason: `Invalid card_type "${row.card_type}"` });
      continue;
    }
    // Every card needs visible text
    if (!text) {
      skipped.push({ row: rowNum, reason: 'Empty text' });
      continue;
    }
    // Pick count is capped at 3 because the UI only supports selecting up to 3 white cards
    if (pick < 1 || pick > 3) {
      skipped.push({ row: rowNum, reason: `Invalid pick value "${row.pick}"` });
      continue;
    }

    // White cards always have a pick of 1; only black cards use the pick column
    imported.push({ cardType, text, pick: cardType === 'white' ? 1 : pick });
  }

  // If every row was invalid there is nothing to persist
  if (imported.length === 0) {
    throw new Error('No valid cards found in CSV');
  }

  // ---------------------------------------------------------------------------
  // Persistence pass — insert deck and cards inside a transaction
  // ---------------------------------------------------------------------------
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    // Create the deck row first so we have a deck_id for the card foreign keys
    const [deckResult] = await conn.execute(
      'INSERT INTO decks (name, description) VALUES (?, ?)',
      [deckName, deckDescription || null]
    );
    const deckId = deckResult.insertId;

    // Insert each validated card into the cards table linked to the new deck
    for (const card of imported) {
      await conn.execute(
        'INSERT INTO cards (deck_id, card_type, text, pick) VALUES (?, ?, ?, ?)',
        [deckId, card.cardType, card.text, card.pick]
      );
    }

    await conn.commit();
    return { deckId, imported: imported.length, skipped };
  } catch (err) {
    // Roll back to prevent a partially created deck
    await conn.rollback();
    throw err;
  } finally {
    // Always release the connection back to the pool, even on error
    conn.release();
  }
}

module.exports = { parseAndImportCSV };
