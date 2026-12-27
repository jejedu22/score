const { test } = require('node:test');
const assert = require('node:assert/strict');
const { plan: planAny, pairKey } = require('../planner');
// Tests historiques : tables de 4 et joueurs au repos (sans tables de 5)
const plan = (p, r, past, rng = Math.random) => planAny(p, r, past, rng, { fives: false });

const players = n => Array.from({ length: n }, (_, i) => `p${i}`);
const partners = rounds => rounds.flatMap(r => r.tables.flatMap(([a1, a2, b1, b2]) => [pairKey(a1, a2), pairKey(b1, b2)]));

test('chaque joueur apparaît une fois par tour, tables de 4', () => {
  for (const n of [4, 5, 7, 8, 10, 13]) {
    const { rounds } = plan(players(n), 3);
    assert.equal(rounds.length, 3);
    for (const r of rounds) {
      const seen = [...r.tables.flat(), ...r.rest];
      assert.equal(seen.length, n);
      assert.equal(new Set(seen).size, n);
      assert.equal(r.rest.length, n % 4);
      assert.ok(r.tables.every(t => t.length === 4));
    }
  }
});

test('aucun partenaire répété quand c’est possible, y compris un tournoi complet', () => {
  for (const [n, r] of [[8, 7], [12, 5], [10, 4], [16, 6]]) {
    const res = plan(players(n), r);
    assert.equal(res.partnerRepeats, 0, `${n} joueurs × ${r} tours`);
    const keys = partners(res.rounds);
    assert.equal(new Set(keys).size, keys.length);
  }
});

test('répétitions inévitables réduites au minimum', () => {
  // 8 joueurs, 10 tours : 10 partenaires pour 7 possibles → au moins 3 répétitions par joueur = 12 paires
  assert.equal(plan(players(8), 10).partnerRepeats, 12);
});

test('les parties passées sont prises en compte', () => {
  const first = plan(players(8), 3);
  const past = { games: first.rounds.flatMap(r => r.tables), rests: [] };
  const next = plan(players(8), 4, past);
  assert.equal(next.partnerRepeats, 0);
  const before = new Set(partners(first.rounds));
  assert.ok(partners(next.rounds).every(k => !before.has(k)));
});

test('repos répartis équitablement, en tenant compte des repos passés', () => {
  const rest = {};
  for (const r of plan(players(10), 5).rounds) for (const id of r.rest) rest[id] = (rest[id] ?? 0) + 1;
  assert.deepEqual(Object.values(rest), Array(10).fill(1));
  // p0 et p1 se sont déjà reposés : ils jouent le tour suivant
  const { rounds } = plan(players(6), 1, { games: [], rests: ['p0', 'p1'] });
  assert.ok(!rounds[0].rest.includes('p0') && !rounds[0].rest.includes('p1'));
});

test('tables de 5 au lieu du repos quand c’est possible', () => {
  for (const [n, fives, rest] of [[5, 1, 0], [6, 0, 2], [7, 0, 3], [9, 1, 0], [10, 2, 0], [11, 0, 3], [13, 1, 0], [14, 2, 0], [15, 3, 0], [19, 3, 0]]) {
    const { rounds } = planAny(players(n), 3);
    for (const r of rounds) {
      const seen = [...r.tables.flat(), ...r.rest];
      assert.equal(new Set(seen).size, n, `${n} joueurs`);
      assert.equal(seen.length, n);
      assert.equal(r.tables.filter(t => t.length === 5).length, fives, `${n} joueurs : tables de 5`);
      assert.equal(r.rest.length, rest, `${n} joueurs : repos`);
    }
  }
});

test('tables de 5 réparties entre les joueurs, en tenant compte du passé', () => {
  // 9 joueurs, 9 tours : 45 places à 5 → chacun 5 fois
  const count = {};
  for (const r of planAny(players(9), 9).rounds) for (const t of r.tables) if (t.length === 5) for (const id of t) count[id] = (count[id] ?? 0) + 1;
  assert.deepEqual(Object.values(count), Array(9).fill(5));
  // p0 à p4 étaient déjà à une table de 5 : au tour suivant, la table de 5 en prend au plus un
  const past = { games: [['p0', 'p1', 'p2', 'p3', 'p4'], ['p5', 'p6', 'p7', 'p8']], rests: [] };
  const next = planAny(players(9), 1, past).rounds[0].tables.find(t => t.length === 5);
  assert.ok(next.filter(id => ['p0', 'p1', 'p2', 'p3', 'p4'].includes(id)).length <= 1);
});

test('tables de 6 (option) : pas de repos, équipes jamais reformées', () => {
  const { plan } = require('../planner');
  for (const n of [6, 10, 12, 14]) {
    const ids = Array.from({ length: n }, (_, i) => 'p' + i);
    const r = plan(ids, 3, undefined, Math.random, { sixes: true });
    for (const round of r.rounds) {
      assert.equal(round.rest.length, 0);
      assert.ok(round.tables.some(t => t.length === 6));
      assert.equal(new Set(round.tables.flat()).size, n);
    }
    assert.equal(r.partnerRepeats, 0);
  }
  // Sans l'option : aucune table de 6
  assert.ok(plan(Array.from({ length: 12 }, (_, i) => 'p' + i), 2).rounds.every(r => r.tables.every(t => t.length === 4)));
});
