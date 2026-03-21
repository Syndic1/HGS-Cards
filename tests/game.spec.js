const { test, expect } = require('@playwright/test');

/**
 * End-to-end test for Cards Against Humanity game flow.
 * 
 * Simulates 3 players joining a game, playing rounds until one wins.
 */
test('full game flow: start, play, win', async ({ browser }) => {
  // 1. Setup 3 players with separate browser contexts to simulate independent users
  const hostContext = await browser.newContext();
  const p2Context = await browser.newContext();
  const p3Context = await browser.newContext();

  const host = await hostContext.newPage();
  const p2 = await p2Context.newPage();
  const p3 = await p3Context.newPage();

  const players = [host, p2, p3];
  const names = ['Alice (Host)', 'Bob', 'Charlie'];

  // 2. Join flow
  // Host creates the game
  await host.goto('/');
  // Handle the prompt dialog for the host

  await host.click('#create-game-btn');
  host.on('dialog', async dialog => {
    await dialog.accept(names[0]);
  });
  await expect(host).toHaveURL(/\/game\/[A-Z0-9]{6}/, { timeout: 10000 });
  const gameUrl = host.url();
  const gameCode = gameUrl.split('/').pop();

  // Others join using the shared game code and form
  for (let i = 1; i < players.length; i++) {
    const p = players[i];
    // Forward console logs to the test runner output for easier debugging
    p.on('console', msg => console.log(`[${names[i]} Console] ${msg.text()}`));

    await p.goto('/');
    await p.fill('#game-code', gameCode);
    await p.fill('#player-name', names[i]);
    await p.click('#join-game-btn');
    await expect(p).toHaveURL(new RegExp(`/game/${gameCode}`));
  }

  // Forward host console logs too
  host.on('console', msg => console.log(`[Alice Console] ${msg.text()}`));

  // 3. Lobby settings
  // Wait for all players to be visible in the lobby list
  await expect(host.locator('#lobby-players')).toContainText('Alice (Host)');
  await expect(host.locator('#lobby-players')).toContainText('Bob');
  await expect(host.locator('#lobby-players')).toContainText('Charlie');

  // Set "Points to Win" to 5 for a faster test run
  await host.click('#max-points-group button[data-points="5"]');
  await expect(host.locator('#max-points-group button[data-points="5"]')).toHaveClass(/active/);

  // Start the game
  await host.click('#start-game-btn');

  // 4. Gameplay Loop
  // Play rounds until the "Game Over" screen appears
  let roundCount = 0;
  const lastRoundLabels = players.map(() => '');
  const lastBlackCardTexts = players.map(() => '');
  const maxRounds = 16; // Safety cap to prevent infinite loops if something hangs max + 1

  while (roundCount < maxRounds) {
    // 1. Check if game over view is visible
    if (await host.isVisible('#gameover-view')) {
      console.log('Game Over detected.');
      break;
    }

    if (roundCount > 0) {
      console.log(`Waiting for round ${roundCount + 1}...`);
    }

    roundCount++;
    console.log(`Current round in test: ${roundCount}`);

    // Wait for the round number to increment on ALL player screens OR game over to appear
    for (let i = 0; i < players.length; i++) {
      const p = players[i];
      await expect(async () => {
        const isGameOver = await p.isVisible('#gameover-view');
        if (isGameOver) return true;

        // Ensure the game view is active
        const isGameVisible = await p.isVisible('#game-view');
        if (!isGameVisible) return false;

        // Check the data-round attributes we added to game.js
        const roundAttr = await p.locator('#round-number').getAttribute('data-round');
        const czarAttr = await p.locator('#czar-label').getAttribute('data-round');
        const statusAttr = await p.locator('#game-status').getAttribute('data-round');

        return roundAttr === roundCount.toString() &&
          czarAttr === roundCount.toString() &&
          statusAttr === roundCount.toString();
      }).toPass({ timeout: 15000 });

      lastRoundLabels[i] = await p.locator('#czar-label').textContent();
      lastBlackCardTexts[i] = await p.locator('#black-card .card-text').textContent();
    }


    // Small delay to ensure all UI components (like the hand) are fully rendered
    await host.waitForTimeout(1000);

    // If any page shows game over after the sync, we're done
    if (await host.isVisible('#gameover-view')) {
      console.log('Game Over detected after sync.');
      break;
    }

    // 2. Determine who is the Card Czar this round
    let czar = null;
    let submitters = [];

    // Identify roles within expect.toPass to handle any brief UI inconsistencies
    await expect(async () => {
      czar = null;
      submitters = [];
      for (let i = 0; i < players.length; i++) {
        const p = players[i];
        const labelText = await p.locator('#czar-label').textContent();
        const roundAttr = await p.locator('#czar-label').getAttribute('data-round');

        // We only accept roles if the attribute matches the current round
        if (roundAttr !== roundCount.toString()) {
          throw new Error(`Player ${names[i]} is on round attr ${roundAttr}, expected ${roundCount}`);
        }

        if (labelText.includes('You are the Card Czar')) {
          czar = p;
        } else {
          submitters.push(p);
        }
      }

      if (!czar) throw new Error('Czar not identified yet');
      if (submitters.length !== players.length - 1) throw new Error('Incorrect number of submitters');
    }).toPass();

    console.log(`Czar identified: ${names[players.indexOf(czar)]}`);

    // 3. Submitter actions
    for (const sub of submitters) {
      // Wait for the hand to be visible
      const hand = sub.locator('#player-hand');
      await expect(hand).toBeVisible();

      // Determine pickCount from the status text (e.g., "Select 1 card to play")
      // Use expect.toPass to wait for the message to appear, handling any brief UI resets
      let subPickCount = 1;
      await expect(async () => {
        const statusText = await sub.locator('#game-status').textContent();
        const pickMatch = statusText.match(/Select (\d+) card/);
        if (!pickMatch) {
          throw new Error(`Could not determine pickCount for ${names[players.indexOf(sub)]} from status: "${statusText}"`);
        }
        subPickCount = parseInt(pickMatch[1], 10);
      }).toPass();
      console.log(`Player ${names[players.indexOf(sub)]} needs to select ${subPickCount} cards.`);

      for (let i = 0; i < subPickCount; i++) {
        const card = sub.locator('#player-hand .white-card').nth(i);
        await card.waitFor({ state: 'visible' });
        console.log(`  Submitting card ${i + 1}/${subPickCount} for ${names[players.indexOf(sub)]}...`);
        await card.click({ force: true });
        console.log(`  Card ${i + 1} clicked.`);
      }

      const submitBtn = sub.locator('#submit-cards-btn');
      await expect(submitBtn).toBeVisible({ timeout: 10000 });
      console.log(`  Clicking submit button for ${names[players.indexOf(sub)]}...`);
      await submitBtn.click({ force: true });
      await expect(submitBtn).toHaveText('Submitted!');
    }

    if (!czar) throw new Error('No Card Czar found in round ' + roundCount);

    // 4. Czar action
    console.log(`Waiting for submissions area for Czar...`);
    await expect(czar.locator('#submissions-area')).toBeVisible({ timeout: 20000 });
    const firstSubmission = czar.locator('#submissions-list .submission-group').first();
    await firstSubmission.waitFor({ state: 'visible' });
    console.log(`Czar picking first submission...`);
    await firstSubmission.click({ force: true });

    // Click the confirmation button that appears after selection
    const confirmBtn = czar.locator('#czar-confirm-btn');
    await expect(confirmBtn).toBeVisible({ timeout: 10000 });
    console.log(`Czar clicking confirmation button...`);
    await confirmBtn.click();

    // Wait for the result to be shown to the host to confirm the round is processed
    console.log(`Waiting for round result...`);
    await expect(host.locator('#round-result')).not.toHaveClass(/hidden/, { timeout: 20000 });

    // Small delay to let everyone see the result (matching server delay)
    await host.waitForTimeout(2000);
  }

  // 5. Game Over verification
  await expect(host.locator('#gameover-view')).toBeVisible();
  await expect(host.locator('#gameover-view h1')).toHaveText('Game Over!');

  // Verify "Play Again" restores the lobby for everyone
  await host.click('#play-again-btn');

  for (const p of players) {
    await expect(p.locator('#lobby-view')).toBeVisible();
    // Verify names are still in the lobby
    await expect(p.locator('#lobby-players')).toContainText(names[0]);
  }
});
