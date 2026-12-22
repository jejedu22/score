const { test } = require('node:test');
const assert = require('node:assert/strict');
const E = require('../engine');
const R = require('../robot');

const seeded = seed => () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);

test('robots : 4 robots jouent 300 donnes sans coup interdit', () => {
  let contracts = 0, made = 0, redeals = 0;
  for (let seed = 1; seed <= 300; seed++) {
    let d = E.newDeal(seed % 4, seeded(seed));
    while (d.phase === 'bidding') d = E.bid(d, d.turn, R.chooseBid(d, d.turn));
    if (d.phase === 'redeal') { redeals++; continue; }
    contracts++;
    while (d.phase === 'playing') {
      const c = R.chooseCard(d, d.turn);
      assert.ok(E.playableCards(d, d.turn).includes(c), `carte interdite ${c}`);
      d = E.play(d, d.turn, c);
    }
    if (d.result.made) made++;
  }
  // Les robots prennent souvent et réussissent la plupart de leurs contrats
  assert.ok(contracts > 100, `contrats : ${contracts}`);
  assert.ok(made / contracts > 0.5, `réussite : ${made}/${contracts}`);
  assert.equal(contracts + redeals, 300);
});

test('robot : enchères selon la main', () => {
  // Valet, 9, as et 10 de cœur, belote, as de pique : belle main à cœur
  const strong = ['JH', '9H', 'AH', '10H', 'KH', 'QH', 'AS', '7C'];
  const bid = R.bestBid(strong);
  assert.equal(bid.trump, 'H');
  assert.ok(bid.value >= 120);
  assert.equal(R.bestBid(['7H', '8S', '7D', '8C', 'QS', '9D', '8D', '7S']), null);
  // Quatre as et leurs dix : sans atout
  assert.equal(R.bestBid(['AS', '10S', 'AH', '10H', 'AD', '10D', 'AC', '10C']).trump, 'SA');
  // Le robot ne surcoinche pas et passe quand il ne peut pas monter
  const d = { ...E.newDeal(0, seeded(3)), surcoinche: [1], turn: 1, contract: { seat: 1, value: 100, trump: 'S' }, coinche: 2 };
  assert.deepEqual(R.chooseBid(d, 1), { type: 'pass' });
});

test('robot : partenaire maître en dernier → il charge ; sinon il prend le moins cher', () => {
  const d = { ...E.newDeal(0, seeded(1)), phase: 'playing', contract: { seat: 0, value: 80, trump: 'S' }, coinche: 1,
    hands: [[], [], [], ['10H', '7H', 'KS', '8D']], start: [[], [], [], []], tricks: [], announces: [],
    trick: [{ seat: 0, card: '9H' }, { seat: 1, card: 'AH' }, { seat: 2, card: '8H' }], turn: 3 };
  // L'adversaire 1 a l'as : 3 (partenaire de 1) est maître… non : 3 est partenaire de 1 → il charge le 10
  assert.equal(R.chooseCard(d, 3), '10H');
  const e = { ...d, trick: [{ seat: 0, card: 'AH' }, { seat: 1, card: '9H' }, { seat: 2, card: '8H' }] };
  // Adversaire maître avec l'as : 3 ne peut pas prendre à cœur → petite carte
  assert.equal(R.chooseCard(e, 3), '7H');
});

test('niveaux : débutant et expert jouent des coups permis ; l\'expert respecte ce qu\'il a vu', () => {
  for (const level of ['debutant', 'expert']) {
    for (let seed = 1; seed <= (level === 'expert' ? 6 : 100); seed++) {
      const rng = seeded(seed + 1000);
      let d = E.newDeal(seed % 4, seeded(seed));
      while (d.phase === 'bidding') d = E.bid(d, d.turn, R.chooseBid(d, d.turn, level, rng));
      if (d.phase === 'redeal') continue;
      while (d.phase === 'playing') {
        const c = R.chooseCard(d, d.turn, level, rng);
        assert.ok(E.playableCards(d, d.turn).includes(c), `${level} : carte interdite ${c}`);
        d = E.play(d, d.turn, c);
      }
    }
  }
  // Coupes observées : la place 1 n'a pas fourni cœur et n'a pas coupé alors que 0 était maître
  const d = { contract: { seat: 0, value: 80, trump: 'S' }, tricks: [{ plays: [{ seat: 0, card: 'AH' }, { seat: 1, card: '7D' }, { seat: 2, card: '7H' }, { seat: 3, card: '8H' }], winner: 0 }], trick: [] };
  const v = R.voids(d);
  assert.ok(v[1].has('H') && v[1].has('S'));
  assert.equal(v[3].size, 0);
  assert.deepEqual(R.LEVELS, ['debutant', 'confirme', 'expert']);
});
