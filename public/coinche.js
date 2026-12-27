// Règles de décompte de la belote coinchée, partagées par le navigateur (window.Coinche) et le serveur (require).
(function (root) {
  const CAPOT = 250;
  const CONTRACTS = [80, 90, 100, 110, 120, 130, 140, 150, 160, CAPOT];
  const COINCHES = [1, 2, 4];   // normal, coinché, surcoinché
  const BELOTE = 20;

  // Points faits par le preneur → [preneur, défense] ; arrondi : à la dizaine, sur un total de 160
  function split(points, rounding) {
    if (!rounding) return [points, 162 - points];
    const taker = Math.round(points / 10) * 10;
    return [taker, 160 - taker];
  }

  /**
   * Une donne. deal = { taker: 'a' | 'b', contract, coinche, belote: 'a' | 'b' | null,
   *   points (points de cartes faits par le preneur, 0 à 162 ; décompte « points faits »),
   *   made (contrat réussi ; décompte « enchère seule » et capot) }
   * settings = { count: 'contract' | 'points', rounding }
   * Renvoie { pa, pb, made } : points marqués par chaque équipe.
   */
  function scoreDeal(deal, settings) {
    const { taker, contract, coinche = 1, belote = null } = deal;
    const defense = taker === 'a' ? 'b' : 'a';
    const withPoints = settings.count === 'points' && contract !== CAPOT;
    // Belote : +20 en « points faits » ; en « enchère seule », elle ne sert qu'à atteindre le contrat
    // (les joueurs en tiennent compte en déclarant fait ou chuté) et ne rapporte aucun point
    const bonus = side => (settings.count === 'points' && belote === side ? BELOTE : 0);
    // Contrat réussi : le preneur atteint son contrat, belote comprise (le capot se déclare fait ou chuté) ;
    // decided : résultat déjà établi par le jeu en ligne (qui applique ses propres règles de belote)
    const made = withPoints && !deal.decided ? deal.points + bonus(taker) >= contract : !!deal.made;
    const score = { a: 0, b: 0 };
    if (made) {
      score[taker] = contract * coinche;
      if (withPoints) {
        const [t, d] = split(deal.points, settings.rounding);
        score[taker] += t;
        score[defense] += d;
      }
    } else {
      // Chute : en enchère seule, la défense marque le contrat ; en points faits, 160 (ou 162) + le contrat
      score[defense] = (settings.count === 'points' ? (settings.rounding ? 160 : 162) : 0) + contract * coinche;
    }
    return { pa: score.a + bonus('a'), pb: score.b + bonus('b'), made };
  }

  // Vérifie une donne saisie ; renvoie un message d'erreur ou null
  function checkDeal(deal, settings) {
    if (deal.taker !== 'a' && deal.taker !== 'b') return 'Choisissez l\'équipe qui a pris.';
    if (!CONTRACTS.includes(deal.contract)) return 'Contrat invalide.';
    if (!COINCHES.includes(deal.coinche ?? 1)) return 'Coinche invalide.';
    if (![null, 'a', 'b'].includes(deal.belote ?? null)) return 'Belote invalide.';
    if (settings.count === 'points' && deal.contract !== CAPOT) {
      if (!Number.isInteger(deal.points) || deal.points < 0 || deal.points > 162)
        return 'Points faits par le preneur : entre 0 et 162.';
    } else if (typeof deal.made !== 'boolean') return 'Indiquez si le contrat est fait ou chuté.';
    return null;
  }

  /**
   * La partie est-elle finie ? end = { type: 'rounds' | 'points', value } ;
   * en phase finale (noDraw), une égalité prolonge la partie d'une donne.
   */
  function isOver(sa, sb, deals, end, noDraw) {
    if (end.type === 'rounds') return deals >= end.value && !(noDraw && sa === sb);
    return Math.max(sa, sb) >= end.value && sa !== sb;
  }

  // --- Table de 5 : à chaque donne, 4 joueurs jouent en 2 contre 2 et le 5e passe son tour ---
  // players = [a1, a2, b1, b2, x] (x : 5e joueur). La 1re donne oppose toujours a1 & a2 à b1 & b2 (x passe).
  // seats = 'rotate' (partenaires tournants) : ordre de rotation R = [x, a1, b1, b2, a2] ; à la donne k, R[k]
  //   passe, R[k+1] et R[k+4] jouent ensemble contre R[k+2] et R[k+3]. Sur 5 donnes, chacun passe une fois et
  //   joue exactement une fois avec chacun des 4 autres (les joueurs changent de place).
  // seats = 'fixed' (places fixes) : on s'assoit dans l'ordre S = [a1, b1, a2, b2, x] (sens des aiguilles
  //   d'une montre) et personne ne bouge ; celui qui passe laisse sa place vide et les partenaires sont face
  //   à face. On joue 2 fois avec chacun de ses 2 vis-à-vis, jamais avec ses voisins.
  const fixedOrder = ([a1, a2, b1, b2, x]) => [a1, b1, a2, b2, x];
  function fiveSeats(players, idx, seats = 'rotate') {
    if (seats === 'fixed') {
      const S = fixedOrder(players), at = i => S[(idx + i) % 5];
      return { out: at(4), a: [at(0), at(2)], b: [at(1), at(3)] };
    }
    const [a1, a2, b1, b2, x] = players;
    const R = [x, a1, b1, b2, a2], at = i => R[(idx + i) % 5];
    return { out: at(0), a: [at(1), at(4)], b: [at(2), at(3)] };
  }
  // Nombre de donnes d'une partie à 5 en « nombre de donnes » : multiple de 5 le plus proche (au moins 5)
  const fiveRounds = value => Math.max(5, Math.round(value / 5) * 5);
  /**
   * Totaux individuels d'une table de 5. deals = [{ pa, pb }, …] dans l'ordre.
   * Chacun marque les points de son camp sur les donnes qu'il joue ; celui qui passe ne marque rien.
   * Renvoie { [id]: { raw, played, score } } (score = raw).
   */
  function fiveTotals(players, deals, seatMode = 'rotate') {
    const t = Object.fromEntries(players.map(id => [id, { raw:0, played:0, score:0 }]));
    deals.forEach((d, idx) => {
      const seats = fiveSeats(players, idx, seatMode);
      for (const id of seats.a) { t[id].raw += d.pa; t[id].played++; }
      for (const id of seats.b) { t[id].raw += d.pb; t[id].played++; }
    });
    for (const id of players) t[id].score = t[id].raw;
    return t;
  }
  // Points de chaque joueur d'après les joueurs enregistrés à chaque donne : deals = [{ pa, pb, a: [ids], b: [ids] }]
  // (celui qui passe, ou qui a quitté la table, ne marque rien sur les donnes qu'il n'a pas jouées)
  function pointsByPlayer(deals) {
    const t = {};
    for (const d of deals) for (const [ids, pts] of [[d.a, d.pa], [d.b, d.pb]]) for (const id of ids) {
      if (!id) continue;
      const r = (t[id] ??= { pts:0, played:0 });
      r.pts += pts; r.played++;
    }
    return t;
  }
  // Fin d'une partie à 5 : en donnes, au multiple de 5 ; en points, à la fin d'un tour complet (chacun
  // a passé autant de fois) dès qu'un joueur atteint l'objectif
  function fiveOver(players, deals, end, seatMode = 'rotate') {
    const n = deals.length;
    if (end.type === 'rounds') return n >= fiveRounds(end.value);
    if (!n || n % 5) return false;
    return Object.values(fiveTotals(players, deals, seatMode)).some(t => t.score >= end.value);
  }
  // Vainqueurs d'une table de 5 : les 2 meilleurs totaux (comme les 2 gagnants d'une table de 4) ;
  // en cas d'égalité avec le 3e, seuls ceux strictement au-dessus du 3e gagnent
  function fiveWinners(scores) {
    const sorted = Object.values(scores).sort((x, y) => y - x);
    return Object.keys(scores).filter(id => scores[id] > sorted[2]);
  }

  // --- Table de 6 : 3 équipes fixes de 2 (A, B, C) ; à chaque donne deux équipes jouent et la troisième sort ---
  // teams = [[a1, a2], [b1, b2], [c1, c2]]. Rotation : A contre B (C sort), B contre C (A sort), C contre A (B sort)…
  // Plan de table : on s'assoit A1, B1, C1, A2, B2, C2 (sens des aiguilles d'une montre) ; partenaires face à
  // face, et les 4 joueurs qui restent alternent toujours, quelle que soit l'équipe qui sort.
  function sixSeats(teams, idx) {
    const k = idx % 3;
    return { a: teams[k], b: teams[(k + 1) % 3], out: teams[(k + 2) % 3], teams: [k, (k + 1) % 3, (k + 2) % 3] };
  }
  const sixOrder = ([[a1, a2], [b1, b2], [c1, c2]]) => [a1, b1, c1, a2, b2, c2];
  // Nombre de donnes d'une partie à 6 en « nombre de donnes » : multiple de 3 le plus proche (au moins 3)
  const sixRounds = value => Math.max(3, Math.round(value / 3) * 3);
  // Équipe gagnante d'une table de 6 : le meilleur total, s'il est seul en tête (sinon personne)
  function sixWinner(totals) {
    const best = Math.max(...totals);
    return totals.filter(t => t === best).length === 1 ? totals.indexOf(best) : -1;
  }

  const api = { CAPOT, CONTRACTS, COINCHES, BELOTE, scoreDeal, checkDeal, isOver, split,
    fiveSeats, fixedOrder, fiveRounds, fiveTotals, fiveOver, fiveWinners, pointsByPlayer,
    sixSeats, sixOrder, sixRounds, sixWinner };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Coinche = api;
})(typeof window === 'undefined' ? globalThis : window);
