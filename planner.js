// Planification des tables : répartit les joueurs en tables de 4 (2 contre 2) sur plusieurs tours,
// en évitant d'abord de refaire jouer deux joueurs ensemble, puis de retrouver les mêmes adversaires.
// Quand le nombre de joueurs n'est pas un multiple de 4, des tables de 5 (un joueur passe à chaque donne,
// les partenaires tournent) évitent de laisser des joueurs au repos ; elles tournent entre les joueurs.
// Recherche locale aléatoire : pas d'optimum garanti, mais très bon en pratique pour un tournoi.

const PARTNER_WEIGHT = 1000;   // un partenaire répété coûte bien plus qu'un adversaire répété
const ATTEMPTS = 30;           // plannings complets générés, on garde le meilleur
const RESTARTS = 12;           // départs aléatoires par tour
const ITERATIONS = 400;        // échanges essayés par départ

const pairKey = (x, y) => (x < y ? `${x}|${y}` : `${y}|${x}`);

class Counter extends Map {
  get(k) { return super.get(k) ?? 0; }
  add(k, n = 1) { this.set(k, this.get(k) + n); }
  clone() { return new Counter(this); }
}

// history : parties déjà jouées ou prévues ([a1, a2, b1, b2] ou [a1, a2, b1, b2, x]) et repos passés (ids)
function countHistory(games, rests) {
  const partner = new Counter(), opponent = new Counter(), rest = new Counter(), five = new Counter();
  for (const g of games) {
    if (g.length === 5 && g[4]) addFive(g, opponent, five);
    else addTable(g.slice(0, 4), partner, opponent);
  }
  for (const id of rests) rest.add(id);
  return { partner, opponent, rest, five };
}

// Table de 5 : chacun y joue une donne avec chacun des autres ; on la compte comme une rencontre
// (pas comme un partenariat suivi, sinon les tables de 5 épuiseraient vite les partenaires possibles)
const pairsOf = t => t.flatMap((x, i) => t.slice(i + 1).map(y => pairKey(x, y)));
function addFive(table, opponent, five) {
  for (const k of pairsOf(table)) opponent.add(k);
  for (const id of table) five.add(id);
}
function fiveCost(table, { partner, opponent }) {
  return pairsOf(table).reduce((c, k) => c + PARTNER_WEIGHT / 10 * partner.get(k) + opponent.get(k), 0);
}
// Nombre de tables de 5 : autant que le reste de la division par 4 (9 → 1, 10 → 2, 15 → 3), si possible
function fiveTables(n) {
  const f = n % 4;
  return 5 * f <= n ? f : 0;
}
// Répartit les joueurs choisis en tables de 5 (quelques mélanges, on garde le moins coûteux)
function bestFives(list, hist, rng) {
  let best = null, bestCost = Infinity;
  for (let r = 0; r < RESTARTS * 4 && bestCost > 0; r++) {
    const cur = shuffle(list, rng), tables = [];
    for (let t = 0; t < cur.length; t += 5) tables.push(cur.slice(t, t + 5));
    const cost = tables.reduce((c, t) => c + fiveCost(t, hist), 0);
    if (cost < bestCost) { best = tables; bestCost = cost; }
  }
  return best;
}

function addTable([a1, a2, b1, b2], partner, opponent) {
  partner.add(pairKey(a1, a2));
  partner.add(pairKey(b1, b2));
  for (const x of [a1, a2]) for (const y of [b1, b2]) opponent.add(pairKey(x, y));
}

function tableCost([a1, a2, b1, b2], { partner, opponent }) {
  let cost = PARTNER_WEIGHT * (partner.get(pairKey(a1, a2)) + partner.get(pairKey(b1, b2)));
  for (const x of [a1, a2]) for (const y of [b1, b2]) cost += opponent.get(pairKey(x, y));
  return cost;
}

function shuffle(list, rng) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Meilleure répartition d'un tour : positions 4t..4t+3 = table t (équipe A : 0-1, équipe B : 2-3)
function bestRound(players, hist, rng) {
  const tables = players.length / 4;
  const costOf = arr => {
    let c = 0;
    for (let t = 0; t < tables; t++) c += tableCost(arr.slice(4 * t, 4 * t + 4), hist);
    return c;
  };
  let best = null, bestCost = Infinity;
  for (let r = 0; r < RESTARTS && bestCost > 0; r++) {
    const cur = shuffle(players, rng);
    const tableCosts = Array.from({ length: tables }, (_, t) => tableCost(cur.slice(4 * t, 4 * t + 4), hist));
    let cost = tableCosts.reduce((s, c) => s + c, 0);
    for (let it = 0; it < ITERATIONS && cost > 0; it++) {
      const i = Math.floor(rng() * cur.length), j = Math.floor(rng() * cur.length);
      const ti = i >> 2, tj = j >> 2;
      if (i === j) continue;
      [cur[i], cur[j]] = [cur[j], cur[i]];
      const ci = tableCost(cur.slice(4 * ti, 4 * ti + 4), hist);
      const cj = ti === tj ? 0 : tableCost(cur.slice(4 * tj, 4 * tj + 4), hist);
      const next = cost - tableCosts[ti] - (ti === tj ? 0 : tableCosts[tj]) + ci + cj;
      if (next <= cost) {   // on accepte aussi les échanges neutres pour sortir des plateaux
        cost = next; tableCosts[ti] = ci; if (ti !== tj) tableCosts[tj] = cj;
      } else {
        [cur[i], cur[j]] = [cur[j], cur[i]];
      }
    }
    if (cost < bestCost) { best = [...cur]; bestCost = cost; }
  }
  return { order: best, cost: costOf(best) };
}

// Ceux qui se sont le moins reposés se reposent (au hasard entre ex aequo)
function pickRest(players, count, rest, rng) {
  return shuffle(players, rng).sort((x, y) => rest.get(x) - rest.get(y)).slice(0, count);
}

/**
 * players : ids des joueurs présents (≥ 4) ; rounds : nombre de tours ;
 * past : { games: [[a1, a2, b1, b2(, x)], …], rests: [id, …] } déjà joués ou prévus dans l'événement.
 * options.fives : tables de 5 plutôt que des joueurs au repos (par défaut oui).
 * Retourne { rounds: [{ tables: [[a1, a2, b1, b2], … puis [a1, a2, b1, b2, x], …], rest: [ids] }],
 *   partnerRepeats, opponentRepeats } (répétitions comptées sur les tables de 4).
 */
function plan(players, rounds, past = { games: [], rests: [] }, rng = Math.random, options = {}) {
  const fives = options.fives === false ? 0 : fiveTables(players.length);
  const restCount = (players.length - 5 * fives) % 4;
  let best = null;
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const hist = countHistory(past.games, past.rests);
    const out = [];
    let partnerRepeats = 0, opponentRepeats = 0;
    for (let r = 0; r < rounds; r++) {
      const rest = pickRest(players, restCount, hist.rest, rng);
      const present = players.filter(p => !rest.includes(p));
      // Tables de 5 : ceux qui y ont le moins joué
      const fivers = pickRest(present, 5 * fives, hist.five, rng);
      const fiveList = fives ? bestFives(fivers, hist, rng) : [];
      const { order } = bestRound(present.filter(p => !fivers.includes(p)), hist, rng);
      const tables = [];
      for (let t = 0; t < order.length; t += 4) {
        const table = order.slice(t, t + 4);
        const [a1, a2, b1, b2] = table;
        partnerRepeats += (hist.partner.get(pairKey(a1, a2)) > 0) + (hist.partner.get(pairKey(b1, b2)) > 0);
        for (const x of [a1, a2]) for (const y of [b1, b2]) opponentRepeats += hist.opponent.get(pairKey(x, y)) > 0;
        addTable(table, hist.partner, hist.opponent);
        tables.push(table);
      }
      for (const t of fiveList) { addFive(t, hist.opponent, hist.five); tables.push(t); }
      for (const id of rest) hist.rest.add(id);
      out.push({ tables, rest });
    }
    const score = PARTNER_WEIGHT * partnerRepeats + opponentRepeats;
    if (!best || score < best.score) best = { score, rounds: out, partnerRepeats, opponentRepeats };
    if (score === 0) break;
  }
  const { score, ...result } = best;
  return result;
}

module.exports = { plan, pairKey };
