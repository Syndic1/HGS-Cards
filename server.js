require('dotenv').config();

const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const gameService = require('./services/gameService');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.disable('x-powered-by');
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.use('/api/decks', require('./routes/decks'));
app.use('/api/games', require('./routes/games'));

// The game page reads the code from its own URL, so every code gets the same file.
app.get('/game/:code', (req, res) => res.sendFile(path.join(__dirname, 'public', 'game.html')));

require('./sockets')(io);

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';

gameService.disconnectEveryone()
  .then(gameService.cleanupAbandonedGames)
  .catch(err => console.error('[startup]', err.message))
  .finally(() => {
    setInterval(gameService.cleanupAbandonedGames, 5 * 60 * 1000);
    server.listen(PORT, HOST, () => console.log(`Card game listening on http://${HOST}:${PORT}`));
  });
