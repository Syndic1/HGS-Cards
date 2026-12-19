# HGS Cards

A browser version of the fill-in-the-blank party game Cards Against Humanity, for three or
more players with one phone or laptop each. Live at https://cards.hgs-games.com.

Node, Express, Socket.IO and MySQL/MariaDB. No build step: `public/` is served as it is.

The game and its cards are © Cards Against Humanity LLC, shared under a Creative Commons
BY-NC-SA licence. This is a free fan project and is not affiliated with them.

## Running it

```bash
npm install
cp .env.example .env            # then set the database credentials
mysql -u root -p < db/init.sql  # creates the cah_game database (drops its tables first)
mysql -u root -p < db/seed.sql  # a small default deck
npm start                       # http://localhost:3000   (npm run dev restarts on change)
```

`npm test` runs one Playwright smoke test: three browsers play a whole game against the
server and database configured in `.env`. First time, run `npx playwright install chromium`.

| Variable | Default | |
| --- | --- | --- |
| `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME` | `localhost`, `3306`, `cah_user`, `changeme`, `cah_game` | database |
| `PORT`, `HOST` | `3000`, `0.0.0.0` | where the server listens |

## Layout

```
server.js               Express + Socket.IO setup, startup cleanup
routes/games.js         POST /api/games, GET /api/games/:code
routes/decks.js         GET /api/decks, POST /api/decks/upload, DELETE /api/decks/:id
sockets/index.js        every real-time handler, the round timers, the state broadcast
services/gameService.js rules and storage: rounds, plays, scoring, the state snapshot
services/cardService.js drawing cards, hands, the discard pile
services/csvService.js  deck upload
db/                     connection pool, schema (init.sql), seed deck; docs/database-er.mmd is the diagram
public/                 index.html (home), game.html (lobby, table, game over), css/, js/
scripts/import-json.js  bulk import of packs from json-against-humanity
```

## How the game runs

1. Someone picks decks on the home page and creates a game, which gets a six-character code.
   Others join with the code or the invite link. The first player in is the host.
2. In the lobby the host sets the points needed to win (5, 7, 10 or 15), changes decks, and
   starts once three players are connected.
3. Each round one player is the Card Czar and a black card is drawn. Everyone else has 90
   seconds to play white cards from their hand. The plays are shown without names, the Czar
   picks one, and its player scores a point. Results stay up for 8 seconds.
4. The first player to reach the target wins. The host can send everyone back to the lobby
   for another game.

### Where it follows the printed rules, and where it does not

- Hands are ten white cards, topped up every round. The Czar does not play.
- The Czar passes to the next connected player in the order people joined. The host goes first.
- "Pick 2" and "Pick 3" cards are played in order. On a Pick 3 everyone but the Czar draws two
  extra cards first.
- Players can join a game that is under way; they are dealt ten cards on the spot.
- Not from the rules, there to keep an online game moving:
  - A 90-second clock on playing. Anyone who has not played by then sits the round out.
    If nobody has played, the clock runs again.
  - A Czar who is disconnected for 60 seconds while judging has the winner drawn at random.
  - A fixed points target.
- House rules (Rando Cardrissian, gambling, rebooting the universe and so on) are not implemented.

## Real-time protocol

The client sends intents. After anything changes, the server sends each connected player one
`state` event holding their whole view of the game, and the page redraws from it. There are no
incremental events, so reconnecting is the same as joining.

| Client sends | Payload | Who |
| --- | --- | --- |
| `join_game` | `{ gameCode, playerName, key }` | anyone; also sent on every reconnect |
| `update_settings` | `{ maxPoints }` | host, in the lobby |
| `toggle_deck` | `{ deckId, enabled }` | host, in the lobby |
| `start_game` | | host, in the lobby |
| `play_cards` | `{ cardIds }` in play order | players other than the Czar, while the clock runs |
| `czar_pick_winner` | `{ cardId }`, any card of the winning play | the Czar, while judging |
| `play_again` | | host, once the game is finished |

| Server sends | Payload |
| --- | --- |
| `joined` | `{ playerId, playerName }` |
| `state` | see below |
| `game_error` | `{ message, event }`; the message is written for the player |

`state`: `code`, `status` (`lobby`, `playing`, `finished`), `round`, `maxPoints`, `deckIds`,
`players` (`id`, `name`, `score`, `isHost`, `isConnected`, `hasPlayed`), `you`, `hand`,
`yourPlay`, and once a round exists (every card carries `id`, `text` and its `deck` name) `czarId`, `blackCard`, `phase` (`play`, `judge`, `result`),
plus `msLeft` while playing, `submissions` while judging (cards only, no names, in an order
unrelated to who played) and `submissions` with names and `winnerId` in the result.

The server works out who a socket is, and which game it is in, from the `players` table. It
never trusts a game code or player id sent with an action.

### Seats and reconnecting

A player is their name within a game. Joining with a name that is already in the game takes
that seat back, which is how a refresh, a dropped connection or a change of device works.
Each browser also sends a random `key` (kept in `localStorage`); while a name's holder is
online, only the browser with their key can take the seat, so a second person cannot push
them out by typing the same name.

If the host is offline for ten seconds the role passes to the next connected player.

### What is only in memory

The round's phase and winner are stored on the game (`games.round_phase`,
`games.round_winner_id`). Only the timers and the browser keys live in the server process.
After a restart everyone's page reconnects by itself and the round carries on in the phase
it was in, with its clock started afresh: 90 seconds to play, 60 for an absent Czar, 8 on a
result.

A database created before these two columns existed needs them added once:

```sql
ALTER TABLE games
  ADD COLUMN round_phase ENUM('play', 'judge', 'result') DEFAULT NULL,
  ADD COLUMN round_winner_id INT DEFAULT NULL;
```

Each player can pick their own table colour (home page, lobby, and the in-game "History and
colour" panel); it is kept in that browser's `localStorage`.

## Decks

`GET /api/decks` lists every deck with its card counts. A deck marked `is_default` is part
of every game; otherwise a game uses the decks its host ticks (at least one).

- Upload: a CSV with the columns `card_type` (`black` or `white`), `text`, and optionally
  `pick` (1 to 3, black cards only). Blanks are underscores. Bad rows are skipped and reported.
- Bulk import: `node scripts/import-json.js <full.json> [--official-only]` loads packs from
  [json-against-humanity](https://github.com/crhallberg/json-against-humanity).
- Uploading is open to anyone who can reach the site; there is no login.
- Deleting is only possible on the server itself: `curl -X DELETE http://127.0.0.1:3000/api/decks/<id>`
  (ids are in `GET /api/decks`). Requests that arrive through the proxy are refused.

## Cleanup

Every five minutes, games that nobody is connected to and that have not changed for 30
minutes are deleted with their players, hands and plays. On startup every player is marked
disconnected, since no socket survives a restart.

## Deploying

Production is the `cah` systemd service on DuduPi, behind Caddy (see `docs/HTTPS-SETUP.md`
and `Caddyfile` for a fresh host). To release what is committed and pushed:

```bash
ssh dudupi 'git -C ~/Projects/cah pull --ff-only && ~/cah-deploy.sh'
```

`cah-deploy.sh` installs the committed files into `/srv/cah`, restarts the service, checks
that it answers, and puts the previous copy back if it does not. Players in a game at that
moment reconnect on their own.
