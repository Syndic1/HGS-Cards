#!/usr/bin/env node
/**
 * Import json-against-humanity packs directly into the DB.
 * Each pack in the JSON becomes its own deck.
 *
 * Usage:
 *   node scripts/import-json.js <path-to-full.json> [--official-only]
 *
 * Download:
 *   curl -O https://raw.githubusercontent.com/crhallberg/json-against-humanity/latest/full.json
 *
 * Flags:
 *   --official-only   Only import packs marked "official": true
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const pool = require('../db/connection');

async function main() {
  const args = process.argv.slice(2);
  const jsonPath = args.find(a => !a.startsWith('--'));
  const officialOnly = args.includes('--official-only');

  if (!jsonPath) {
    console.error('Usage: node scripts/import-json.js <path-to-full.json> [--official-only]');
    process.exit(1);
  }

  const fullPath = path.resolve(jsonPath);
  if (!fs.existsSync(fullPath)) {
    console.error(`File not found: ${fullPath}`);
    process.exit(1);
  }

  let packs;
  try {
    packs = JSON.parse(fs.readFileSync(fullPath, 'utf-8'));
  } catch (err) {
    console.error('Failed to parse JSON:', err.message);
    process.exit(1);
  }

  if (!Array.isArray(packs)) {
    console.error('Expected full.json format: an array of pack objects.');
    console.error('Use: curl -O https://raw.githubusercontent.com/crhallberg/json-against-humanity/latest/full.json');
    process.exit(1);
  }

  if (officialOnly) {
    packs = packs.filter(p => p.official === true);
    console.log(`--official-only: ${packs.length} official packs found`);
  }

  console.log(`Found ${packs.length} packs to import\n`);

  let totalImported = 0;
  let totalSkipped = 0;
  let packsImported = 0;
  let packsSkipped = 0;

  for (const pack of packs) {
    const name = (pack.name || 'Unnamed Pack').trim();
    const description = pack.description || null;
    const whites = (pack.white || []).map(normaliseWhite).filter(Boolean);
    const blacks = (pack.black || []).map(normaliseBlack).filter(Boolean);

    if (whites.length === 0 && blacks.length === 0) {
      console.log(`  SKIP (empty): ${name}`);
      packsSkipped++;
      continue;
    }

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const [deckResult] = await conn.execute(
        'INSERT INTO decks (name, description) VALUES (?, ?)',
        [name, description]
      );
      const deckId = deckResult.insertId;

      let wCount = 0, bCount = 0;

      for (const text of whites) {
        await conn.execute(
          'INSERT INTO cards (deck_id, card_type, text, pick) VALUES (?, ?, ?, ?)',
          [deckId, 'white', text, 1]
        );
        wCount++;
      }

      for (const { text, pick } of blacks) {
        await conn.execute(
          'INSERT INTO cards (deck_id, card_type, text, pick) VALUES (?, ?, ?, ?)',
          [deckId, 'black', text, pick]
        );
        bCount++;
      }

      await conn.commit();
      console.log(`  OK: ${name} (${wCount}W / ${bCount}B)`);
      totalImported += wCount + bCount;
      packsImported++;

    } catch (err) {
      await conn.rollback();
      if (err.code === 'ER_DUP_ENTRY') {
        console.log(`  SKIP (already exists): ${name}`);
      } else {
        console.log(`  FAIL: ${name} — ${err.message}`);
      }
      packsSkipped++;
    } finally {
      conn.release();
    }
  }

  console.log(`\n=============================`);
  console.log(`Packs imported:  ${packsImported}`);
  console.log(`Packs skipped:   ${packsSkipped}`);
  console.log(`Cards imported:  ${totalImported}`);
  console.log(`=============================`);

  await pool.end();
}

function normaliseWhite(entry) {
  if (typeof entry === 'string') return entry.trim() || null;
  if (entry && typeof entry.text === 'string') return entry.text.trim() || null;
  return null;
}

function normaliseBlack(entry) {
  if (typeof entry === 'string') return { text: entry.trim(), pick: 1 };
  if (entry && typeof entry.text === 'string') {
    const pick = parseInt(entry.pick, 10) || 1;
    return { text: entry.text.trim(), pick: Math.min(Math.max(pick, 1), 3) };
  }
  return null;
}

main().catch(err => {
  console.error('Unexpected error:', err);
  process.exit(1);
});
