-- =============================================================================
-- seed.sql
-- Seed data for the Cards Against Humanity database.
--
-- Inserts the default "Base Deck" along with its black cards (prompts) and
-- white cards (responses). This is a PG-13 edition suitable for general play.
--
-- Black cards contain underscores (_) to mark blanks that players fill with
-- white cards. The `pick` column indicates how many white cards are required:
--   pick = 1  -- standard single-blank card
--   pick = 2  -- two blanks; players must select two white cards
--   pick = 3  -- three blanks; players must select three white cards
--
-- White cards always have pick = 1 (they are individual response cards).
--
-- This script should be run after init.sql has created the database schema.
-- =============================================================================

USE cah_game;

-- Insert the default base deck. The is_default flag ensures this deck is
-- automatically included in every new game and cannot be deselected.
INSERT INTO decks (name, description, is_default) VALUES
('Base Deck', 'The original Cards Against Humanity base deck. PG-13 edition.', TRUE);

-- Capture the auto-generated deck ID for use in subsequent card inserts
SET @deck_id = LAST_INSERT_ID();

-- -----------------------------------------------------------------------------
-- Black cards (25 prompt cards)
-- Each card contains one or more blanks represented by underscores (_).
-- The `pick` value matches the number of blanks in the card text.
-- -----------------------------------------------------------------------------
INSERT INTO cards (deck_id, card_type, text, pick) VALUES
(@deck_id, 'black', 'Why can''t I sleep at night? _.', 1),
(@deck_id, 'black', 'What''s the next Happy Meal toy? _.', 1),
(@deck_id, 'black', 'In a world ravaged by _, our only solace is _.', 2),
(@deck_id, 'black', 'What''s that smell? _.', 1),
(@deck_id, 'black', 'I got 99 problems but _ ain''t one.', 1),
(@deck_id, 'black', 'Maybe she''s born with it. Maybe it''s _.', 1),
(@deck_id, 'black', 'What''s the most awkward thing to say on a first date? _.', 1),
(@deck_id, 'black', 'During the talent show, I amazed everyone with _.', 1),
(@deck_id, 'black', 'The class field trip was completely ruined by _.', 1),
(@deck_id, 'black', '_ + _ = _.', 3),
(@deck_id, 'black', 'When I was tripping on mushrooms, _ turned into _.', 2),
(@deck_id, 'black', 'What''s Batman''s guilty pleasure? _.', 1),
(@deck_id, 'black', 'TSA guidelines now prohibit _ on airplanes.', 1),
(@deck_id, 'black', 'What did I bring back from Mexico? _.', 1),
(@deck_id, 'black', 'Next on ESPN2: The World Series of _.', 1),
(@deck_id, 'black', 'Step 1: _. Step 2: _. Step 3: Profit.', 2),
(@deck_id, 'black', 'What''s the gift nobody wants to receive? _.', 1),
(@deck_id, 'black', 'My gym teacher got fired for incorporating _ into the fitness test.', 1),
(@deck_id, 'black', 'And the Academy Award for _ goes to _.', 2),
(@deck_id, 'black', 'Introducing the amazing new diet where you only eat _.', 1),
(@deck_id, 'black', 'The secret ingredient in grandma''s cookies is _.', 1),
(@deck_id, 'black', 'What''s the worst thing to find in your Halloween candy? _.', 1),
(@deck_id, 'black', 'Scientists have discovered that _ is actually good for you.', 1),
(@deck_id, 'black', 'My parents told me never to talk about _ in public.', 1),
(@deck_id, 'black', 'The new theme park ride is based entirely on _.', 1);

-- -----------------------------------------------------------------------------
-- White cards (60 response cards)
-- These are the answer cards that players select from their hand to fill
-- blanks in the black card prompts. All white cards have pick = 1.
-- -----------------------------------------------------------------------------
INSERT INTO cards (deck_id, card_type, text, pick) VALUES
(@deck_id, 'white', 'A windmill full of corpses.', 1),
(@deck_id, 'white', 'Bees?', 1),
(@deck_id, 'white', 'An uncomfortably long handshake.', 1),
(@deck_id, 'white', 'A slightly undercooked chicken.', 1),
(@deck_id, 'white', 'Passive-aggressive sticky notes.', 1),
(@deck_id, 'white', 'An existential crisis during brunch.', 1),
(@deck_id, 'white', 'Accidentally liking a photo from 3 years ago.', 1),
(@deck_id, 'white', 'A disappointing birthday party.', 1),
(@deck_id, 'white', 'The entire discography of Nickelback.', 1),
(@deck_id, 'white', 'A really aggressive goose.', 1),
(@deck_id, 'white', 'Pretending to be busy on your phone.', 1),
(@deck_id, 'white', 'A participation trophy.', 1),
(@deck_id, 'white', 'Three raccoons in a trench coat.', 1),
(@deck_id, 'white', 'An awkward elevator silence.', 1),
(@deck_id, 'white', 'Showing up to a costume party in regular clothes.', 1),
(@deck_id, 'white', 'A strongly worded email.', 1),
(@deck_id, 'white', 'Crying in the shower.', 1),
(@deck_id, 'white', 'A surprise audit from the IRS.', 1),
(@deck_id, 'white', 'Forgetting your Wi-Fi password.', 1),
(@deck_id, 'white', 'Eating cereal for dinner. Again.', 1),
(@deck_id, 'white', 'That one uncle at Thanksgiving.', 1),
(@deck_id, 'white', 'A karate chop to the neck.', 1),
(@deck_id, 'white', 'An inappropriately timed slow clap.', 1),
(@deck_id, 'white', 'Running with scissors.', 1),
(@deck_id, 'white', 'A very judgmental cat.', 1),
(@deck_id, 'white', 'Sneezing with your eyes open.', 1),
(@deck_id, 'white', 'A PowerPoint presentation gone wrong.', 1),
(@deck_id, 'white', 'Extreme couponing.', 1),
(@deck_id, 'white', 'Wearing socks with sandals.', 1),
(@deck_id, 'white', 'The sound of a dial-up modem.', 1),
(@deck_id, 'white', 'A flash mob at a funeral.', 1),
(@deck_id, 'white', 'Microwaving fish in the office.', 1),
(@deck_id, 'white', 'An overly enthusiastic high five.', 1),
(@deck_id, 'white', 'Bubble wrap.', 1),
(@deck_id, 'white', 'A motivational poster in Comic Sans.', 1),
(@deck_id, 'white', 'Walking into a glass door.', 1),
(@deck_id, 'white', 'An unexpected plot twist.', 1),
(@deck_id, 'white', 'The WiFi going out during a video call.', 1),
(@deck_id, 'white', 'A dramatic reading of a terms of service agreement.', 1),
(@deck_id, 'white', 'Accidentally replying all.', 1),
(@deck_id, 'white', 'A conspiracy theory about pigeons.', 1),
(@deck_id, 'white', 'Putting on pants.', 1),
(@deck_id, 'white', 'A viking funeral for a goldfish.', 1),
(@deck_id, 'white', 'Interpretive dance.', 1),
(@deck_id, 'white', 'A haunted porta-potty.', 1),
(@deck_id, 'white', 'An ice cream truck that only plays heavy metal.', 1),
(@deck_id, 'white', 'Competitive napping.', 1),
(@deck_id, 'white', 'A llama in a top hat.', 1),
(@deck_id, 'white', 'Accidentally joining a cult.', 1),
(@deck_id, 'white', 'A passive-aggressive fruit basket.', 1),
(@deck_id, 'white', 'The monster under your bed paying rent.', 1),
(@deck_id, 'white', 'A time traveler with no sense of direction.', 1),
(@deck_id, 'white', 'Professional pillow fighting.', 1),
(@deck_id, 'white', 'A strongly worded Yelp review.', 1),
(@deck_id, 'white', 'Tripping over nothing.', 1),
(@deck_id, 'white', 'A surprise mariachi band.', 1),
(@deck_id, 'white', 'An army of lawn gnomes.', 1),
(@deck_id, 'white', 'Eating an entire cake in one sitting.', 1),
(@deck_id, 'white', 'A haunted pair of Crocs.', 1),
(@deck_id, 'white', 'Getting stuck in a revolving door.', 1);
