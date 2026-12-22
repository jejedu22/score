const { test } = require('node:test');
const assert = require('node:assert/strict');
const E = require('../engine');

// Générateur pseudo-aléatoire reproductible
const seeded = seed => () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
// Donne avec des mains imposées, prête à jouer
function withHands(hands, contract, extra = {}) {
  const d = E.newDeal(3, seeded(1));
  return { ...d, hands: hands.map(h => [...h]), start: hands.map(h => [...h]), phase: 'playing', turn: 0, contract, ...extra };
}
const C = (seat, value, trump) => ({ seat, value, trump });

test('distribution : 32 cartes différentes, 8 par joueur, le joueur à gauche du donneur parle', () => {
  const d = E.newDeal(2, seeded(7));
  assert.equal(new Set(d.hands.flat()).size, 32);
  assert.ok(d.hands.every(h => h.length === 8));
  assert.equal(d.turn, 3);
});

test('valeurs : chaque barème fait 152 points de cartes', () => {
  const deck = E.SUITS.flatMap(s => E.RANKS.map(r => r + s));
  for (const t of E.TRUMPS) assert.equal(deck.reduce((n, c) => n + E.cardValue(c, t), 0), 152, t);
});

test('enchères : monter, coincher, surcoincher, tout le monde passe', () => {
  let d = E.newDeal(3, seeded(2));   // 0 parle
  assert.throws(() => E.bid(d, 1, { type: 'pass' }), /pas à vous/);
  assert.equal(E.biddingOptions(d, 0).coinche, false);
  d = E.bid(d, 0, { type: 'bid', value: 80, trump: 'H' });
  assert.throws(() => E.bid(d, 1, { type: 'bid', value: 80, trump: 'S' }), /trop basse/);
  assert.throws(() => E.bid(d, 1, { type: 'bid', value: 90, trump: 'X' }), /atout/);
  d = E.bid(d, 1, { type: 'bid', value: 100, trump: 'TA' });
  assert.equal(E.biddingOptions(d, 2).coinche, true);
  d = E.bid(d, 2, { type: 'pass' });
  assert.equal(E.biddingOptions(d, 3).coinche, false);   // partenaire du preneur
  d = E.bid(d, 3, { type: 'pass' });
  // 0 coinche : l'équipe du preneur (1 puis 3) peut surcoincher
  d = E.bid(d, 0, { type: 'coinche' });
  assert.equal(d.turn, 1);
  assert.deepEqual(E.biddingOptions(d, 1), { bid: [], coinche: false, surcoinche: true, pass: true });
  d = E.bid(d, 1, { type: 'pass' });
  assert.equal(d.turn, 3);
  d = E.bid(d, 3, { type: 'surcoinche' });
  assert.deepEqual([d.phase, d.coinche, d.contract.value, d.contract.trump, d.turn], ['playing', 4, 100, 'TA', 0]);

  // Après une enchère et trois passes, la parole revient au preneur ; il passe : on joue.
  // Quatre passes sans enchère : on redistribue
  let e = E.newDeal(0, seeded(3));
  e = E.bid(e, 1, { type: 'bid', value: 250, trump: 'SA' });
  assert.deepEqual(E.biddingOptions(e, 2).bid, []);   // rien au-dessus du capot
  for (const s of [2, 3, 0]) e = E.bid(e, s, { type: 'pass' });
  assert.deepEqual([e.phase, e.turn], ['bidding', 1]);
  e = E.bid(e, 1, { type: 'pass' });
  assert.equal(e.phase, 'playing');
  let f = E.newDeal(0, seeded(4));
  for (const s of [1, 2, 3, 0]) f = E.bid(f, s, { type: 'pass' });
  assert.equal(f.phase, 'redeal');
});

test('enchères : le dernier enchérisseur peut monter sur lui-même dans une autre couleur', () => {
  let d = E.newDeal(3, seeded(2));   // 0 parle
  d = E.bid(d, 0, { type: 'bid', value: 80, trump: 'H' });
  for (const s of [1, 2, 3]) d = E.bid(d, s, { type: 'pass' });
  // La parole revient à 0 : 90 cœur refusé (même couleur), 90 sans atout accepté ; pas de coinche sur soi-même
  const o = E.biddingOptions(d, 0);
  assert.deepEqual([d.phase, d.turn, o.coinche, o.trumps], ['bidding', 0, false, ['S', 'D', 'C', 'TA', 'SA']]);
  assert.throws(() => E.bid(d, 0, { type: 'bid', value: 90, trump: 'H' }), /changez de couleur/);
  d = E.bid(d, 0, { type: 'bid', value: 90, trump: 'SA' });
  assert.deepEqual([d.contract.value, d.contract.trump, d.turn], [90, 'SA', 1]);
  // Les autres peuvent de nouveau parler (toutes couleurs) ; s'ils passent, la parole revient encore à 0
  assert.equal(E.biddingOptions(d, 1).trumps.length, 6);
  for (const s of [1, 2, 3]) d = E.bid(d, s, { type: 'pass' });
  assert.equal(d.turn, 0);
  d = E.bid(d, 0, { type: 'pass' });
  assert.deepEqual([d.phase, d.contract.value, d.contract.trump, d.turn], ['playing', 90, 'SA', 0]);
  // Le partenaire du preneur monte : la parole ne revient pas « sur soi-même » pour lui
  let p = E.newDeal(3, seeded(5));
  p = E.bid(p, 0, { type: 'bid', value: 80, trump: 'H' });
  p = E.bid(p, 1, { type: 'pass' });
  p = E.bid(p, 2, { type: 'bid', value: 90, trump: 'H' });
  assert.equal(E.biddingOptions(p, 3).trumps.length, 6);
  for (const s of [3, 0, 1]) p = E.bid(p, s, { type: 'pass' });
  assert.equal(p.turn, 2);
  assert.ok(!E.biddingOptions(p, 2).trumps.includes('H'));
});

test('cartes autorisées : fournir, monter à l\'atout', () => {
  const hands = [['7H', 'AH', '9S', 'JS', '8D', 'QC', 'KC', '7C'], ['8H', 'KH', '10S', '7S', '9D', 'AC', '10C', '8C'],
    ['QH', 'JH', 'AS', '8S', 'AD', '10D', '9C', 'JC'], ['9H', '10H', 'KS', 'QS', 'KD', 'QD', 'JD', '7D']];
  // Atout pique ; 0 entame à cœur : chacun fournit cœur
  let d = withHands(hands, C(0, 80, 'S'));
  assert.equal(E.playableCards(d, 1).length, 0);   // pas son tour
  d = E.play(d, 0, 'AH');
  assert.deepEqual(E.playableCards(d, 1).sort(), ['8H', 'KH']);
  assert.throws(() => E.play(d, 1, '10S'), /pas autorisée/);
  assert.throws(() => E.play(d, 2, 'QH'), /pas à vous/);
  // Atout demandé (9) : personne ne peut le battre sauf le valet ; on fournit
  let t = withHands(hands, C(0, 80, 'S'));
  t = E.play(t, 0, '9S');
  assert.deepEqual(E.playableCards(t, 1).sort(), ['10S', '7S']);
  t = E.play(t, 1, '7S');
  assert.deepEqual(E.playableCards(t, 2).sort(), ['8S', 'AS']);
  // Atout demandé (8) : il faut monter
  let m = withHands(hands, C(2, 80, 'S'), { turn: 2 });
  m = E.play(m, 2, '8S');
  assert.deepEqual(E.playableCards(m, 3).sort(), ['KS', 'QS']);
  m = E.play(m, 3, 'QS');
  assert.deepEqual(E.playableCards(m, 0).sort(), ['9S', 'JS']);   // les deux battent la dame
});

test('sans la couleur : couper, surcouper sinon pisser ; partenaire maître : libre', () => {
  const D = ['7D', '8D', '9D', '10D', 'JD', 'QD', 'KD'];
  const hands = (one, two) => [['AD', '7H', '8H', '9H', '10H', 'QH', 'KH', 'AH'], one, two, ['AS', ...D]];
  // 0 entame l'as de carreau ; 1 sans carreau, adversaire maître : doit couper
  let d = withHands(hands(['10S', '7C', '8C', '9C', '10C', 'JC', 'QC', 'KC'], ['7S', '8S', '9S', 'JS', 'QS', 'KS', 'AC', 'JH']), C(0, 80, 'S'));
  d = E.play(d, 0, 'AD');
  assert.deepEqual(E.playableCards(d, 1), ['10S']);
  d = E.play(d, 1, '10S');
  // 2 sans carreau, coupé par le 10 : surcouper (9 ou valet)
  assert.deepEqual(E.playableCards(d, 2).sort(), ['9S', 'JS']);
  // Coupé par le valet : impossible de surcouper → un atout quand même (pisser), pas de défausse
  let p = withHands(hands(['JS', '7C', '8C', '9C', '10C', 'JC', 'QC', 'KC'], ['7S', '8S', '9S', '10S', 'QS', 'KS', 'AC', 'JH']), C(0, 80, 'S'));
  p = E.play(p, 0, 'AD'); p = E.play(p, 1, 'JS');
  assert.deepEqual(E.playableCards(p, 2).sort(), ['10S', '7S', '8S', '9S', 'KS', 'QS'].sort());
  // Partenaire maître : 2 sans carreau joue ce qu'il veut
  let g = withHands([['AD', '7H', '8H', '9H', '10H', 'QH', 'KH', 'AH'], ['7D', '7C', '8C', '9C', '10C', 'JC', 'QC', 'KC'],
    ['7S', '8S', '9S', 'JS', 'QS', 'KS', 'AC', 'JH'], ['AS', '10S', '8D', '9D', '10D', 'JD', 'QD', 'KD']], C(0, 80, 'S'));
  g = E.play(g, 0, 'AD'); g = E.play(g, 1, '7D');
  assert.equal(E.playableCards(g, 2).length, 8);
  // Sans atout en main et sans la couleur : libre
  let k = withHands(hands(['7C', '8C', '9C', '10C', 'JC', 'QC', 'KC', 'AC'], ['7S', '8S', '9S', 'JS', 'QS', 'KS', '10S', 'JH']), C(0, 80, 'S'));
  k = E.play(k, 0, 'AD');
  assert.equal(E.playableCards(k, 1).length, 8);
});

test('tout atout : fournir et monter dans toutes les couleurs ; sans atout : fournir seulement', () => {
  const h = [['7H', 'AH', '9S', 'JS', '8D', 'QC', 'KC', '7C'], ['8H', 'JH', '10S', '7S', '9D', 'AC', '10C', '8C'],
    ['QH', '9H', 'AS', '8S', 'AD', '10D', '9C', 'JC'], ['KH', '10H', 'KS', 'QS', 'KD', 'QD', 'JD', '7D']];
  let ta = withHands(h, C(0, 100, 'TA'));
  ta = E.play(ta, 0, 'AH');
  assert.deepEqual(E.playableCards(ta, 1), ['JH']);   // le valet bat l'as, le 8 non
  ta = E.play(ta, 1, 'JH');
  assert.deepEqual(E.playableCards(ta, 2).sort(), ['9H', 'QH']);   // rien ne bat le valet : fournir
  let sa = withHands(h, C(0, 100, 'SA'));
  sa = E.play(sa, 0, '7H');
  assert.deepEqual(E.playableCards(sa, 1).sort(), ['8H', 'JH']);
  // Sans la couleur : libre (pas d'atout)
  const h2 = h.map(x => [...x]); h2[1] = ['10S', '7S', '9D', 'AC', '10C', '8C', 'QS', 'KS'];
  let s2 = withHands(h2, C(0, 100, 'SA'));
  s2 = E.play(s2, 0, '7H');
  assert.equal(E.playableCards(s2, 1).length, 8);
  // Gagnant : en sans atout, la plus forte de la couleur demandée (as > 10 > roi…)
  assert.equal(E.trickWinner([{ seat: 0, card: '10H' }, { seat: 1, card: 'AS' }, { seat: 2, card: 'AH' }, { seat: 3, card: 'JH' }], 'SA'), 2);
  assert.equal(E.trickWinner([{ seat: 0, card: 'AH' }, { seat: 1, card: '9H' }, { seat: 2, card: 'JS' }, { seat: 3, card: '10H' }], 'TA'), 1);
  assert.equal(E.trickWinner([{ seat: 0, card: 'AH' }, { seat: 1, card: '7S' }, { seat: 2, card: 'JH' }, { seat: 3, card: '10H' }], 'S'), 1);
});

test('donne complète au hasard : règles respectées, 162 points, résultat', () => {
  for (let seed = 1; seed <= 200; seed++) {
    const rng = seeded(seed);
    let d = E.newDeal(seed % 4, rng);
    const trump = E.TRUMPS[seed % 6];
    d = E.bid(d, d.turn, { type: 'bid', value: [80, 90, 100, 160, 250][seed % 5], trump });
    for (let i = 0; i < 4; i++) d = E.bid(d, d.turn, { type: 'pass' });
    while (d.phase === 'playing') {
      const ok = E.playableCards(d, d.turn);
      assert.ok(ok.length > 0);
      d = E.play(d, d.turn, ok[Math.floor(rng() * ok.length)]);
    }
    const r = d.result;
    assert.equal(r.pts.a + r.pts.b, 162);
    assert.equal(r.tricks.a + r.tricks.b, 8);
    assert.equal(r.points, r.pts[r.taker]);
    if (r.contract === 250) assert.equal(r.made, r.tricks[r.taker] === 8);
    else assert.equal(r.made, r.points + r.belote >= r.contract);
  }
});

test('belote : seulement pour atteindre le contrat (0 à 80, 10 à 90, 20 au-delà), au preneur', () => {
  assert.deepEqual([80, 90, 100, 160].map(E.beloteValue), [0, 10, 20, 20]);
  assert.deepEqual(E.beloteSuits(['KH', 'QH', 'KS', 'QS', '7D'], 'H'), ['H']);
  assert.deepEqual(E.beloteSuits(['KH', 'QH', 'KS', 'QS', '7D'], 'TA'), ['S', 'H']);
  assert.deepEqual(E.beloteSuits(['KH', 'QH'], 'SA'), []);
  // Fin de donne fabriquée : l'équipe a (preneur 0, belote cœur) fait 85 → réussit 100 grâce à la belote (+20)
  const tricks = [];
  const d = { contract: C(0, 100, 'H'), coinche: 1, start: [['KH', 'QH'], [], [], []], tricks };
  // 8 plis : 85 points pour a, 77 pour b (sans s'occuper de la légalité)
  const deck = ['JH', '9H', 'AH', '10H', 'AS', '10S', 'KS', 'QS', 'AD', '10D', 'KD', 'QD', 'AC', '10C', 'KC', 'QC',
    'JS', 'JD', 'JC', '9S', '8S', '7S', '9D', '8D', '7D', '9C', '8C', '7C', 'KH', 'QH', '8H', '7H'];
  for (let i = 0; i < 8; i++) tricks.push({ plays: deck.slice(4 * i, 4 * i + 4).map((card, k) => ({ seat: k, card })), winner: 0 });
  let r = E.dealResult(d);
  assert.equal(r.pts.a, 162);
  // Répartition manuelle : plis 0 et 6 à b
  tricks[1].winner = 1; tricks[2].winner = 3; tricks[3].winner = 1;
  r = E.dealResult(d);
  const a = r.pts.a;
  assert.equal(r.belote, 20);
  assert.equal(r.made, a + 20 >= 100);
  // Même jeu à 80 : la belote ne compte pas
  r = E.dealResult({ ...d, contract: C(0, 80, 'H') });
  assert.equal(r.belote, 0);
  // Belote chez la défense : ne compte pas pour le preneur
  r = E.dealResult({ ...d, start: [[], ['KH', 'QH'], [], []] });
  assert.equal(r.belote, 0);
});

test('annonces belote / rebelote en jouant le roi et la dame', () => {
  const h = [['KH', 'QH', '7S', '8S', '9S', '10S', 'JS', 'QS'], ['7H', '8H', '9H', '10H', 'JH', 'AH', 'KS', 'AS'],
    ['7D', '8D', '9D', '10D', 'JD', 'QD', 'KD', 'AD'], ['7C', '8C', '9C', '10C', 'JC', 'QC', 'KC', 'AC']];
  let d = withHands(h, C(0, 90, 'H'));
  d = E.play(d, 0, 'QH');
  assert.deepEqual(d.announces, [{ seat: 0, card: 'QH', text: 'Belote' }]);
});
