// Robot de belote coinchée : choisit une annonce ou une carte pour une place, à partir de ce que cette place
// peut savoir (sa main, les enchères, les cartes déjà jouées). Jeu simple et prudent, sans tricher.
'use strict';
const E = require('./engine');

const { suitOf, rankOf } = E;
const SUITS = E.SUITS;

// Estimation (en points de contrat) de ce que la main peut rapporter avec cet atout
function estimate(hand, trump) {
  const has = c => hand.includes(c);
  if (trump === 'SA') {
    // Sans atout : as (et dix gardés) qui font des plis
    let v = 0;
    for (const s of SUITS) {
      if (has('A' + s)) v += 24;
      if (has('10' + s) && has('A' + s)) v += 12;
      if (has('K' + s) && has('A' + s) && has('10' + s)) v += 5;
    }
    return v;
  }
  if (trump === 'TA') {
    // Tout atout : valets et 9 maîtres
    let v = 0;
    for (const s of SUITS) {
      if (has('J' + s)) v += 25;
      if (has('9' + s) && has('J' + s)) v += 12;
      else if (has('9' + s)) v += 4;
    }
    return v;
  }
  const trumps = hand.filter(c => suitOf(c) === trump);
  if (!trumps.length) return 0;
  let v = trumps.length * 10;
  if (has('J' + trump)) v += 25;
  if (has('9' + trump)) v += has('J' + trump) ? 15 : 8;
  if (has('A' + trump)) v += 8;
  if (has('K' + trump) && has('Q' + trump)) v += 15;   // belote : aide à faire le contrat
  for (const s of SUITS) if (s !== trump) {
    if (has('A' + s)) v += 12;
    if (has('10' + s) && has('A' + s)) v += 6;
  }
  return v;
}
// Meilleure enchère possible pour la main : { value, trump } ou null
function bestBid(hand) {
  let best = null;
  for (const t of E.TRUMPS) {
    const v = estimate(hand, t);
    if (!best || v > best.v) best = { v, trump: t };
  }
  // Contrat que la main peut tenir : par dizaines, de 80 à 160
  // Au-delà de 120, l'estimation est moins sûre : on monte deux fois moins vite
  const v = best.v > 120 ? 120 + (best.v - 120) / 2 : best.v;
  const value = Math.min(160, Math.floor((v + 10) / 10) * 10);
  return value >= 80 ? { value, trump: best.trump } : null;
}

// Niveaux : débutant (prudent aux enchères, distrait au jeu), confirmé, expert (se souvient des coupes)
const LEVELS = ['debutant', 'confirme', 'expert'];
const levelOf = l => (LEVELS.includes(l) ? l : 'confirme');

function chooseBid(d, seat, level, rng = Math.random) {
  level = levelOf(level);
  const o = E.biddingOptions(d, seat);
  if (!o) return null;
  if (o.surcoinche) {
    // Expert : surcoinche avec une main nettement au-dessus du contrat
    const m = bestBid(d.hands[seat]);
    if (level === 'expert' && d.contract.seat === seat && m && m.trump === d.contract.trump && m.value >= d.contract.value + 20) return { type: 'surcoinche' };
    return { type: 'pass' };
  }
  // Parole revenue sur sa propre enchère : monter seulement dans une autre couleur nettement meilleure
  if (d.contract?.seat === seat) {
    const m = bestBid(d.hands[seat]);
    if (level !== 'debutant' && m && m.trump !== d.contract.trump && o.trumps.includes(m.trump) && o.bid.includes(m.value)
      && m.value >= d.contract.value + 20) return { type: 'bid', value: m.value, trump: m.trump };
    return { type: 'pass' };
  }
  let mine = bestBid(d.hands[seat]);
  // Débutant : n'ose pas toujours, et annonce plus bas que ce que vaut sa main
  if (level === 'debutant' && mine) mine = rng() < 0.3 || mine.value < 90 ? null : { ...mine, value: mine.value - 10 };
  if (level === 'debutant') {
    if (mine && o.bid.includes(mine.value) && !(d.contract && E.teamOf(d.contract.seat) === E.teamOf(seat))) return { type: 'bid', value: mine.value, trump: mine.trump };
    return { type: 'pass' };
  }
  const partner = d.contract && E.teamOf(d.contract.seat) === E.teamOf(seat);
  if (mine && o.bid.length) {
    // Partenaire preneur : on ne monte que pour soutenir sa couleur avec de quoi faire (+10 par atout maître)
    if (partner) {
      const support = d.hands[seat].filter(c => suitOf(c) === d.contract.trump && ['J', '9', 'A'].includes(rankOf(c))).length;
      const raise = d.contract.value + 10 * support;
      const already = d.bids.some(b => b.seat === seat && b.type === 'bid');   // un seul soutien
      if (support && !already && raise <= 160 && o.bid.includes(raise) && !['TA', 'SA'].includes(d.contract.trump))
        return { type: 'bid', value: raise, trump: d.contract.trump };
      return { type: 'pass' };
    }
    // On annonce ce que la main vaut (comme un joueur), si c'est au-dessus de l'enchère en cours
    if (o.bid.includes(mine.value)) return { type: 'bid', value: mine.value, trump: mine.trump };
  }
  // Coinche : seulement avec une très belle défense dans l'atout adverse
  if (o.coinche && d.contract.trump !== 'TA' && d.contract.trump !== 'SA') {
    const t = d.contract.trump, h = d.hands[seat];
    const aces = SUITS.filter(s => s !== t && h.includes('A' + s)).length;
    const trumps = h.filter(c => suitOf(c) === t).length;
    if (h.includes('J' + t) && h.includes('9' + t) && trumps + aces >= 4 && d.contract.value >= 90)
      return { type: 'coinche' };
    // Expert : coinche aussi un contrat élevé avec le valet bien gardé et des as
    if (level === 'expert' && h.includes('J' + t) && trumps >= 3 && aces >= 2 && d.contract.value >= 110) return { type: 'coinche' };
  }
  return { type: 'pass' };
}

// Cartes déjà jouées dans la donne (plis terminés et pli en cours)
const played = d => [...d.tricks.flatMap(t => t.plays.map(p => p.card)), ...d.trick.map(p => p.card)];
const value = (c, trump) => E.cardValue(c, trump);
const lowest = (cards, trump) => [...cards].sort((x, y) => value(x, trump) - value(y, trump) || rankScore(x, trump) - rankScore(y, trump))[0];
const highest = (cards, trump) => [...cards].sort((x, y) => value(y, trump) - value(x, trump))[0];
const rankScore = (c, trump) => E.strength(c, suitOf(c), trump);
// La carte est-elle la plus forte restante de sa couleur ?
function isMaster(card, d, trump, hand) {
  const gone = new Set([...played(d), ...hand.filter(c => c !== card)]);
  const s = suitOf(card);
  return E.RANKS.every(r => r + s === card || gone.has(r + s) || rankScore(r + s, trump) < rankScore(card, trump));
}

// Ce qu'un joueur attentif retient : qui ne peut plus fournir une couleur (ou n'a plus d'atout)
function voids(d) {
  const trump = d.contract.trump, suitTrump = !['TA', 'SA'].includes(trump);
  const v = [0, 1, 2, 3].map(() => new Set());
  for (const t of [...d.tricks, { plays: d.trick }]) {
    const led = t.plays[0] && suitOf(t.plays[0].card);
    t.plays.slice(1).forEach((p, i) => {
      if (suitOf(p.card) === led) return;
      v[p.seat].add(led);
      // Ne fournit pas et ne coupe pas alors que l'adversaire était maître : plus d'atout
      if (suitTrump && suitOf(p.card) !== trump) {
        const before = t.plays.slice(0, i + 1);
        if (E.teamOf(E.trickWinner(before, trump)) !== E.teamOf(p.seat)) v[p.seat].add(trump);
      }
    });
  }
  return v;
}

function chooseCard(d, seat, level, rng = Math.random) {
  level = levelOf(level);
  const legal = E.playableCards(d, seat);
  if (!legal.length) return null;
  if (legal.length === 1) return legal[0];
  // Débutant : joue souvent la première carte permise venue
  if (level === 'debutant' && rng() < 0.45) return legal[Math.floor(rng() * legal.length)];
  if (level === 'expert') { const c = expertCard(d, seat, legal, rng); if (c) return c; }
  const trump = d.contract.trump, hand = d.hands[seat];
  const suitTrump = !['TA', 'SA'].includes(trump);
  const attacking = E.teamOf(d.contract.seat) === E.teamOf(seat);
  if (!d.trick.length) {
    // Entame : le preneur tire les atouts tant que la défense peut en avoir ; sinon une carte maîtresse ; sinon petite
    const trumpsOut = suitTrump && E.RANKS.some(r => !played(d).includes(r + trump) && !hand.includes(r + trump));
    const myTrumps = legal.filter(c => suitOf(c) === trump);
    if (attacking && suitTrump && trumpsOut && myTrumps.length) {
      const master = myTrumps.find(c => isMaster(c, d, trump, hand));
      return master ?? lowest(myTrumps, trump);
    }
    const masters = legal.filter(c => (!suitTrump || suitOf(c) !== trump) && isMaster(c, d, trump, hand));
    if (masters.length) return highest(masters, trump);
    const plain = legal.filter(c => !suitTrump || suitOf(c) !== trump);
    return lowest(plain.length ? plain : legal, trump);
  }
  const last = d.trick.length === 3;
  const winsWith = c => E.trickWinner([...d.trick, { seat, card: c }], trump) === seat;
  const partnerWins = E.trickWinner(d.trick, trump) === (seat + 2) % 4;
  if (partnerWins) {
    // Partenaire maître : on charge s'il gardera le pli (dernier à jouer, ou sa carte est maîtresse)
    const leader = d.trick.find(p => p.seat === (seat + 2) % 4);
    const safe = last || isMaster(leader.card, d, trump, hand);
    const noOvertake = legal.filter(c => !winsWith(c) || !suitTrump || suitOf(c) !== trump);
    const pool = noOvertake.length ? noOvertake : legal;
    return safe ? highest(pool.filter(c => !(suitTrump && suitOf(c) === trump)).length ? pool.filter(c => !(suitTrump && suitOf(c) === trump)) : pool, trump)
      : lowest(pool, trump);
  }
  const winning = legal.filter(winsWith);
  if (winning.length) {
    // Dernier : le moins cher qui prend ; sinon le plus fort pour tenir le pli
    if (last) return [...winning].sort((x, y) => rankScore(x, trump) - rankScore(y, trump))[0];
    const masters = winning.filter(c => isMaster(c, d, trump, hand));
    return masters.length ? highest(masters, trump) : [...winning].sort((x, y) => rankScore(y, trump) - rankScore(x, trump))[0];
  }
  return lowest(legal, trump);
}

// Expert : réflexion par simulation, sans tricher. Il imagine des répartitions des cartes inconnues
// compatibles avec ce qu'il a vu (couleurs qu'un joueur n'a plus), joue chaque carte permise dans
// chacune jusqu'à la fin de la donne (les autres jouant en « confirmé »), et garde la meilleure.
const SAMPLES = 24;
function shuffle(a, rng) {
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
function sampleWorld(d, seat, v, rng) {
  const seen = new Set([...played(d), ...d.hands[seat]]);
  const unknown = E.SUITS.flatMap(s => E.RANKS.map(r => r + s)).filter(c => !seen.has(c));
  const others = [0, 1, 2, 3].filter(p => p !== seat);
  for (let attempt = 0; attempt < 30; attempt++) {
    const pool = shuffle([...unknown], rng), hands = [];
    hands[seat] = [...d.hands[seat]];
    // Les plus contraints d'abord
    const order = [...others].sort((x, y) => v[y].size - v[x].size);
    let ok = true;
    for (const p of order) {
      const need = d.hands[p].length;
      const fit = pool.filter(c => !v[p].has(suitOf(c)) || attempt > 20);
      if (fit.length < need) { ok = false; break; }
      hands[p] = fit.slice(0, need);
      for (const c of hands[p]) pool.splice(pool.indexOf(c), 1);
    }
    if (ok) {
      // Mains de départ (pour la belote) : main imaginée + cartes déjà jouées par ce joueur
      const playedBy = p => [...d.tricks.flatMap(t => t.plays), ...d.trick].filter(x => x.seat === p).map(x => x.card);
      return { ...d, hands, start: [0, 1, 2, 3].map(p => [...hands[p], ...playedBy(p)]) };
    }
  }
  return null;
}
function worth(d, seat) {
  const r = E.dealResult(d), mine = E.teamOf(seat), attacking = r.taker === mine;
  // Points de cartes de l'équipe, et surtout faire (ou faire chuter) le contrat
  return r.pts[mine] + (r.made === attacking ? 200 : 0);
}
function expertCard(d, seat, legal, rng) {
  const v = voids(d);
  const total = new Map(legal.map(c => [c, 0]));
  let n = 0;
  for (let k = 0; k < SAMPLES; k++) {
    const w = sampleWorld(d, seat, v, rng);
    if (!w) continue;
    n++;
    for (const c of legal) {
      let x = E.play(w, seat, c);
      while (x.phase === 'playing') x = E.play(x, x.turn, chooseCard(x, x.turn, 'confirme'));
      total.set(c, total.get(c) + worth(x, seat));
    }
  }
  if (!n) return null;
  return [...total].sort((x, y) => y[1] - x[1])[0][0];
}

module.exports = { chooseBid, chooseCard, estimate, bestBid, voids, LEVELS };
