/* Game page. The server sends one `state` event with this player's whole view of the game
   whenever anything changes, and render() draws it. The only things kept here are what the
   player is in the middle of choosing, and the round history. */
(() => {
  const { el, toast, deckPicker } = UI;
  const $ = (id) => document.getElementById(id);
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

  const code = decodeURIComponent(location.pathname.split('/').filter(Boolean).pop() || '').toUpperCase();
  const socket = io({ autoConnect: false });

  // Proves to the server that a rejoin under our name comes from this browser.
  let key = localStorage.getItem('playerKey');
  if (!key) {
    key = Math.random().toString(36).slice(2) + Date.now().toString(36);
    localStorage.setItem('playerKey', key);
  }

  let name = sessionStorage.getItem('playerName') || '';
  let state = null;
  let selected = [];     // ids of the hand cards picked so far, in play order
  let judging = null;    // index of the play the Czar has tapped
  let deadline = 0;      // when the play clock runs out, by this device's clock
  let busy = false;      // a play or a pick has been sent and not yet answered
  let picker = null;
  let tableSig = '';
  let tablePhase = '';
  let dingedRound = 0;
  const historyKey = `history:${code}`;
  let history = JSON.parse(sessionStorage.getItem(historyKey) || '[]');

  /* ---------- joining ---------- */

  function show(view) {
    for (const v of ['join', 'lobby', 'game', 'over']) $(`view-${v}`).hidden = v !== view;
  }

  function askName(message = '') {
    show('join');
    $('join-error').textContent = message;
    $('join-name').value = name || localStorage.getItem('playerName') || '';
    $('join-name').focus();
  }

  const join = () => socket.emit('join_game', { gameCode: code, playerName: name, key });

  $('join-form').addEventListener('submit', (e) => {
    e.preventDefault();
    name = $('join-name').value.trim();
    if (!name) return;
    sessionStorage.setItem('playerName', name);
    localStorage.setItem('playerName', name);
    if (socket.connected) join();
    else socket.connect();
  });

  socket.on('connect', join); // also runs after every reconnect, which is how a dropped player gets their seat back
  socket.on('disconnect', () => { $('offline').hidden = false; });

  socket.on('game_error', ({ message, event }) => {
    busy = false;
    if (event === 'join_game') {
      sessionStorage.removeItem('playerName');
      return askName(message);
    }
    toast(message, 'warning');
    render();
  });

  socket.on('state', (next) => {
    $('offline').hidden = true;
    if (!state || next.round !== state.round || next.status !== state.status) selected = [];
    if (!state || next.round !== state.round || next.phase !== state.phase) judging = null;
    if (next.phase === 'play') deadline = Date.now() + next.msLeft;
    busy = false;
    state = next;
    remember();
    render();
  });

  /* ---------- small pieces ---------- */

  /** A black card. Blanks are filled, in order, from `fills`; answers beyond the blanks follow the text. */
  function blackCard(card, fills = []) {
    const node = el('div', 'card black');
    const text = el('p', 'card-text');
    const parts = card.text.split(/_+/);
    const fill = (answer) => el('mark', 'fill', answer.replace(/\.$/, ''));
    parts.forEach((part, i) => {
      text.append(part);
      if (i < parts.length - 1) text.append(fills[i] ? fill(fills[i]) : el('span', 'blank'));
    });
    for (const answer of fills.slice(parts.length - 1)) text.append(' ', fill(answer));
    node.append(text);
    if (card.pick > 1) node.append(el('span', 'pick', card.pick === 3 ? 'Draw 2, pick 3' : `Pick ${card.pick}`));
    if (card.deck) node.append(deckInfo(card));
    return node;
  }

  /** The little "i" in a card's corner that says which deck it is from: hover it, or tap it on a phone. */
  function deckInfo(card) {
    const info = el('span', 'info', 'i');
    info.dataset.deck = card.deck;
    info.setAttribute('aria-label', `From the deck ${card.deck}`);
    info.addEventListener('click', (e) => {
      e.stopPropagation(); // a tap here is not a tap on the card
      info.classList.toggle('open');
    });
    return info;
  }

  function whiteCard(card, tag = 'div') {
    const node = el(tag, 'card white');
    if (card.text.length > 70) node.classList.add('long');
    node.append(el('span', 'card-text', card.text));
    if (card.deck) node.append(deckInfo(card));
    return node;
  }

  const texts = (cards) => (cards || []).map(c => c.text);
  const player = (id) => state.players.find(p => p.id === id);

  function ding() {
    try {
      const ctx = ding.ctx || (ding.ctx = new (window.AudioContext || window.webkitAudioContext)());
      [[880, 0], [1320, 0.15]].forEach(([freq, at]) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.3, ctx.currentTime + at);
        gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + at + 0.2);
        osc.connect(gain).connect(ctx.destination);
        osc.start(ctx.currentTime + at);
        osc.stop(ctx.currentTime + at + 0.2);
      });
    } catch (err) { /* no sound is fine */ }
  }

  /** Keep each finished round for the history panel (survives a refresh, not a new tab). */
  function remember() {
    if (state.status === 'lobby') history = [];
    const winner = state.phase === 'result' && state.submissions.find(s => s.playerId === state.winnerId);
    if (winner && !history.some(h => h.round === state.round)) {
      history.push({ round: state.round, black: state.blackCard, cards: winner.cards, winner: winner.playerName });
    }
    sessionStorage.setItem(historyKey, JSON.stringify(history));
  }

  /* ---------- rendering ---------- */

  function render() {
    if (!state) return;
    const me = player(state.you);
    if (state.status === 'lobby') renderLobby(me);
    else if (state.status === 'playing') renderGame(me);
    else renderOver(me);
    show(state.status === 'lobby' ? 'lobby' : state.status === 'playing' ? 'game' : 'over');
  }

  function playerRow(p, extras = []) {
    const li = el('li', 'player');
    li.classList.toggle('offline', !p.isConnected);
    li.classList.toggle('you', p.id === state.you);
    li.append(el('span', 'player-name', p.name));
    if (p.id === state.you) li.append(el('span', 'tag', 'you'));
    if (!p.isConnected) li.append(el('span', 'tag', 'offline'));
    li.append(...extras);
    return li;
  }

  function renderLobby(me) {
    const online = state.players.filter(p => p.isConnected).length;
    const host = state.players.find(p => p.isHost);
    $('lobby-code').textContent = code;
    $('lobby-players').replaceChildren(...state.players.map(p => playerRow(p, p.isHost ? [el('span', 'tag host', 'host')] : [])));

    const missing = Math.max(0, 3 - online);
    $('lobby-hint').textContent = missing
      ? `${plural(missing, 'more player')} needed. Send them the code or the invite link.`
      : me.isHost ? 'Everyone here? Start when you are ready.' : `Waiting for ${host ? host.name : 'the host'} to start the game.`;

    for (const btn of $('points').children) {
      btn.setAttribute('aria-pressed', Number(btn.dataset.points) === state.maxPoints);
      btn.disabled = !me.isHost;
    }
    if (picker) picker.set(new Set(state.deckIds), me.isHost);
    $('start-game-btn').hidden = !me.isHost;
    $('start-game-btn').disabled = missing > 0 || !state.deckIds.length;
  }

  function renderGame(me) {
    const s = state;
    const pick = s.blackCard.pick || 1;
    const isCzar = s.czarId === s.you;
    const czar = player(s.czarId);
    const canPlay = s.phase === 'play' && !isCzar && !s.yourPlay;
    const waiting = s.players.filter(p => p.isConnected && p.id !== s.czarId && !p.hasPlayed).length;
    const winner = s.phase === 'result' ? s.submissions.find(x => x.playerId === s.winnerId) : null;

    selected = canPlay ? selected.filter(id => s.hand.some(c => c.id === id)) : [];
    if (isCzar && s.phase === 'play' && dingedRound !== s.round) {
      dingedRound = s.round;
      ding();
    }

    $('round').textContent = s.round;
    $('round').dataset.phase = s.phase;
    $('target').textContent = `First to ${s.maxPoints}`;
    $('game-code').textContent = code;

    const ranked = [...s.players].sort((a, b) => b.score - a.score);
    $('players').replaceChildren(...ranked.map((p) => {
      const extras = [];
      if (p.id === s.czarId) extras.push(el('span', 'tag czar', 'Czar'));
      else if (s.phase === 'play' && p.hasPlayed) extras.push(el('span', 'tag', 'played'));
      extras.push(el('span', 'score', p.score));
      return playerRow(p, extras);
    }));

    // The black card reads as the sentence being built: by you while choosing, by the Czar's
    // tap while judging, by the winner once picked.
    let fills = [];
    if (s.phase === 'play') fills = s.yourPlay ? texts(s.yourPlay) : selected.map(id => s.hand.find(c => c.id === id).text);
    else if (s.phase === 'judge' && judging != null) fills = texts(s.submissions[judging].cards);
    else if (winner) fills = texts(winner.cards);
    $('black').replaceChildren(blackCard(s.blackCard, fills));

    let status;
    if (s.phase === 'play') {
      if (isCzar) status = waiting ? `You are the Card Czar this round. Waiting on ${plural(waiting, 'player')}.` : 'You are the Card Czar this round.';
      else if (s.yourPlay) status = waiting ? `Played. Waiting on ${plural(waiting, 'player')}.` : 'Played.';
      else status = pick > 1 ? `Pick ${pick} cards, in the order they fill the blanks.` : `${czar ? czar.name : 'The Czar'} is judging. Pick your best answer.`;
    } else if (s.phase === 'judge') {
      status = isCzar ? 'Read them out, then pick the winner.' : `${czar ? czar.name : 'The Czar'} is picking the winner.`;
    } else {
      status = winner ? `${winner.playerId === s.you ? 'You win' : `${winner.playerName} wins`} the round.` : 'Round over.';
    }
    $('status').textContent = status;

    renderTable(s, isCzar);
    $('pick-btn').hidden = !(isCzar && s.phase === 'judge' && judging != null);
    $('pick-btn').disabled = busy;

    $('hand-label').textContent = isCzar ? 'Your hand (you are judging, so you sit this one out)' : 'Your hand';
    $('hand').replaceChildren(...s.hand.map((card) => {
      const node = whiteCard(card, 'button');
      const order = selected.indexOf(card.id);
      node.type = 'button';
      node.disabled = !canPlay || busy;
      node.setAttribute('aria-pressed', order >= 0);
      if (order >= 0 && pick > 1) node.append(el('span', 'order', order + 1));
      node.addEventListener('click', () => {
        if (order >= 0) selected.splice(order, 1);
        else {
          if (selected.length >= pick) selected.shift();
          selected.push(card.id);
        }
        render();
      });
      return node;
    }));

    $('play-btn').hidden = !canPlay || selected.length !== pick;
    $('play-btn').disabled = busy;
    $('play-btn').textContent = pick > 1 ? 'Play these cards' : 'Play this card';
  }

  /** The middle of the table: face-down plays, then the plays to judge, then who played what. */
  function renderTable(s, isCzar) {
    const sig = JSON.stringify([s.round, s.phase, s.submissions, s.players.filter(p => p.hasPlayed).length, judging, busy]);
    if (sig === tableSig) return; // unchanged: leave it alone so the animations do not replay
    const entering = tablePhase !== `${s.round}:${s.phase}`;
    tablePhase = `${s.round}:${s.phase}`;
    tableSig = sig;
    const table = $('table');
    table.className = `table-area ${s.phase}${entering ? ' entering' : ''}`;

    if (s.phase === 'play') {
      const played = s.players.filter(p => p.hasPlayed).length;
      table.replaceChildren(...Array.from({ length: played }, () => el('div', 'card back')));
      return;
    }
    table.replaceChildren(...s.submissions.map((sub, i) => {
      const judgeable = s.phase === 'judge' && isCzar;
      const node = el(judgeable ? 'button' : 'div', 'play');
      node.append(...sub.cards.map(c => whiteCard(c)));
      if (judgeable) {
        node.type = 'button';
        node.disabled = busy;
        node.setAttribute('aria-pressed', judging === i);
        node.addEventListener('click', () => {
          judging = i;
          render();
        });
      }
      if (s.phase === 'result') {
        node.classList.toggle('winner', sub.playerId === s.winnerId);
        node.append(el('span', 'play-name', sub.playerName));
      }
      return node;
    }));
    if (s.phase === 'result' && s.status === 'playing') table.append(el('div', 'countdown'));
  }

  function renderOver(me) {
    const ranked = [...state.players].sort((a, b) => b.score - a.score);
    const champion = player(state.winnerId) || ranked[0];
    const host = state.players.find(p => p.isHost);
    const play = (state.submissions || []).find(s => s.playerId === state.winnerId);
    $('over-title').textContent = champion.id === state.you ? 'You win the game' : `${champion.name} wins the game`;
    $('over-black').replaceChildren(...(state.blackCard ? [blackCard(state.blackCard, play ? texts(play.cards) : [])] : []));
    $('final-scores').replaceChildren(...ranked.map(p => playerRow(p, [el('span', 'score', p.score)])));
    $('play-again-btn').hidden = !me.isHost;
    $('over-hint').textContent = me.isHost ? '' : `${host ? host.name : 'The host'} can start another game with the same players.`;
  }

  /* ---------- actions ---------- */

  $('points').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-points]');
    if (btn) socket.emit('update_settings', { maxPoints: Number(btn.dataset.points) });
  });

  $('start-game-btn').addEventListener('click', () => socket.emit('start_game'));
  $('play-again-btn').addEventListener('click', () => socket.emit('play_again'));

  $('copy-link-btn').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(location.href);
      toast('Invite link copied', 'success');
    } catch (err) {
      toast('Copying is blocked here. Share the address in your address bar instead.', 'warning');
    }
  });

  $('play-btn').addEventListener('click', () => {
    busy = true;
    socket.emit('play_cards', { cardIds: selected });
    render();
  });

  $('pick-btn').addEventListener('click', () => {
    busy = true;
    socket.emit('czar_pick_winner', { cardId: state.submissions[judging].cards[0].id });
    render();
  });

  $('history-btn').addEventListener('click', () => {
    $('history-list').replaceChildren(...(history.length ? [...history].reverse().map((h) => {
      const item = el('li', 'history-item');
      item.append(el('span', 'history-round', `Round ${h.round}, won by ${h.winner}`), blackCard(h.black, texts(h.cards)));
      return item;
    }) : [el('li', 'history-empty', 'No rounds finished yet. They are listed here as they are won.')]));
    $('history').showModal();
  });

  // The play clock. The server decides when time is up; this only shows it.
  setInterval(() => {
    const running = state && state.status === 'playing' && state.phase === 'play';
    $('timer').hidden = !running;
    if (!running) return;
    const left = Math.max(0, deadline - Date.now());
    $('timer-fill').style.width = `${Math.min(100, left / 900)}%`;
    $('timer').classList.toggle('low', left < 15000);
    $('timer-text').textContent = `${Math.ceil(left / 1000)}s`;
  }, 250);

  /* ---------- start ---------- */

  $('join-code').textContent = code;
  document.title = `${code} | HGS Cards`;
  fetch('/api/decks').then(r => r.json()).then((decks) => {
    picker = deckPicker($('lobby-decks'), decks, (deck, enabled) => socket.emit('toggle_deck', { deckId: deck.id, enabled }));
    render();
  }).catch(() => { $('lobby-decks').textContent = 'The decks could not be loaded.'; });

  if (name) socket.connect();
  else askName();
})();
