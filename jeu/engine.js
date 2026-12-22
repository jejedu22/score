// Moteur de la belote coinchée en ligne : distribution, enchères, cartes autorisées, plis et résultat d'une donne.
// Fonctions pures (aucun affichage, aucun réseau) : l'état d'une donne est un objet JSON que le serveur conserve.
//
// Places (sens des aiguilles d'une montre) : 0, 1, 2, 3 ; les partenaires sont face à face :
// équipe 'a' = places 0 et 2, équipe 'b' = places 1 et 3.
// Cartes : '7S', '10H', 'JD', 'AC'… (valeur puis couleur : S pique, H cœur, D carreau, C trèfle).
// Atout : une couleur ('S', 'H', 'D', 'C'), 'TA' (tout atout) ou 'SA' (sans atout).
'use strict';

const SUITS = ['S', 'H', 'D', 'C'];
const RANKS = ['7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
const TRUMPS = [...SUITS, 'TA', 'SA'];
const CAPOT = 250;
const CONTRACTS = [80, 90, 100, 110, 120, 130, 140, 150, 160, CAPOT];
const DIX_DE_DER = 10;

const teamOf = seat => (seat % 2 === 0 ? 'a' : 'b');
const next = seat => (seat + 1) % 4;
const suitOf = card => card.slice(-1);
const rankOf = card => card.slice(0, -1);

// Ordre (du plus fort au plus faible) et valeur des cartes. Chaque barème totalise 152 (+ 10 de der = 162).
const ORDER_TRUMP = ['J', '9', 'A', '10', 'K', 'Q', '8', '7'];
const ORDER_PLAIN = ['A', '10', 'K', 'Q', 'J', '9', '8', '7'];
const VALUE = {
  trump: { J: 20, 9: 14, A: 11, 10: 10, K: 4, Q: 3, 8: 0, 7: 0 },   // atout (couleur)
  plain: { A: 11, 10: 10, K: 4, Q: 3, J: 2, 9: 0, 8: 0, 7: 0 },     // hors atout (couleur)
  TA: { J: 14, 9: 9, A: 6, 10: 5, K: 3, Q: 1, 8: 0, 7: 0 },         // tout atout : 38 par couleur
  SA: { A: 19, 10: 10, K: 4, Q: 3, J: 2, 9: 0, 8: 0, 7: 0 },        // sans atout : 38 par couleur
};
// Une couleur se joue « comme l'atout » (ordre valet, 9… et obligation de monter) : l'atout, ou toutes en tout atout
const isTrumpLike = (suit, trump) => trump === 'TA' || suit === trump;
function cardValue(card, trump) {
  const r = rankOf(card);
  if (trump === 'TA' || trump === 'SA') return VALUE[trump][r];
  return suitOf(card) === trump ? VALUE.trump[r] : VALUE.plain[r];
}
// Force d'une carte dans un pli (plus grand = plus fort) ; 0 si elle ne peut pas gagner (ni couleur demandée ni atout)
function strength(card, led, trump) {
  const s = suitOf(card), r = rankOf(card);
  if (trump !== 'TA' && trump !== 'SA' && s === trump) return 100 + (8 - ORDER_TRUMP.indexOf(r));
  if (s !== led) return 0;
  return 10 + (8 - (isTrumpLike(s, trump) ? ORDER_TRUMP : ORDER_PLAIN).indexOf(r));
}
// Place qui remporte le pli : plays = [{ seat, card }] dans l'ordre joué
function trickWinner(plays, trump) {
  const led = suitOf(plays[0].card);
  return plays.reduce((best, p) => (strength(p.card, led, trump) > strength(best.card, led, trump) ? p : best)).seat;
}

// Paquet de 32 cartes mélangé (rng : fonction qui renvoie un nombre dans [0, 1[)
function shuffledDeck(rng) {
  const deck = SUITS.flatMap(s => RANKS.map(r => r + s));
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

// Nouvelle donne : 8 cartes chacun (3, 2, 3 en commençant à gauche du donneur) ; le joueur à gauche du donneur parle
function newDeal(dealer, rng) {
  const deck = shuffledDeck(rng), hands = [[], [], [], []];
  let k = 0;
  for (const n of [3, 2, 3]) for (let i = 1; i <= 4; i++) hands[(dealer + i) % 4].push(...deck.slice(k, k += n));
  return {
    phase: 'bidding', dealer, turn: next(dealer), hands, start: hands.map(h => [...h]),
    bids: [],            // historique : { seat, type: 'bid' | 'pass' | 'coinche' | 'surcoinche', value, trump }
    contract: null,      // { seat, value, trump }
    coinche: 1, coincher: null, passes: 0,
    surcoinche: null,    // après une coinche : places de l'équipe du preneur qui peuvent encore surcoincher
    trick: [], tricks: [],   // pli en cours ; plis terminés { plays, winner }
    announces: [],       // { seat, card, text: 'Belote' | 'Rebelote' } annoncés en jouant
    result: null,
  };
}

// --- Enchères ---
// Ce que la place peut annoncer maintenant : { bid: [valeurs possibles], coinche, surcoinche, pass }
function biddingOptions(d, seat) {
  if (d.phase !== 'bidding' || d.turn !== seat) return null;
  if (d.surcoinche) return { bid: [], coinche: false, surcoinche: true, pass: true };
  const min = d.contract ? d.contract.value : 0;
  // Parole revenue au dernier enchérisseur (les trois autres ont passé) : il peut monter, mais dans une autre couleur
  const own = d.contract?.seat === seat;
  return {
    bid: d.contract?.value === CAPOT ? [] : CONTRACTS.filter(v => v > min),
    trumps: own ? TRUMPS.filter(t => t !== d.contract.trump) : [...TRUMPS],
    coinche: !!d.contract && teamOf(d.contract.seat) !== teamOf(seat) && d.coinche === 1,
    surcoinche: false, pass: true,
  };
}
// Applique une annonce ; lève une erreur (message en français) si elle est interdite
function bid(d, seat, action) {
  const o = biddingOptions(d, seat);
  if (!o) throw new Error(d.phase === 'bidding' ? "Ce n'est pas à vous de parler." : 'Les enchères sont terminées.');
  const s = structuredClone(d);
  const { type } = action;
  if (type === 'bid') {
    const value = Number(action.value);
    if (!o.bid.includes(value)) throw new Error('Enchère trop basse ou invalide.');
    if (!TRUMPS.includes(action.trump)) throw new Error('Choisissez l\'atout.');
    if (!o.trumps.includes(action.trump)) throw new Error('Pour monter sur votre propre enchère, changez de couleur.');
    s.contract = { seat, value, trump: action.trump };
    s.passes = 0;
    s.bids.push({ seat, type, value, trump: action.trump });
    s.turn = next(seat);
  } else if (type === 'coinche') {
    if (!o.coinche) throw new Error('Vous ne pouvez pas coincher.');
    s.coinche = 2; s.coincher = seat;
    s.bids.push({ seat, type });
    // Fin des enchères, sauf surcoinche par l'équipe du preneur (dans l'ordre de parole)
    const t = teamOf(s.contract.seat);
    s.surcoinche = [next(seat), (seat + 3) % 4].filter(p => teamOf(p) === t);
    s.turn = s.surcoinche[0];
  } else if (type === 'surcoinche') {
    if (!o.surcoinche) throw new Error('Vous ne pouvez pas surcoincher.');
    s.coinche = 4;
    s.bids.push({ seat, type });
    return startPlay(s);
  } else if (type === 'pass') {
    s.bids.push({ seat, type });
    if (s.surcoinche) {
      s.surcoinche = s.surcoinche.filter(p => p !== seat);
      if (!s.surcoinche.length) return startPlay(s);
      s.turn = s.surcoinche[0];
      return s;
    }
    s.passes++;
    // Après une enchère : les trois autres passent, puis le preneur passe à son tour (ou monte dans une autre couleur)
    if (s.contract && s.passes === 4) return startPlay(s);
    if (!s.contract && s.passes === 4) { s.phase = 'redeal'; s.turn = null; return s; }
    s.turn = next(seat);
  } else throw new Error('Annonce inconnue.');
  return s;
}
function startPlay(s) {
  s.phase = 'playing';
  s.surcoinche = null;
  s.turn = next(s.dealer);
  return s;
}

// --- Jeu de la carte ---
// Cartes que la place peut jouer (règles usuelles : fournir ; à l'atout, monter si possible ; sans la couleur,
// couper si le partenaire n'est pas maître, surcouper si possible, sinon pisser… ; tout atout : fournir et monter ;
// sans atout : fournir)
function playableCards(d, seat) {
  if (d.phase !== 'playing' || d.turn !== seat) return [];
  const hand = d.hands[seat], trump = d.contract.trump, plays = d.trick;
  if (!plays.length) return [...hand];
  const led = suitOf(plays[0].card);
  const same = hand.filter(c => suitOf(c) === led);
  // Plus forte carte jouée dans la couleur demandée / à l'atout
  const best = (cards, suit) => Math.max(0, ...cards.filter(c => suitOf(c) === suit).map(c => strength(c, suit, trump)));
  if (same.length) {
    if (!isTrumpLike(led, trump)) return same;
    const top = best(plays.map(p => p.card), led);
    const over = same.filter(c => strength(c, led, trump) > top);
    return over.length ? over : same;
  }
  if (trump === 'TA' || trump === 'SA') return [...hand];
  const partnerMaster = trickWinner(plays, trump) === (seat + 2) % 4;
  const trumps = hand.filter(c => suitOf(c) === trump);
  if (partnerMaster || !trumps.length) return [...hand];
  const top = best(plays.map(p => p.card), trump);
  const over = trumps.filter(c => strength(c, led, trump) > top);
  return over.length ? over : trumps;
}

// Paires roi-dame d'atout d'une main de départ (couleur d'atout : au plus une ; tout atout : une par couleur)
function beloteSuits(hand, trump) {
  if (trump === 'SA') return [];
  const suits = trump === 'TA' ? SUITS : [trump];
  return suits.filter(s => hand.includes('K' + s) && hand.includes('Q' + s));
}
// Belote : ne sert qu'à atteindre le contrat ; ne compte pas à 80, 10 à 90, 20 au-delà
const beloteValue = contract => (contract <= 80 ? 0 : contract === 90 ? 10 : 20);

function play(d, seat, card) {
  if (d.phase !== 'playing') throw new Error('Ce n\'est pas le moment de jouer.');
  if (d.turn !== seat) throw new Error('Ce n\'est pas à vous de jouer.');
  if (!d.hands[seat].includes(card)) throw new Error('Vous n\'avez pas cette carte.');
  if (!playableCards(d, seat).includes(card)) throw new Error('Cette carte n\'est pas autorisée.');
  const s = structuredClone(d);
  s.hands[seat] = s.hands[seat].filter(c => c !== card);
  // Belote / rebelote : annoncées en jouant le roi ou la dame d'une paire
  if (['K', 'Q'].includes(rankOf(card)) && beloteSuits(s.start[seat], s.contract.trump).includes(suitOf(card))) {
    const first = !s.announces.some(a => a.seat === seat && suitOf(a.card) === suitOf(card));
    s.announces.push({ seat, card, text: first ? 'Belote' : 'Rebelote' });
  }
  s.trick.push({ seat, card });
  if (s.trick.length < 4) { s.turn = next(seat); return s; }
  const winner = trickWinner(s.trick, s.contract.trump);
  s.tricks.push({ plays: s.trick, winner });
  s.trick = [];
  s.turn = winner;
  if (s.tricks.length === 8) { s.phase = 'done'; s.turn = null; s.result = dealResult(s); }
  return s;
}

// Résultat d'une donne terminée : points de cartes de chaque équipe (dix de der compris), belote du preneur,
// contrat fait ou chuté. points = points faits par l'équipe du preneur (0 à 162), comme sur la feuille de points.
function dealResult(d) {
  const { contract } = d, trump = contract.trump, taker = teamOf(contract.seat);
  const pts = { a: 0, b: 0 }, tricks = { a: 0, b: 0 };
  d.tricks.forEach((t, i) => {
    const team = teamOf(t.winner);
    tricks[team]++;
    pts[team] += t.plays.reduce((n, p) => n + cardValue(p.card, trump), 0) + (i === 7 ? DIX_DE_DER : 0);
  });
  const belotes = [contract.seat, (contract.seat + 2) % 4].reduce((n, seat) => n + beloteSuits(d.start[seat], trump).length, 0);
  const belote = belotes * beloteValue(contract.value);
  const made = contract.value === CAPOT ? tricks[taker] === 8 : pts[taker] + belote >= contract.value;
  return { taker, contract: contract.value, trump, coinche: d.coinche, points: pts[taker], pts, tricks, belote, made };
}

module.exports = { SUITS, RANKS, TRUMPS, CONTRACTS, CAPOT, teamOf, suitOf, rankOf, cardValue, strength, trickWinner,
  shuffledDeck, newDeal, biddingOptions, bid, playableCards, play, beloteSuits, beloteValue, dealResult };
