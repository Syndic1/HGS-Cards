const express = require('express');
const fs = require('fs');
const multer = require('multer');
const path = require('path');
const pool = require('../db/connection');
const csvService = require('../services/csvService');

const router = express.Router();

const upload = multer({
  dest: path.join(__dirname, '..', 'uploads'),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, file.mimetype === 'text/csv' || file.originalname.toLowerCase().endsWith('.csv'))
});

/** GET /api/decks -> every deck with its card counts: default first, then most played. */
router.get('/', async (req, res) => {
  try {
    const [decks] = await pool.execute(`
      SELECT d.id, d.name, d.description, d.is_default, d.times_played,
        COUNT(CASE WHEN c.card_type = 'white' THEN 1 END) AS white_count,
        COUNT(CASE WHEN c.card_type = 'black' THEN 1 END) AS black_count
      FROM decks d
      LEFT JOIN cards c ON c.deck_id = d.id
      GROUP BY d.id
      ORDER BY d.is_default DESC, d.times_played DESC, d.name ASC`);
    res.json(decks);
  } catch (err) {
    console.error('[GET /api/decks]', err);
    res.status(500).json({ error: 'The decks could not be loaded' });
  }
});

/** POST /api/decks/upload (multipart: name, description, file) -> { deckId, imported, skipped }. */
router.post('/upload', upload.single('file'), async (req, res) => {
  const name = (req.body.name || '').trim().slice(0, 100);
  try {
    if (!req.file) return res.status(400).json({ error: 'Choose a .csv file to upload' });
    if (!name) return res.status(400).json({ error: 'Give the deck a name' });
    const result = await csvService.parseAndImportCSV(fs.readFileSync(req.file.path), name, req.body.description || '');
    res.json(result);
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: `There is already a deck called "${name}"` });
    if (err instanceof csvService.CsvError) return res.status(400).json({ error: err.message });
    console.error('[POST /api/decks/upload]', err);
    res.status(500).json({ error: 'The deck could not be saved' });
  } finally {
    if (req.file) fs.unlink(req.file.path, () => {});
  }
});

/**
 * DELETE /api/decks/:id, from the server itself only:  curl -X DELETE http://127.0.0.1:3000/api/decks/<id>
 * A request that came through the reverse proxy carries X-Forwarded-For, and one from any
 * other machine is not from loopback; both are refused. The default deck stays, and so does
 * any deck a game is holding cards from.
 */
router.delete('/:id', async (req, res) => {
  const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
  if (!local || req.headers['x-forwarded-for']) return res.status(403).json({ error: 'Decks can only be deleted from the server' });
  try {
    const [decks] = await pool.execute('SELECT is_default FROM decks WHERE id = ?', [req.params.id]);
    if (!decks.length) return res.status(404).json({ error: 'That deck no longer exists' });
    if (decks[0].is_default) return res.status(403).json({ error: 'The default deck cannot be deleted' });
    await pool.execute('DELETE FROM decks WHERE id = ?', [req.params.id]);
    res.json({ message: 'Deck deleted' });
  } catch (err) {
    if (err.code === 'ER_ROW_IS_REFERENCED_2') return res.status(409).json({ error: 'A game is using that deck right now' });
    console.error('[DELETE /api/decks/:id]', err);
    res.status(500).json({ error: 'The deck could not be deleted' });
  }
});

module.exports = router;
