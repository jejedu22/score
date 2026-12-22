const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const score = require('../../server');
const jeu = require('../server');

// Une application de score et un serveur de jeu, chacun sur un port libre
let servers = [];
const listen = s => new Promise(r => s.listen(0, '127.0.0.1', () => { servers.push(s); r(`http://127.0.0.1:${s.address().port}`); }));
afterEach(async () => {
  for (const s of servers) { s.closeAllConnections(); s.close(); }
  servers = [];
});
const seeded = seed => () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);

async function setup({ pin } = {}) {
  const scoreUrl = await listen(score.createApp(score.openDb(':memory:'), { adminPin: pin }));
  const base = await listen(jeu.createApp(jeu.openDb(':memory:'), { scoreUrl, adminPin: pin, rng: seeded(42), nextDealMs: 30 }));
  const S = async (method, url, body) => {
    const r = await fetch(scoreUrl + url, { method, headers: { 'Content-Type': 'application/json', ...(pin ? { 'X-Admin-Pin': pin } : {}) },
      body: body && JSON.stringify(body) });
    return r.json();
  };
  const ev = (await S('POST', '/api/events', { name: 'En ligne' })).created;
  await S('PATCH', `/api/events/${ev}`, { settings: { entry: 'deals', endType: 'rounds', endValue: 2, count: 'points' } });
  let st;
  for (const n of ['Alice', 'Bruno', 'Chloé', 'David', 'Emma']) st = await S('POST', `/api/events/${ev}/players`, { name: n });
  const id = n => st.players.find(p => p.name === n).id;
  st = await S('POST', '/api/games', { eventId: ev, a: [id('Alice'), id('Chloé')], b: [id('Bruno'), id('David')] });
  const gameId = st.games[0].id;
  return { scoreUrl, base, S, ev, id, gameId };
}

// Un téléphone : son cookie, ses requêtes, son flux temps réel (dernière vue reçue)
function device(base) {
  let cookie = '';
  const call = async (method, url, body, headers = {}) => {
    const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', cookie, ...headers }, body: body && JSON.stringify(body) });
    const set = r.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: r.status, data: await r.json() };
  };
  const phone = { call, view: null, waiters: [] };
  phone.open = async gameId => {
    const r = await fetch(`${base}/api/tables/${gameId}/stream`, { headers: { cookie } });
    const reader = r.body.getReader(), dec = new TextDecoder();
    let buf = '';
    (async () => {
      for (;;) {
        const { value, done } = await reader.read().catch(() => ({ done: true }));
        if (done) return;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
          const line = chunk.split('\n').find(l => l.startsWith('data: '));
          if (!line) continue;
          phone.view = JSON.parse(line.slice(6));
          phone.waiters = phone.waiters.filter(w => !w(phone.view));
        }
      }
    })();
    phone.close = () => reader.cancel();
  };
  // Attend une vue qui vérifie la condition
  phone.until = (cond, ms = 3000) => new Promise((resolve, reject) => {
    if (phone.view && cond(phone.view)) return resolve(phone.view);
    const timer = setTimeout(() => reject(new Error('délai dépassé : ' + JSON.stringify(phone.view)?.slice(0, 300))), ms);
    phone.waiters.push(v => (cond(v) ? (clearTimeout(timer), resolve(v), true) : false));
  });
  return phone;
}

test('association téléphone ↔ joueur : définitive, unique, dissociation par l\'organisateur', async () => {
  const { base, ev, id } = await setup({ pin: '1234' });
  const p1 = device(base), p2 = device(base);
  let r = await p1.call('GET', `/api/events/${ev}`);
  assert.equal(r.data.players.length, 5);
  assert.equal(r.data.me, null);
  assert.equal(r.data.games.length, 1);
  assert.equal((await p1.call('POST', `/api/events/${ev}/claim`, { player: 'ffffffffff' })).status, 400);
  assert.equal((await p1.call('POST', `/api/events/${ev}/claim`, { player: id('Alice') })).status, 200);
  assert.equal((await p1.call('POST', `/api/events/${ev}/claim`, { player: id('Bruno') })).status, 409);   // pas de changement
  await p2.call('GET', `/api/events/${ev}`);
  assert.equal((await p2.call('POST', `/api/events/${ev}/claim`, { player: id('Alice') })).status, 409);   // déjà pris
  r = await p1.call('GET', `/api/events/${ev}`);
  assert.equal(r.data.meName, 'Alice');
  assert.equal(r.data.games[0].mine, true);
  assert.equal(r.data.players.find(p => p.name === 'Alice').claimed, true);
  // Organisateur
  assert.equal((await p2.call('GET', `/api/events/${ev}/claims`)).status, 401);
  assert.equal((await p2.call('GET', `/api/events/${ev}/claims`, undefined, { 'X-Admin-Pin': '0000' })).status, 401);
  r = await p2.call('GET', `/api/events/${ev}/claims`, undefined, { 'X-Admin-Pin': '1234' });
  assert.deepEqual(r.data.map(c => c.name), ['Alice']);
  assert.equal((await p2.call('DELETE', `/api/events/${ev}/claims/${id('Alice')}`, undefined, { 'X-Admin-Pin': '1234' })).status, 200);
  assert.equal((await p1.call('GET', `/api/events/${ev}`)).data.me, null);
  assert.equal((await p2.call('POST', `/api/events/${ev}/claim`, { player: id('Alice') })).status, 200);
  // Écriture sans JSON refusée
  const raw = await fetch(`${base}/api/events/${ev}/claim`, { method: 'POST', body: 'x' });
  assert.equal(raw.status, 415);
});

test('partie en ligne : 4 téléphones, cartes privées, enchères, jeu, donnes enregistrées jusqu\'à la fin', async () => {
  const { base, S, ev, id, gameId } = await setup();
  const names = ['Alice', 'Bruno', 'Chloé', 'David'];   // places 0 à 3 (Alice & Chloé contre Bruno & David)
  const phones = names.map(() => device(base));
  for (const [i, n] of names.entries()) {
    await phones[i].call('GET', `/api/events/${ev}`);
    await phones[i].call('POST', `/api/events/${ev}/claim`, { player: id(n) });
  }
  // Spectateur : Emma (pas à cette table) ; un téléphone non associé
  const emma = device(base);
  await emma.call('GET', `/api/events/${ev}`);
  await emma.call('POST', `/api/events/${ev}/claim`, { player: id('Emma') });

  for (const p of phones.slice(0, 3)) await p.open(gameId);
  let v = await phones[0].until(x => x.seats.filter(s => s.joined).length === 3);
  assert.equal(v.status, 'waiting');
  assert.equal(v.me, 0);
  await phones[3].open(gameId);
  v = await phones[0].until(x => x.status === 'playing');
  assert.equal(v.hand.length, 8);
  await emma.open(gameId);
  const spect = await emma.until(x => x.status === 'playing');
  assert.equal(spect.me, null);
  assert.equal(spect.hand, null);
  assert.ok(!JSON.stringify(spect).includes('"start":[['));   // aucune main visible
  // Chacun ne voit que ses cartes, et les 4 mains sont différentes
  const hands = await Promise.all(phones.map(p => p.until(x => x.hand?.length === 8).then(x => x.hand)));
  assert.equal(new Set(hands.flat()).size, 32);
  assert.equal((await emma.call('POST', `/api/tables/${gameId}/action`, { type: 'pass' })).status, 403);

  // Joue une donne complète : le premier à parler prend 80 à cœur, les autres passent ; on joue la 1re carte permise
  async function playDeal() {
    const start = (await phones[0].until(x => x.status === 'playing' && x.phase === 'bidding')).dealNo;
    let bids = 0;
    for (let guard = 0; guard < 200; guard++) {
      const views = phones.map(p => p.view);
      const cur = views[0];
      if (cur.status !== 'playing' || cur.dealNo !== start) break;
      const seat = cur.turn, p = phones[seat];
      const mine = await p.until(x => x.turn === seat && x.phase === cur.phase && (x.phase === 'bidding' ? !!x.options : x.playable.length > 0));
      let r;
      if (mine.phase === 'bidding') {
        if (bids === 0) {
          // Pas son tour : refusé
          assert.equal((await phones[(seat + 1) % 4].call('POST', `/api/tables/${gameId}/action`, { type: 'pass' })).status, 400);
          r = await p.call('POST', `/api/tables/${gameId}/action`, { type: 'bid', value: 80, trump: 'H' });
        } else r = await p.call('POST', `/api/tables/${gameId}/action`, { type: 'pass' });
        bids++;
      } else {
        const bad = mine.hand.find(c => !mine.playable.includes(c));
        if (bad) assert.equal((await p.call('POST', `/api/tables/${gameId}/action`, { type: 'play', card: bad })).status, 400);
        r = await p.call('POST', `/api/tables/${gameId}/action`, { type: 'play', card: mine.playable[0] });
      }
      assert.equal(r.status, 200, JSON.stringify(r.data));
      await phones[0].until(x => x !== cur);
    }
    return phones[0].until(x => x.status === 'result' || x.status === 'finished');
  }
  v = await playDeal();
  assert.equal(v.status, 'result');
  assert.equal(v.result.saved, true);
  assert.equal(v.start.length, 4);   // mains de départ montrées en fin de donne
  // Donne enregistrée sur la feuille de points, avec les règles du jeu en ligne
  let st = await S('GET', `/api/state?game=${gameId}`);
  let deals = st.deals.filter(d => d.gameId === gameId);
  assert.equal(deals.length, 1);
  assert.equal(deals[0].contract, 80);
  assert.equal(deals[0].made, v.result.made);
  assert.deepEqual([deals[0].pa, deals[0].pb], [v.result.pa, v.result.pb]);
  assert.deepEqual(v.score, { a: v.result.pa, b: v.result.pb, n: 1 });
  // Donne suivante : quand les 4 sont prêts (ou après le délai)
  for (const p of phones) await p.call('POST', `/api/tables/${gameId}/action`, { type: 'ready' });
  await phones[0].until(x => x.dealNo === 2 && x.status === 'playing');
  v = await playDeal();
  // 2 donnes (réglage) : partie terminée sur l'application de score
  assert.equal(v.status, 'finished');
  st = await S('GET', `/api/state?game=${gameId}`);
  assert.notEqual(st.games.find(g => g.id === gameId).sa, null);
  assert.equal((await phones[0].call('POST', `/api/tables/${gameId}/action`, { type: 'ready' })).status, 409);
  for (const p of [...phones, emma]) p.close();
});

test('table de 5 ou partie inconnue : pas de jeu en ligne', async () => {
  const { base, S, ev, id } = await setup();
  const st = await S('POST', '/api/games', { eventId: ev, a: [id('Emma'), 'ffffffffff'], b: [id('Bruno'), id('David')] });
  assert.ok(st.error);
  const p = device(base);
  const r = await fetch(`${base}/api/tables/ffffffffff/stream`);
  assert.equal(r.status, 404);
  assert.equal((await p.call('POST', '/api/tables/ffffffffff/action', { type: 'pass' })).status, 404);
});
