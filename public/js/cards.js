/**
 * @file cards.js
 * @description Card rendering utility module for Cards Against Humanity.
 *
 * Provides factory methods to create DOM elements for white cards, black cards,
 * and submission groups used during Card Czar judging. Each method returns a
 * fully constructed HTMLElement that can be appended to the document.
 *
 * This module is consumed by game.js and is exposed globally via `window.Cards`.
 *
 * Terminology:
 *  - White card: a response card played from a player's hand.
 *  - Black card: a prompt card containing blanks (underscores) that players fill.
 *  - Pick badge: a numbered indicator shown when a black card requires multiple picks.
 *  - Submission group: a set of white cards submitted by a single player for a round.
 *  - Card Czar: the player who judges submissions and picks the round winner.
 */
const Cards = {
  /**
   * Create a white card DOM element.
   *
   * Constructs a `<div>` with class `card white-card`, populates it with the
   * card text, and optionally attaches a pick badge and a click handler for
   * selection behaviour.
   *
   * @param {Object} card - The white card data object.
   * @param {number} card.id - Unique identifier for the card (stored in `data-card-id`).
   * @param {string} card.text - The display text of the white card.
   * @param {Object} [options={}] - Optional configuration for the card element.
   * @param {number|string} [options.pickBadge] - If provided, a numbered badge is rendered
   *   in the top-right corner indicating the pick order (used for multi-pick rounds).
   * @param {boolean} [options.selectable] - When true, a click listener is attached to allow
   *   the player to select this card from their hand.
   * @param {Function} [options.onSelect] - Callback invoked with `(card, divElement)` when
   *   the card is clicked (only if `selectable` is true).
   * @returns {HTMLDivElement} The constructed white card element.
   */
  createWhiteCard(card, options = {}) {
    const div = document.createElement('div');
    div.className = 'card white-card';
    // Store the card ID on the element so it can be looked up later during selection
    div.dataset.cardId = card.id;

    // Card text content
    const text = document.createElement('p');
    text.className = 'card-text';
    text.textContent = card.text;
    div.appendChild(text);

    // Brand footer
    const brand = document.createElement('div');
    brand.className = 'card-brand';
    brand.textContent = 'Cards Against Humanity';
    div.appendChild(brand);

    // Optionally render a pick-order badge (e.g. "1", "2") for multi-pick black cards
    if (options.pickBadge) {
      const badge = document.createElement('div');
      badge.className = 'pick-badge';
      badge.textContent = options.pickBadge;
      div.appendChild(badge);
    }

    // When the card is selectable, attach a click listener that delegates to the callback
    if (options.selectable) {
      div.addEventListener('click', () => {
        if (options.onSelect) options.onSelect(card, div);
      });
    }

    return div;
  },

  /**
   * Create a black card DOM element.
   *
   * Constructs a `<div>` with class `card black-card`. Underscore characters
   * in the card text are replaced with visible blank spans to represent the
   * fill-in-the-blank slots. If the card requires more than one pick, a
   * "PICK N" indicator is appended at the bottom.
   *
   * @param {Object} card - The black card data object.
   * @param {number} card.id - Unique identifier for the card.
   * @param {string} card.text - The prompt text, where `_` marks each blank.
   * @param {number} card.pick - Number of white cards required to fill the blanks.
   * @returns {HTMLDivElement} The constructed black card element.
   */
  createBlackCard(card) {
    const div = document.createElement('div');
    div.className = 'card black-card';
    div.dataset.cardId = card.id;

    const text = document.createElement('p');
    text.className = 'card-text';
    // Replace each underscore with a styled blank span
    text.innerHTML = card.text.replace(/_/g, '<span class="card-blank">&nbsp;</span>');
    div.appendChild(text);

    // Show a "PICK N" label when the black card requires multiple white cards
    if (card.pick > 1) {
      const pickInfo = document.createElement('div');
      pickInfo.className = 'pick-indicator';
      pickInfo.textContent = `PICK ${card.pick}`;
      div.appendChild(pickInfo);
    }

    // Brand footer
    const brand = document.createElement('div');
    brand.className = 'card-brand';
    brand.textContent = 'Cards Against Humanity';
    div.appendChild(brand);

    return div;
  },

  /**
   * Create a submission group element for Card Czar judging.
   *
   * A submission group represents all the white cards played by a single player
   * in a given round. During the reveal phase, the Card Czar clicks on a group
   * to select it as the winning submission.
   *
   * @param {Object} submission - The submission data object.
   * @param {number} submission.playerId - The ID of the player who submitted these cards.
   * @param {Object[]} submission.cards - Array of white card objects in this submission.
   * @param {Object} [options={}] - Optional configuration.
   * @param {boolean} [options.selectable] - When true, the group is clickable (Card Czar mode).
   * @param {Function} [options.onSelect] - Callback invoked with `(submission, groupElement)`
   *   when the group is clicked.
   * @returns {HTMLDivElement} The constructed submission group element.
   */
  createSubmissionGroup(submission, options = {}) {
    const group = document.createElement('div');
    group.className = 'submission-group';
    // Store the player ID so the Card Czar's pick can be sent back to the server
    group.dataset.playerId = submission.playerId;

    // Render each white card within the submission group
    for (const card of submission.cards) {
      const cardEl = this.createWhiteCard(card);
      // Only show a pointer cursor when the Card Czar can interact with submissions
      cardEl.style.cursor = options.selectable ? 'pointer' : 'default';
      group.appendChild(cardEl);
    }

    // Attach a click handler on the entire group for Card Czar selection
    if (options.selectable) {
      group.addEventListener('click', () => {
        if (options.onSelect) options.onSelect(submission, group);
      });
    }

    return group;
  }
};

// Expose the Cards utility globally so it can be used by game.js
window.Cards = Cards;
