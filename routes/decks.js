/**
 * @file Deck Management Routes
 * @description Express router handling REST API endpoints for card deck operations:
 *   listing all decks with card counts, uploading new decks via CSV, and deleting
 *   custom decks. The default deck is protected from deletion to ensure every game
 *   has a baseline set of cards.
 * @requires express
 * @requires multer
 * @requires path
 * @requires ../db/connection
 * @requires ../services/csvService
 */

const express = require('express');
const multer = require('multer');
const path = require('path');
const pool = require('../db/connection');
const csvService = require('../services/csvService');

const router = express.Router();

/**
 * Multer configuration for CSV file uploads.
 *
 * Uploaded files are stored temporarily in the `uploads/` directory and cleaned up
 * after processing (whether successful or not). Constraints:
 *   - Maximum file size: 5 MB (5 * 1024 * 1024 bytes)
 *   - Only CSV files are accepted (checked by MIME type and file extension)
 */
const upload = multer({
  dest: path.join(__dirname, '..', 'uploads'),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB limit to prevent abuse
  fileFilter: (req, file, cb) => {
    // Accept the file if its MIME type is text/csv or its extension is .csv,
    // because some browsers report CSV files with different MIME types
    if (file.mimetype === 'text/csv' || file.originalname.endsWith('.csv')) {
      cb(null, true);
    } else {
      cb(new Error('Only CSV files are allowed'));
    }
  }
});

/**
 * GET /api/decks
 *
 * List all available decks with their white and black card counts.
 * Results are ordered with the default deck first, then by popularity
 * (times played descending), then alphabetically by name.
 *
 * @returns {Array<Object>} JSON array of deck objects, each augmented with
 *   `white_count` and `black_count` fields.
 */
router.get('/', async (req, res) => {
  try {
    // Aggregate card counts per deck using conditional counting.
    // LEFT JOIN ensures decks with zero cards still appear in results.
    // ORDER BY places the default deck first, then sorts by popularity and name.
    const [decks] = await pool.execute(`
      SELECT d.*,
        COUNT(CASE WHEN c.card_type = 'white' THEN 1 END) as white_count,
        COUNT(CASE WHEN c.card_type = 'black' THEN 1 END) as black_count
      FROM decks d
      LEFT JOIN cards c ON c.deck_id = d.id
      GROUP BY d.id
      ORDER BY d.is_default DESC, d.times_played DESC, d.name ASC
    `);
    res.json(decks);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/decks/upload
 *
 * Upload a CSV file to create a new card deck. The CSV must contain columns
 * `card_type` and `text`; an optional `pick` column sets how many white cards
 * a black card requires.
 *
 * @param {File} req.file - The uploaded CSV file (multipart form field "file").
 * @param {string} req.body.name - The display name for the new deck (required).
 * @param {string} [req.body.description] - Optional description text.
 * @returns {Object} JSON with a success message, the new deck ID, count of imported
 *   cards, and an array of skipped rows.
 * @throws {400} If no file is uploaded, the deck name is missing, or the CSV is invalid.
 * @throws {409} If the deck name already exists (duplicate entry).
 */
router.post('/upload', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }
    if (!req.body.name || !req.body.name.trim()) {
      return res.status(400).json({ error: 'Deck name is required' });
    }

    // Read the temporary file into a buffer for CSV parsing
    const fs = require('fs');
    const buffer = fs.readFileSync(req.file.path);

    const result = await csvService.parseAndImportCSV(
      buffer,
      req.body.name.trim(),
      req.body.description || ''
    );

    // Remove the temporary upload file now that import is complete
    fs.unlinkSync(req.file.path);

    res.json({
      message: `Deck "${req.body.name}" created successfully`,
      deckId: result.deckId,
      imported: result.imported,
      skipped: result.skipped
    });
  } catch (err) {
    // Always clean up the temporary file, even if import failed
    if (req.file) {
      const fs = require('fs');
      try { fs.unlinkSync(req.file.path); } catch (e) { /* ignore cleanup errors */ }
    }
    // Use 409 Conflict for duplicate deck names, 400 Bad Request for everything else
    const status = err.message.includes('Duplicate entry') ? 409 : 400;
    res.status(status).json({ error: err.message });
  }
});

/**
 * DELETE /api/decks/:id
 *
 * Delete a custom card deck by its ID. The default deck cannot be deleted because
 * it serves as the guaranteed baseline for all games.
 *
 * @param {string} req.params.id - The deck ID to delete.
 * @returns {Object} JSON with a success message.
 * @throws {404} If the deck does not exist.
 * @throws {403} If the deck is the default deck.
 */
router.delete('/:id', async (req, res) => {
  try {
    // Verify the deck exists before attempting deletion
    const [deck] = await pool.execute('SELECT * FROM decks WHERE id = ?', [req.params.id]);
    if (deck.length === 0) {
      return res.status(404).json({ error: 'Deck not found' });
    }
    // Protect the default deck from deletion — it must always be available
    if (deck[0].is_default) {
      return res.status(403).json({ error: 'Cannot delete the default deck' });
    }
    // CASCADE constraints on the cards table will remove associated cards automatically
    await pool.execute('DELETE FROM decks WHERE id = ?', [req.params.id]);
    res.json({ message: 'Deck deleted' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
