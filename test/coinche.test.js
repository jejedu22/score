const { test } = require('node:test');
const assert = require('node:assert/strict');
const C = require('../public/coinche');

const points = { count: 'points', rounding: true };
const exact = { count: 'points', rounding: false };
const bid = { count: 'contract', rounding: true };

test('enchère + points faits : contrat réussi, défense calculée automatiquement', () => {
  // A prend 100, fait 107 → arrondi 110 ; défense 50 (total 160)
  assert.deepEqual(C.scoreDeal({ taker: 'a', contract: 100, points: 107 }, points), { pa: 210, pb: 50, made: true });
  // Sans arrondi : 107 et 55 (total 162)
  assert.deepEqual(C.scoreDeal({ taker: 'a', contract: 100, points: 107 }, exact), { pa: 207, pb: 55, made: true });
  // Le preneur est B
  assert.deepEqual(C.scoreDeal({ taker: 'b', contract: 80, points: 92 }, points), { pa: 70, pb: 170, made: true });
});

test('chute : la défense marque 160 + contrat (× coinche)', () => {
  assert.deepEqual(C.scoreDeal({ taker: 'a', contract: 120, points: 100 }, points), { pa: 0, pb: 280, made: false });
  assert.deepEqual(C.scoreDeal({ taker: 'a', contract: 120, coinche: 2, points: 100 }, points), { pa: 0, pb: 400, made: false });
  assert.deepEqual(C.scoreDeal({ taker: 'a', contract: 120, points: 100 }, exact), { pa: 0, pb: 282, made: false });
});

test('belote : +20 à l’équipe qui l’annonce, et compte pour atteindre le contrat', () => {
  // A prend 100, fait 85 + belote 20 = 105 → réussi
  assert.deepEqual(C.scoreDeal({ taker: 'a', contract: 100, points: 85, belote: 'a' }, points), { pa: 210, pb: 70, made: true });
  // Belote à la défense : gardée même si le preneur chute
  assert.deepEqual(C.scoreDeal({ taker: 'a', contract: 100, points: 85, belote: 'b' }, points), { pa: 0, pb: 280, made: false });
});

test('enchère seule : le contrat (× coinche) au preneur, ou à la défense s’il chute', () => {
  assert.deepEqual(C.scoreDeal({ taker: 'a', contract: 110, coinche: 2, made: true }, bid), { pa: 220, pb: 0, made: true });
  // Chute : la défense marque seulement le contrat (pas 160 + contrat) ; la belote ne rapporte rien
  assert.deepEqual(C.scoreDeal({ taker: 'b', contract: 110, made: false, belote: 'b' }, bid), { pa: 110, pb: 0, made: false });
  assert.deepEqual(C.scoreDeal({ taker: 'a', contract: 100, made: true, belote: 'a' }, bid), { pa: 100, pb: 0, made: true });
  assert.deepEqual(C.scoreDeal({ taker: 'a', contract: 100, made: true, belote: 'b' }, bid), { pa: 100, pb: 0, made: true });
  assert.deepEqual(C.scoreDeal({ taker: 'a', contract: 110, coinche: 4, made: false }, bid), { pa: 0, pb: 440, made: false });
  assert.deepEqual(C.scoreDeal({ taker: 'a', contract: 250, made: false }, bid), { pa: 0, pb: 250, made: false });
});

test('capot : déclaré fait ou chuté, même en décompte des points', () => {
  assert.deepEqual(C.scoreDeal({ taker: 'a', contract: 250, made: true }, points), { pa: 250, pb: 0, made: true });
  assert.deepEqual(C.scoreDeal({ taker: 'a', contract: 250, made: false }, points), { pa: 0, pb: 410, made: false });
});

test('vérification des donnes', () => {
  assert.equal(C.checkDeal({ taker: 'a', contract: 100, points: 90 }, points), null);
  assert.match(C.checkDeal({ taker: 'x', contract: 100, points: 90 }, points), /pris/);
  assert.match(C.checkDeal({ taker: 'a', contract: 95, points: 90 }, points), /Contrat/);
  assert.match(C.checkDeal({ taker: 'a', contract: 100, points: 170 }, points), /162/);
  assert.match(C.checkDeal({ taker: 'a', contract: 100 }, bid), /fait ou chuté/);
  assert.equal(C.checkDeal({ taker: 'a', contract: 250, made: true }, points), null);
});

test('fin de partie : en points ou en nombre de donnes, pas d’égalité en phase finale', () => {
  const pts = { type: 'points', value: 1000 };
  assert.equal(C.isOver(990, 400, 6, pts), false);
  assert.equal(C.isOver(1010, 400, 7, pts), true);
  assert.equal(C.isOver(1010, 1010, 9, pts), false);          // égalité au-delà de l'objectif : on continue
  const rounds = { type: 'rounds', value: 4 };
  assert.equal(C.isOver(500, 300, 3, rounds), false);
  assert.equal(C.isOver(500, 500, 4, rounds), true);           // égalité admise hors phase finale
  assert.equal(C.isOver(500, 500, 4, rounds, true), false);    // phase finale : donne supplémentaire
});

test('table de 5 : rotation, chacun passe une fois et joue une fois avec chacun', () => {
  const P = ['a1', 'a2', 'b1', 'b2', 'x'];
  assert.deepEqual(C.fiveSeats(P, 0), { out: 'x', a: ['a1', 'a2'], b: ['b1', 'b2'] });
  const outs = new Set(), pairs = new Set();
  for (let k = 0; k < 5; k++) {
    const s = C.fiveSeats(P, k);
    outs.add(s.out);
    assert.deepEqual(new Set([s.out, ...s.a, ...s.b]).size, 5);
    for (const t of [s.a, s.b]) pairs.add([...t].sort().join('|'));
  }
  assert.equal(outs.size, 5);
  assert.equal(pairs.size, 10);
  assert.deepEqual(C.fiveSeats(P, 5), C.fiveSeats(P, 0));   // le cycle recommence
});

test('table de 5 : celui qui passe ne marque rien, fin de partie, vainqueurs', () => {
  const P = ['a1', 'a2', 'b1', 'b2', 'x'];
  // Donne 0 : a1 & a2 marquent 100 ; donne 1 : b1 & x marquent 200 (a1 passe)
  const t = C.fiveTotals(P, [{ pa: 100, pb: 0 }, { pa: 200, pb: 0 }]);
  assert.deepEqual(t.a1, { raw: 100, played: 1, score: 100 });   // a1 passe la donne 1 : rien de plus
  assert.deepEqual(t.x, { raw: 200, played: 1, score: 200 });    // x passe la donne 0 : rien
  assert.deepEqual(t.a2, { raw: 100, played: 2, score: 100 });
  // Fin en donnes : multiple de 5 le plus proche
  assert.deepEqual([C.fiveRounds(8), C.fiveRounds(12), C.fiveRounds(13), C.fiveRounds(2)], [10, 10, 15, 5]);
  const deals = n => Array.from({ length: n }, () => ({ pa: 100, pb: 60 }));
  assert.equal(C.fiveOver(P, deals(9), { type: 'rounds', value: 8 }), false);
  assert.equal(C.fiveOver(P, deals(10), { type: 'rounds', value: 8 }), true);
  // Fin en points : seulement en fin de tour complet (multiple de 5 donnes)
  assert.equal(C.fiveOver(P, deals(6), { type: 'points', value: 100 }), false);
  assert.equal(C.fiveOver(P, deals(5), { type: 'points', value: 100 }), true);
  assert.equal(C.fiveOver(P, deals(5), { type: 'points', value: 1000 }), false);
  // Vainqueurs : les 2 meilleurs ; égalité avec le 3e → seuls ceux au-dessus
  assert.deepEqual(C.fiveWinners({ a: 900, b: 700, c: 500, d: 100, e: 0 }), ['a', 'b']);
  assert.deepEqual(C.fiveWinners({ a: 900, b: 700, c: 700, d: 100, e: 0 }), ['a']);
});

test('table de 5 en places fixes : vis-à-vis, chacun passe une fois', () => {
  const P = ['a1', 'a2', 'b1', 'b2', 'x'];
  assert.deepEqual(C.fixedOrder(P), ['a1', 'b1', 'a2', 'b2', 'x']);
  assert.deepEqual(C.fiveSeats(P, 0, 'fixed'), { out: 'x', a: ['a1', 'a2'], b: ['b1', 'b2'] });
  const S = C.fixedOrder(P), outs = new Set(), pairs = {};
  for (let k = 0; k < 5; k++) {
    const s = C.fiveSeats(P, k, 'fixed');
    outs.add(s.out);
    // Partenaires face à face : jamais voisins autour de la table
    for (const [x, y] of [s.a, s.b]) {
      const gap = Math.abs(S.indexOf(x) - S.indexOf(y));
      assert.ok(gap === 2 || gap === 3, `${x} et ${y} ne doivent pas être voisins`);
      const k2 = [x, y].sort().join('|');
      pairs[k2] = (pairs[k2] ?? 0) + 1;
    }
  }
  assert.equal(outs.size, 5);
  assert.deepEqual(Object.values(pairs), Array(5).fill(2));   // 5 paires de vis-à-vis, 2 fois chacune
});

test('table de 6 : rotation, plan de table, nombre de donnes, vainqueur', () => {
  const T = [['a1', 'a2'], ['b1', 'b2'], ['c1', 'c2']];
  assert.deepEqual([0, 1, 2, 3].map(k => { const s = C.sixSeats(T, k); return [s.a[0], s.b[0], s.out[0]]; }),
    [['a1', 'b1', 'c1'], ['b1', 'c1', 'a1'], ['c1', 'a1', 'b1'], ['a1', 'b1', 'c1']]);
  // Plan : partenaires face à face (3 places d'écart), les 4 joueurs restants alternent
  const order = C.sixOrder(T);
  assert.deepEqual(order, ['a1', 'b1', 'c1', 'a2', 'b2', 'c2']);
  for (const [x, y] of T) assert.equal((order.indexOf(y) - order.indexOf(x) + 6) % 6, 3);
  assert.deepEqual([C.sixRounds(4), C.sixRounds(8), C.sixRounds(10), C.sixRounds(1)], [3, 9, 9, 3]);
  assert.equal(C.sixWinner([300, 200, 100]), 0);
  assert.equal(C.sixWinner([200, 300, 300]), -1);
});
