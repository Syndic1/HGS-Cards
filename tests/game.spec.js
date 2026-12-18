const { test, expect } = require('@playwright/test');

// One smoke test of the whole loop: three players, a full game to 5 points, then back to the lobby.
// Needs the database from db/init.sql + db/seed.sql (the seeded default deck is enough).
test('three players can play a game to the end and start another', async ({ browser }) => {
  const names = ['Alice', 'Bob', 'Charlie'];
  const pages = [];
  for (const name of names) {
    const page = await (await browser.newContext()).newPage();
    page.on('pageerror', (err) => { throw err; });
    pages.push(page);
  }
  const [host, ...guests] = pages;

  // The host creates the game from the home page.
  await host.goto('/');
  await host.fill('#player-name', names[0]);
  await expect(host.locator('#deck-picker .deck').first()).toBeVisible();
  await host.click('#create-game-btn');
  await expect(host).toHaveURL(/\/game\/[A-Z0-9]{6}$/);
  const code = host.url().split('/').pop();

  // One guest joins with the code, the other follows the invite link and is asked for a name.
  await guests[0].goto('/');
  await guests[0].fill('#player-name', names[1]);
  await guests[0].fill('#game-code', code.toLowerCase());
  await guests[0].click('#join-game-btn');
  await guests[1].goto(`/game/${code}`);
  await guests[1].fill('#join-name', names[2]);
  await guests[1].click('#join-form button');

  for (const name of names) await expect(host.locator('#lobby-players')).toContainText(name);
  await expect(guests[0].locator('#start-game-btn')).toBeHidden();

  await host.click('#points [data-points="5"]');
  await expect(guests[1].locator('#points [data-points="5"]')).toHaveAttribute('aria-pressed', 'true');
  await host.click('#start-game-btn');

  for (let round = 1; round <= 15; round++) {
    for (const page of pages) await expect(page.locator('#round')).toHaveText(String(round));
    let czar;
    for (const page of pages) {
      if ((await page.locator('#hand-label').textContent()).includes('judging')) {
        czar = page;
        continue;
      }
      await expect(page.locator('#hand .card')).not.toHaveCount(0);
      // Pick cards until the play button appears (1 to 3, depending on the black card).
      for (let i = 0; i < 3 && !(await page.locator('#play-btn').isVisible()); i++) {
        await page.locator('#hand .card').nth(i).click();
      }
      await page.click('#play-btn');
    }
    expect(czar, 'exactly one player judges').toBeTruthy();

    // Plays reach the Czar without names; picking one ends the round for everybody.
    await expect(czar.locator('#table button.play')).toHaveCount(2);
    await expect(czar.locator('#table .play-name')).toHaveCount(0);
    await czar.locator('#table button.play').first().click();
    await czar.click('#pick-btn');
    for (const page of pages) await expect(page.locator('#table .winner, #view-over:not([hidden])').first()).toBeVisible();

    if (await host.locator('#view-over').isVisible()) break;
    await expect(host.locator('#round')).toHaveText(String(round + 1), { timeout: 15000 });
  }

  for (const page of pages) await expect(page.locator('#over-title')).toContainText(/wins? the game/);
  await expect(host.locator('#final-scores .score').first()).toHaveText('5');

  // A refresh mid-session puts the player straight back in their seat.
  await guests[0].reload();
  await expect(guests[0].locator('#over-title')).toBeVisible();

  await host.click('#play-again-btn');
  for (const page of pages) await expect(page.locator('#view-lobby')).toBeVisible();
  await expect(host.locator('#lobby-players .player')).toHaveCount(3);
});
