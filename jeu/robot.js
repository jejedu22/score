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

function chooseBid(d, seat) {
  const o = E.biddingOptions(d, seat);
  if (!o) return null;
  if (o.surcoinche) return { type: 'pass' };
  const mine = bestBid(d.hands[seat]);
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
    if (h.includes('J' + t) && h.includes('9' + t) && h.filter(c => suitOf(c) === t).length + aces >= 4 && d.contract.value >= 90)
      return { type: 'coinche' };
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

function chooseCard(d, seat) {
  const legal = E.playableCards(d, seat);
  if (!legal.length) return null;
  if (legal.length === 1) return legal[0];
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

module.exports = { chooseBid, chooseCard, estimate, bestBid };
