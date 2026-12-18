-- =============================================================================
-- init.sql
-- Database initialisation script for Cards Against Humanity.
--
-- Creates the `cah_game` database and all required tables. Tables are dropped
-- in reverse dependency order before recreation to allow re-running this script
-- on an existing database without foreign key violations.
--
-- Character set: utf8mb4 with unicode_ci collation to support the full range
-- of Unicode characters (including emoji) in card text.
--
-- Table relationships overview:
--   decks  1---*  cards           Each deck contains many black and white cards.
--   games  *---*  decks           A game can use multiple decks (via game_decks).
--   games  1---*  players         Each game has multiple players.
--   games  *---1  cards           A game references the current black card.
--   games  *---1  players         A game references the current Card Czar.
--   players 1---* player_hand     Each player holds multiple white cards in hand.
--   players 1---* round_submissions  Each player submits white cards per round.
--   games  1---*  discard_pile    Used cards are tracked per game to avoid repeats.
-- =============================================================================

-- Create the database if it does not already exist
CREATE DATABASE IF NOT EXISTS cah_game CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE cah_game;

-- -----------------------------------------------------------------------------
-- Drop existing tables in reverse dependency order.
-- This ensures foreign key constraints do not block the DROP statements.
-- -----------------------------------------------------------------------------
DROP TABLE IF EXISTS discard_pile;
DROP TABLE IF EXISTS round_submissions;
DROP TABLE IF EXISTS player_hand;
DROP TABLE IF EXISTS players;
DROP TABLE IF EXISTS game_decks;
DROP TABLE IF EXISTS games;
DROP TABLE IF EXISTS cards;
DROP TABLE IF EXISTS decks;

-- =============================================================================
-- Table: decks
-- Represents a collection of black and white cards that can be included in a
-- game. Each deck has a unique name, an optional description, and a flag
-- indicating whether it is a default deck (always included in new games).
-- =============================================================================
CREATE TABLE decks (
  -- Unique auto-incrementing identifier for the deck
  id INT AUTO_INCREMENT PRIMARY KEY,
  -- Human-readable deck name; must be unique across all decks
  name VARCHAR(255) NOT NULL UNIQUE,
  -- Optional longer description of the deck's theme or contents
  description TEXT,
  -- Whether this deck is included by default when creating a new game
  is_default BOOLEAN DEFAULT FALSE,
  -- Counter tracking how many games have used this deck
  times_played INT DEFAULT 0,
  -- Timestamp of when the deck was created (e.g. uploaded by a user)
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB;

-- =============================================================================
-- Table: cards
-- Stores individual black cards (prompts with blanks) and white cards (response
-- answers). Each card belongs to exactly one deck.
--
-- Relationship: Many cards belong to one deck (deck_id -> decks.id).
-- =============================================================================
CREATE TABLE cards (
  -- Unique auto-incrementing identifier for the card
  id INT AUTO_INCREMENT PRIMARY KEY,
  -- Foreign key referencing the deck this card belongs to
  deck_id INT NOT NULL,
  -- Discriminator: 'black' for prompt cards, 'white' for response cards
  card_type ENUM('black', 'white') NOT NULL,
  -- The card's display text. Black cards use underscores (_) to mark blanks.
  text TEXT NOT NULL,
  -- Number of white cards required to fill this card's blanks.
  -- Always 1 for white cards; 1, 2, or 3 for black cards.
  pick INT DEFAULT 1,
  -- Timestamp of when the card was created
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  -- Composite index for efficient lookup of cards by deck and type
  -- (e.g. "fetch all black cards from deck 3")
  INDEX idx_deck_type (deck_id, card_type),
  -- Cascade delete: removing a deck removes all its cards
  FOREIGN KEY (deck_id) REFERENCES decks(id) ON DELETE CASCADE
) ENGINE=InnoDB;

-- =============================================================================
-- Table: games
-- Represents a single game session. Identified by a short alphanumeric code
-- (e.g. "A3F8KQ") used for joining. Tracks the game's lifecycle status,
-- the current round number, the active black card, and the current Card Czar.
--
-- Relationships:
--   current_black_card_id -> cards.id  (the black card for the active round)
--   card_czar_player_id   -> players.id (added via ALTER TABLE after players
--                            table is created to resolve circular dependency)
-- =============================================================================
CREATE TABLE games (
  -- Short alphanumeric game code used as the primary key (e.g. "A3F8KQ")
  id VARCHAR(8) PRIMARY KEY,
  -- Current lifecycle phase: lobby (waiting), playing (in progress), finished
  status ENUM('lobby', 'playing', 'finished') DEFAULT 'lobby',
  -- The current round number (incremented at the start of each round)
  current_round INT DEFAULT 0,
  -- Foreign key to the black card currently in play (NULL between rounds)
  current_black_card_id INT,
  -- Foreign key to the player currently acting as Card Czar (NULL in lobby)
  -- Note: this FK is added via ALTER TABLE below due to circular dependency
  card_czar_player_id INT,
  -- The score threshold required to win the game
  max_points INT DEFAULT 7,
  -- Where the current round has got to (NULL in the lobby), kept here so a server
  -- restart picks the round up where it was
  round_phase ENUM('play', 'judge', 'result') DEFAULT NULL,
  -- The player who won the current round, once it is in its result phase
  round_winner_id INT DEFAULT NULL,
  -- When this game session was created
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  -- Automatically updated whenever the game row is modified
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  -- Foreign key to the current round's black card
  FOREIGN KEY (current_black_card_id) REFERENCES cards(id)
) ENGINE=InnoDB;

-- =============================================================================
-- Table: game_decks
-- Junction table implementing the many-to-many relationship between games and
-- decks. Each row indicates that a particular deck is included in a game.
--
-- Relationships:
--   game_id -> games.id
--   deck_id -> decks.id
-- =============================================================================
CREATE TABLE game_decks (
  -- Foreign key to the game
  game_id VARCHAR(8),
  -- Foreign key to the deck included in this game
  deck_id INT,
  -- Composite primary key ensures each deck is linked to a game only once
  PRIMARY KEY (game_id, deck_id),
  -- Cascade delete: removing a game removes its deck associations
  FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE,
  -- Cascade delete: removing a deck removes it from all games
  FOREIGN KEY (deck_id) REFERENCES decks(id) ON DELETE CASCADE
) ENGINE=InnoDB;

-- =============================================================================
-- Table: players
-- Stores player information for a specific game session. Each player has a
-- display name, a current socket connection ID, a score, and flags for host
-- status and connection state.
--
-- Relationship: Many players belong to one game (game_id -> games.id).
-- The UNIQUE constraint on (game_id, name) prevents duplicate names per game.
-- =============================================================================
CREATE TABLE players (
  -- Unique auto-incrementing identifier for the player
  id INT AUTO_INCREMENT PRIMARY KEY,
  -- Foreign key to the game this player belongs to
  game_id VARCHAR(8) NOT NULL,
  -- The player's chosen display name (unique within a game)
  name VARCHAR(100) NOT NULL,
  -- The player's current Socket.IO connection ID (updated on reconnect)
  socket_id VARCHAR(100),
  -- The player's current score (number of rounds won)
  score INT DEFAULT 0,
  -- Whether this player is the game host (first player to create the game)
  is_host BOOLEAN DEFAULT FALSE,
  -- Whether the player is currently connected via Socket.IO
  is_connected BOOLEAN DEFAULT TRUE,
  -- When the player joined the game
  joined_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  -- Prevent two players in the same game from having the same name
  UNIQUE(game_id, name),
  -- Cascade delete: removing a game removes all its players
  FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE
) ENGINE=InnoDB;

-- -----------------------------------------------------------------------------
-- Deferred foreign key: games.card_czar_player_id -> players.id
-- This ALTER TABLE resolves the circular dependency between the games and
-- players tables. The games table references players (Card Czar), while
-- players references games (game membership).
-- -----------------------------------------------------------------------------
ALTER TABLE games ADD FOREIGN KEY (card_czar_player_id) REFERENCES players(id);

-- =============================================================================
-- Table: player_hand
-- Tracks which white cards are currently in each player's hand. Cards are
-- dealt from the game's active decks and removed from the hand when played.
--
-- Relationships:
--   player_id -> players.id (the player holding this card)
--   card_id   -> cards.id   (the white card in the player's hand)
-- The UNIQUE constraint prevents the same card appearing twice in one hand.
-- =============================================================================
CREATE TABLE player_hand (
  -- Unique auto-incrementing row identifier
  id INT AUTO_INCREMENT PRIMARY KEY,
  -- Foreign key to the player who holds this card
  player_id INT NOT NULL,
  -- Foreign key to the white card in the player's hand
  card_id INT NOT NULL,
  -- Each card can only appear once in a player's hand
  UNIQUE(player_id, card_id),
  -- Cascade delete: removing a player removes their hand
  FOREIGN KEY (player_id) REFERENCES players(id) ON DELETE CASCADE,
  -- No cascade on card deletion to preserve referential integrity
  FOREIGN KEY (card_id) REFERENCES cards(id)
) ENGINE=InnoDB;

-- =============================================================================
-- Table: round_submissions
-- Records the white cards submitted by each player during a round. For
-- multi-pick black cards (e.g. PICK 2), a player has multiple rows with
-- different play_order values indicating the sequence of their cards.
--
-- Relationships:
--   game_id   -> games.id   (the game this submission belongs to)
--   player_id -> players.id (the player who submitted)
--   card_id   -> cards.id   (the white card that was submitted)
--
-- The UNIQUE constraint on (game_id, round_number, player_id, play_order)
-- ensures a player cannot submit the same positional card twice in a round.
-- =============================================================================
CREATE TABLE round_submissions (
  -- Unique auto-incrementing row identifier
  id INT AUTO_INCREMENT PRIMARY KEY,
  -- Foreign key to the game
  game_id VARCHAR(8) NOT NULL,
  -- The round number this submission belongs to
  round_number INT NOT NULL,
  -- Foreign key to the player who submitted this card
  player_id INT NOT NULL,
  -- Foreign key to the submitted white card
  card_id INT NOT NULL,
  -- Ordering index for multi-pick rounds (1-based: 1st card, 2nd card, etc.)
  play_order INT DEFAULT 1,
  -- When this submission was recorded
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  -- Prevent duplicate submissions for the same position in a round
  UNIQUE(game_id, round_number, player_id, play_order),
  -- Cascade delete: removing a game removes all its submissions
  FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE,
  -- Cascade delete: removing a player removes their submissions
  FOREIGN KEY (player_id) REFERENCES players(id) ON DELETE CASCADE,
  -- No cascade on card deletion to preserve submission history
  FOREIGN KEY (card_id) REFERENCES cards(id)
) ENGINE=InnoDB;

-- =============================================================================
-- Table: discard_pile
-- Tracks cards that have already been used in a game to prevent them from
-- being dealt or drawn again. Both black and white cards are added here
-- after they have been played in a round.
--
-- Relationships:
--   game_id -> games.id (the game this discard belongs to)
--   card_id -> cards.id (the discarded card)
--
-- The UNIQUE constraint ensures a card is only discarded once per game.
-- =============================================================================
CREATE TABLE discard_pile (
  -- Unique auto-incrementing row identifier
  id INT AUTO_INCREMENT PRIMARY KEY,
  -- Foreign key to the game
  game_id VARCHAR(8) NOT NULL,
  -- Foreign key to the discarded card
  card_id INT NOT NULL,
  -- Each card can only be discarded once per game
  UNIQUE(game_id, card_id),
  -- Cascade delete: removing a game clears its discard pile
  FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE,
  -- No cascade on card deletion to preserve discard records
  FOREIGN KEY (card_id) REFERENCES cards(id)
) ENGINE=InnoDB;
