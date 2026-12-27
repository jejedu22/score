// Jeu de belote coinchée en ligne : serveur arbitre (deuxième service, à côté de l'application de score).
//
// L'application de score reste la référence : événements, joueurs, tables, classement. Ce serveur :
//  - associe chaque téléphone à un joueur de l'événement (définitif ; seul l'organisateur peut dissocier) ;
//  - distribue, arbitre les enchères et le jeu de la carte (engine.js) et envoie l'état à chaque joueur en
//    temps réel (Server-Sent Events) : chacun ne reçoit que SES cartes ;
//  - enregistre le résultat de chaque donne sur la feuille de points de l'application de score.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const E = require('./engine');
const R = require('./robot');

const PUBLIC = path.join(__dirname, 'public');
const COOKIE = 'jeu_appareil';
const NEXT_DEAL_MS = 20_000;   // après une donne : donne suivante quand les 4 sont prêts, ou après ce délai
const MAX_PIN_FAILURES = 5;
const PIN_LOCK_MS = 10 * 60_000;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode = WAL;
    -- Téléphone ↔ joueur, par événement (empreinte du jeton de l'appareil, jamais le jeton lui-même)
    CREATE TABLE IF NOT EXISTS claims (
      event_id TEXT NOT NULL, player_id TEXT NOT NULL, device TEXT NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY (event_id, player_id), UNIQUE (event_id, device));
    -- Tables en ligne : état complet (mains comprises), pour reprendre après un redémarrage
    CREATE TABLE IF NOT EXISTS tables (game_id TEXT PRIMARY KEY, event_id TEXT NOT NULL, state TEXT NOT NULL, updated_at INTEGER NOT NULL);`);
  return db;
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png' };
function serveStatic(req, pathname, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405).end();
  const file = path.normalize(path.join(PUBLIC, pathname === '/' ? 'index.html' : pathname));
  if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return res.writeHead(404).end('Not found');
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
}
const json = (res, status, data) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
};
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const sameSecret = (a, b) => crypto.timingSafeEqual(Buffer.from(sha(a), 'hex'), Buffer.from(sha(b), 'hex'));
const isId = v => typeof v === 'string' && /^[0-9a-f]{10}$/.test(v);
const cryptoRng = () => crypto.randomInt(2 ** 32) / 2 ** 32;

/**
 * options.scoreUrl : adresse interne de l'application de score (ex. http://score:3000)
 * options.adminPin : code organisateur (le même que l'application de score) pour dissocier un téléphone
 * options.rng, options.nextDealMs : pour les tests
 */
function createApp(db, options = {}) {
  const scoreUrl = String(options.scoreUrl || 'http://127.0.0.1:3000').replace(/\/$/, '');
  const adminPin = options.adminPin || null;
  const rng = options.rng || cryptoRng;
  const nextDealMs = options.nextDealMs ?? NEXT_DEAL_MS;
  const robotMs = options.robotMs ?? 900;   // temps de réflexion d'un robot (le double après un pli complet)
  const robotTimers = new Map();
  const failures = new Map();
  const tables = new Map();    // gameId → table (en mémoire, recopiée en base à chaque changement)
  const clients = new Map();   // gameId → Set de flux { res, device }
  const locks = new Map();     // gameId → file d'attente : une action à la fois par table
  const timers = new Map();

  // --- Application de score ---
  async function score(method, url, body) {
    let r;
    try {
      r = await fetch(scoreUrl + url, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    } catch { throw new HttpError(502, "L'application de score ne répond pas."); }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new HttpError(r.status === 404 ? 404 : r.status === 409 ? 409 : 502, data.error || "Erreur de l'application de score.");
    return data;
  }
  const eventState = id => score('GET', `/api/state?event=${id}`);
  const gameState = id => score('GET', `/api/state?game=${id}`);

  // --- Téléphones ---
  const claimOf = (eventId, device) => db.prepare('SELECT player_id AS player FROM claims WHERE event_id = ? AND device = ?').get(eventId, device)?.player ?? null;

  // --- Tables ---
  const save = t => db.prepare(`INSERT INTO tables (game_id, event_id, state, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (game_id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`).run(t.gameId, t.eventId, JSON.stringify(t), Date.now());
  function lock(gameId, fn) {   // sérialise les actions d'une table (les donnes s'enregistrent de façon asynchrone)
    const run = (locks.get(gameId) ?? Promise.resolve()).then(fn, fn);
    locks.set(gameId, run.catch(() => {}));
    return run;
  }
  // Partie jouable en ligne : en cours, à 4 joueurs connus, événement ouvert
  function checkGame(st, gameId) {
    const g = st.games?.find(x => x.id === gameId);
    if (!g) throw new HttpError(404, 'Partie introuvable (supprimée ?).');
    const ev = st.events.find(e => e.id === g.eventId);
    if (g.x || g.five || g.six) throw new HttpError(400, 'Les tables de 5 ou de 6 ne se jouent pas en ligne.');
    if ([...g.a, ...g.b].some(id => !id)) throw new HttpError(400, 'Il faut 4 joueurs connus pour jouer en ligne.');
    return { g, ev };
  }
  const sumDeals = (st, gameId) => st.deals.filter(d => d.gameId === gameId)
    .reduce((s, d) => ({ a: s.a + d.pa, b: s.b + d.pb, n: s.n + 1 }), { a: 0, b: 0, n: 0 });
  // Données de la partie côté score : joueurs, score, fin
  function syncFromScore(t, st) {
    const g = st.games?.find(x => x.id === t.gameId);
    if (!g) { t.status = 'finished'; t.gone = true; return; }
    const ev = st.events.find(e => e.id === g.eventId);
    t.event = { id: ev.id, name: ev.name, endType: ev.endType, endValue: ev.endValue, count: ev.count, closed: !!ev.closedAt };
    t.names = Object.fromEntries(st.players.map(p => [p.id, p.name]));
    t.label = [g.stage === 'ko' ? 'Phase finale' : g.round ? `Tour ${g.round}` : '', g.table ? `Table ${g.table}` : ''].filter(Boolean).join(' · ');
    t.score = sumDeals(st, t.gameId);
    if (g.sa !== null) { t.status = 'finished'; t.final = { a: g.sa, b: g.sb }; }
    // Un joueur remplacé sur l'application de score : la place suit, entre deux donnes
    if (!t.deal || t.deal.phase === 'done' || t.deal.phase === 'redeal') t.seats = [g.a[0], g.b[0], g.a[1], g.b[1]];
  }
  async function getTable(gameId) {
    if (tables.has(gameId)) return tables.get(gameId);
    const row = db.prepare('SELECT state FROM tables WHERE game_id = ?').get(gameId);
    let t;
    if (row) t = JSON.parse(row.state);
    else {
      const st = await gameState(gameId);
      const { g } = checkGame(st, gameId);
      if (g.sa !== null) throw new HttpError(409, 'Cette partie est terminée.');
      t = { gameId, eventId: g.eventId, seats: [g.a[0], g.b[0], g.a[1], g.b[1]], joined: [], status: 'waiting',
        dealer: null, deal: null, dealNo: 0, ready: [], result: null, history: [], log: [], robots: [], levels: {} };
      syncFromScore(t, st);
      save(t);
    }
    if (tables.has(gameId)) return tables.get(gameId);   // créée entre-temps par une autre requête
    t.robots ??= [];
    t.levels ??= {};
    tables.set(gameId, t);
    return t;
  }
  const say = (t, text) => { t.log.push({ at: Date.now(), text }); t.log = t.log.slice(-30); };
  const nameOf = (t, seat) => t.names[t.seats[seat]] ?? '?';

  function startDeal(t) {
    t.dealer = t.dealer === null ? Math.floor(rng() * 4) : (t.dealer + 1) % 4;
    t.deal = E.newDeal(t.dealer, rng);
    t.dealNo++;
    t.ready = [];
    t.result = null;
    t.status = 'playing';
    say(t, `Donne ${t.dealNo} : ${nameOf(t, t.dealer)} distribue.`);
  }
  // Fin d'une donne : enregistrée sur la feuille de points (numéro de donne vérifié par l'application de score)
  async function recordDeal(t) {
    const r = t.deal.result;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const before = await gameState(t.gameId);
        syncFromScore(t, before);
        if (t.status === 'finished') return;
        const st = await score('POST', `/api/games/${t.gameId}/deals`, { idx: t.score.n, taker: r.taker, contract: r.contract,
          coinche: r.coinche, belote: null, points: r.points, made: r.made, decided: true });
        const d = st.deals.filter(x => x.gameId === t.gameId).at(-1);
        t.result = { ...r, pa: d.pa, pb: d.pb, saved: true };
        t.history.push({ dealNo: t.dealNo, taker: r.taker, contract: r.contract, trump: r.trump, coinche: r.coinche, made: r.made, pa: d.pa, pb: d.pb });
        syncFromScore(t, st);
        if (t.status !== 'finished') t.status = 'result';
        return;
      } catch (e) {
        if (attempt === 1 || e.status !== 409) {
          t.result = { ...r, saved: false, error: e.message };
          t.status = 'result';
          return;
        }
      }
    }
  }
  // Donne suivante automatique après un délai (une seule minuterie par table, lancée à la fin de la donne)
  function scheduleNext(t) {
    if (t.status !== 'result') { clearTimeout(timers.get(t.gameId)); timers.delete(t.gameId); return; }
    if (timers.has(t.gameId)) return;
    timers.set(t.gameId, setTimeout(() => {
      timers.delete(t.gameId);
      lock(t.gameId, () => nextDeal(t)).catch(() => {});
    }, nextDealMs).unref());
  }
  async function nextDeal(t) {
    if (t.status !== 'result') return;
    if (t.result && !t.result.saved) {   // l'enregistrement avait échoué : on réessaie avant de continuer
      await recordDeal(t);
      if (!t.result.saved || t.status === 'finished') return changed(t);
    }
    startDeal(t);
    changed(t);
  }

  // --- Vues : chaque joueur ne reçoit que ses cartes ---
  const SUIT_ORDER = { S: 0, H: 1, C: 2, D: 3 };   // couleurs alternées noir / rouge
  function sortHand(hand, trump) {
    const order = c => {
      const s = E.suitOf(c), r = E.rankOf(c);
      const rank = (trump === s || trump === 'TA' ? ['7', '8', 'Q', 'K', '10', 'A', '9', 'J'] : ['7', '8', '9', 'J', 'Q', 'K', '10', 'A']).indexOf(r);
      return SUIT_ORDER[s] * 10 + rank;
    };
    return [...hand].sort((x, y) => order(x) - order(y));
  }
  function view(t, device) {
    const player = claimOf(t.eventId, device);
    const seat = player ? t.seats.indexOf(player) : -1;
    const me = seat >= 0 ? seat : null;
    const online = new Set([...(clients.get(t.gameId) ?? [])].map(c => c.seat).filter(s => s !== null));
    const d = t.deal;
    const v = {
      gameId: t.gameId, eventId: t.eventId, event: t.event, label: t.label, status: t.status, me, player,
      playerName: player ? t.names[player] ?? null : null,
      seats: t.seats.map((id, i) => ({ id, name: t.names[id] ?? '?', online: online.has(i), joined: t.joined.includes(i), robot: t.robots.includes(i), level: t.robots.includes(i) ? t.levels[i] ?? 'confirme' : null })),
      dealNo: t.dealNo, dealer: t.dealer, score: t.score, final: t.final ?? null, history: t.history, log: t.log.slice(-8),
      ready: [...new Set([...t.ready, ...t.robots])], result: t.result, nextDealMs,
    };
    if (d) {
      const tricks = { a: 0, b: 0 };
      d.tricks.forEach(x => tricks[E.teamOf(x.winner)]++);
      Object.assign(v, {
        phase: d.phase, turn: d.turn, bids: d.bids, contract: d.contract, coinche: d.coinche, coincher: d.coincher,
        trick: d.trick, lastTrick: d.tricks.at(-1) ?? null, tricks, counts: d.hands.map(h => h.length),
        announces: d.announces,
        hand: me !== null ? sortHand(d.hands[me], d.contract?.trump) : null,
        options: me !== null ? E.biddingOptions(d, me) : null,
        playable: me !== null ? E.playableCards(d, me) : [],
        // Fin de donne : les mains de départ, pour vérifier
        start: d.phase === 'done' ? d.start.map(h => sortHand(h, d.contract.trump)) : null,
      });
    }
    return v;
  }
  function send(c, t) { c.res.write(`data: ${JSON.stringify(view(t, c.device))}\n\n`); }
  function changed(t) {
    save(t);
    for (const c of clients.get(t.gameId) ?? []) send(c, t);
    scheduleNext(t);
    scheduleRobot(t);
  }

  // --- Code organisateur ---
  const clientIp = req => String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() || req.socket.remoteAddress;
  function requireAdmin(req) {
    if (!adminPin) return;
    const pin = req.headers['x-admin-pin'];
    const ip = clientIp(req), now = Date.now(), f = failures.get(ip);
    if (f && f.until > now) throw new HttpError(429, 'Trop d\'essais de code : réessayez dans quelques minutes.');
    if (pin !== undefined && sameSecret(pin, adminPin)) { failures.delete(ip); return; }
    if (pin !== undefined) {
      const count = (f && f.until <= now && f.count >= MAX_PIN_FAILURES ? 0 : f?.count ?? 0) + 1;
      failures.set(ip, { count, until: count >= MAX_PIN_FAILURES ? now + PIN_LOCK_MS : 0 });
    }
    throw new HttpError(401, 'Réservé à l\'organisateur : code organisateur requis.');
  }

  // --- Actions de jeu (joueur ou robot) ---
  const isOnline = (t, seat) => [...(clients.get(t.gameId) ?? [])].some(c => c.seat === seat);
  // Les 4 places sont tenues : joueurs venus au moins une fois, ou robots
  const covered = t => new Set([...t.joined, ...t.robots]).size === 4;
  const allReady = t => new Set([...t.ready, ...t.robots]).size === 4;
  async function applyAction(t, seat, body) {
    const type = body.type;
    try {
      if (type === 'ready') {
        if (t.status !== 'result') return;
        if (!t.ready.includes(seat)) t.ready.push(seat);
        if (allReady(t)) await nextDeal(t);
      } else if (['bid', 'pass', 'coinche', 'surcoinche'].includes(type)) {
        if (t.status !== 'playing') throw new HttpError(409, 'Pas d\'enchères en cours.');
        t.deal = E.bid(t.deal, seat, { type, value: body.value, trump: body.trump });
        const last = t.deal.bids.at(-1);
        say(t, `${nameOf(t, seat)} : ${type === 'bid' ? `${last.value === E.CAPOT ? 'capot' : last.value} ${TRUMP_NAMES[last.trump]}` : BID_NAMES[type]}`);
        if (t.deal.phase === 'redeal') { say(t, 'Tout le monde passe : nouvelle donne.'); startDeal(t); }
      } else if (type === 'play') {
        if (t.status !== 'playing') throw new HttpError(409, 'Ce n\'est pas le moment de jouer.');
        t.deal = E.play(t.deal, seat, body.card);
        const a = t.deal.announces.at(-1);
        if (a && a.seat === seat && a.card === body.card) say(t, `${nameOf(t, seat)} : ${a.text} !`);
        if (t.deal.phase === 'done') await recordDeal(t);
      } else throw new HttpError(400, 'Action inconnue.');
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(400, e.message);   // règle du jeu non respectée
    }
  }
  // Tour d'un robot : il joue après un petit temps de réflexion (plus long quand un pli vient de se terminer)
  function scheduleRobot(t) {
    const d = t.deal;
    if (robotTimers.has(t.gameId) || t.status !== 'playing' || !d || !t.robots.includes(d.turn)) return;
    const pause = !d.trick.length && d.tricks.length ? 2 * robotMs : robotMs;
    robotTimers.set(t.gameId, setTimeout(() => {
      robotTimers.delete(t.gameId);
      lock(t.gameId, async () => {
        const cur = t.deal;
        if (t.status !== 'playing' || !t.robots.includes(cur.turn)) return;
        const seat = cur.turn;
        const level = t.levels[seat] ?? 'confirme';
        const body = cur.phase === 'bidding' ? R.chooseBid(cur, seat, level) : { type: 'play', card: R.chooseCard(cur, seat, level) };
        await applyAction(t, seat, body);
        changed(t);
      }).catch(e => console.error('robot', e));
    }, pause).unref());
  }

  // --- Routes ---
  const routes = {
    // Événement : joueurs (pris ou libres), « qui suis-je », tables jouables
    'GET /api/events/:id': async ({ params, device }) => {
      const st = await eventState(params.id);
      const ev = st.events.find(e => e.id === params.id);
      if (!ev || !st.roster) throw new HttpError(404, 'Événement introuvable.');
      const claimed = new Set(db.prepare('SELECT player_id FROM claims WHERE event_id = ?').all(ev.id).map(r => r.player_id));
      const ids = st.roster.filter(r => r.eventId === ev.id).map(r => r.playerId);
      const players = st.players.filter(p => ids.includes(p.id)).map(p => ({ id: p.id, name: p.name, claimed: claimed.has(p.id) }))
        .sort((x, y) => x.name.localeCompare(y.name, 'fr'));
      const me = claimOf(ev.id, device);
      const name = id => st.players.find(p => p.id === id)?.name ?? '?';
      const games = st.games.filter(g => g.eventId === ev.id && g.sa === null && !g.x && !g.five && !g.six && [...g.a, ...g.b].every(Boolean))
        .sort((x, y) => (x.round ?? 0) - (y.round ?? 0) || (x.table ?? 0) - (y.table ?? 0))
        .map(g => ({ id: g.id, round: g.round, table: g.table, a: g.a.map(name), b: g.b.map(name),
          mine: !!me && [...g.a, ...g.b].includes(me), online: tables.has(g.id) || !!db.prepare('SELECT 1 FROM tables WHERE game_id = ?').get(g.id) }));
      return { event: { id: ev.id, name: ev.name, closed: !!ev.closedAt }, players, me, meName: me ? name(me) : null,
        games, protected: !!adminPin };
    },
    // « Je suis… » : définitif sur ce téléphone
    'POST /api/events/:id/claim': async ({ params, body, device }) => {
      const st = await eventState(params.id);
      const ev = st.events.find(e => e.id === params.id);
      if (!ev || !st.roster) throw new HttpError(404, 'Événement introuvable.');
      if (!isId(body.player) || !st.roster.some(r => r.eventId === ev.id && r.playerId === body.player))
        throw new HttpError(400, "Ce joueur n'est pas inscrit à cet événement.");
      const mine = claimOf(ev.id, device);
      if (mine) throw new HttpError(409, mine === body.player ? 'Vous êtes déjà ce joueur.' : 'Ce téléphone est déjà associé à un autre joueur de cet événement.');
      try {
        db.prepare('INSERT INTO claims (event_id, player_id, device, created_at) VALUES (?, ?, ?, ?)').run(ev.id, body.player, device, Date.now());
      } catch { throw new HttpError(409, 'Ce joueur est déjà pris par un autre téléphone.'); }
      for (const t of tables.values()) if (t.eventId === ev.id) changed(t);
      return { ok: true };
    },
    'GET /api/events/:id/claims': async ({ params, req }) => {
      requireAdmin(req);
      const st = await eventState(params.id);
      return db.prepare('SELECT player_id AS player, created_at AS at FROM claims WHERE event_id = ? ORDER BY created_at').all(params.id)
        .map(c => ({ ...c, name: st.players?.find(p => p.id === c.player)?.name ?? '?' }));
    },
    'DELETE /api/events/:id/claims/:player': async ({ params, req }) => {
      requireAdmin(req);
      db.prepare('DELETE FROM claims WHERE event_id = ? AND player_id = ?').run(params.id, params.player);
      for (const t of tables.values()) if (t.eventId === params.id) changed(t);
      return { ok: true };
    },
    // Action d'un joueur à sa table
    'POST /api/tables/:id/action': ({ params, body, device, req }) => lock(params.id, async () => {
      const t = await getTable(params.id);
      const player = claimOf(t.eventId, device);
      const seat = player ? t.seats.indexOf(player) : -1;
      if (t.event?.closed) throw new HttpError(409, "L'événement est clos.");
      if (t.status === 'finished') throw new HttpError(409, 'La partie est terminée.');
      if (body.type === 'robot') {
        // Confier une place à un robot (ou la reprendre) : un joueur de la table, ou l'organisateur
        if (seat < 0) requireAdmin(req);
        const target = body.seat;
        if (![0, 1, 2, 3].includes(target)) throw new HttpError(400, 'Place invalide.');
        if (body.level !== undefined && !R.LEVELS.includes(body.level)) throw new HttpError(400, 'Niveau inconnu.');
        if (body.on) {
          if (target !== seat && isOnline(t, target)) throw new HttpError(409, `${nameOf(t, target)} est connecté : il joue lui-même.`);
          const level = body.level ?? t.levels[target] ?? 'confirme';
          if (!t.robots.includes(target)) {
            t.robots.push(target);
            say(t, `Un robot ${LEVEL_NAMES[level]} joue pour ${nameOf(t, target)}.`);
          } else if (level !== (t.levels[target] ?? 'confirme')) say(t, `Robot de ${nameOf(t, target)} : niveau ${LEVEL_NAMES[level]}.`);
          t.levels[target] = level;
          if (t.status === 'waiting' && covered(t) && !t.event?.closed) startDeal(t);
        } else if (t.robots.includes(target)) {
          t.robots = t.robots.filter(x => x !== target);
          say(t, `${nameOf(t, target)} reprend la main.`);
        }
      } else {
        if (seat < 0) throw new HttpError(403, "Vous n'êtes pas à cette table.");
        if (t.robots.includes(seat)) throw new HttpError(409, 'Un robot joue à votre place : reprenez la main d\'abord.');
        await applyAction(t, seat, body);
      }
      changed(t);
      return { ok: true };
    }),
  };
  const TRUMP_NAMES = { S: '♠', H: '♥', D: '♦', C: '♣', TA: 'tout atout', SA: 'sans atout' };
  const LEVEL_NAMES = { debutant: 'débutant', confirme: 'confirmé', expert: 'expert' };
  const BID_NAMES = { pass: 'passe', coinche: 'coinche !', surcoinche: 'surcoinche !' };

  function match(method, pathname) {
    for (const [key, handler] of Object.entries(routes)) {
      const [m, p] = key.split(' ');
      if (m !== method) continue;
      const pp = p.split('/'), ap = pathname.split('/');
      if (pp.length !== ap.length) continue;
      const params = {};
      if (pp.every((seg, i) => (seg.startsWith(':') ? (params[seg.slice(1)] = ap[i], true) : seg === ap[i]))) return { handler, params };
    }
    return null;
  }

  // Jeton de l'appareil : cookie HttpOnly créé à la première visite (EventSource l'envoie aussi)
  function deviceOf(req, res) {
    const m = String(req.headers.cookie ?? '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([0-9a-f]{48})`));
    if (m) return sha(m[1]);
    const token = crypto.randomBytes(24).toString('hex');
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    res.setHeader('Set-Cookie', `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=63072000${secure}`);
    return sha(token);
  }

  // Flux temps réel d'une table : l'état personnel à chaque changement
  async function stream(req, res, gameId, device) {
    const t = await lock(gameId, () => getTable(gameId));
    try { syncFromScore(t, await gameState(gameId)); } catch { /* application de score momentanément absente */ }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' });
    res.write('retry: 2000\n\n');
    const player = claimOf(t.eventId, device);
    const c = { res, device, seat: player && t.seats.includes(player) ? t.seats.indexOf(player) : null };
    if (!clients.has(gameId)) clients.set(gameId, new Set());
    clients.get(gameId).add(c);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000).unref();
    req.on('close', () => {
      clearInterval(ping);
      clients.get(gameId)?.delete(c);
      changed(t);
    });
    await lock(gameId, async () => {
      // Les 4 joueurs sont venus au moins une fois : la première donne commence
      if (c.seat !== null && !t.joined.includes(c.seat)) t.joined.push(c.seat);
      // Le joueur revient : il reprend la main sur le robot
      if (c.seat !== null && t.robots.includes(c.seat)) {
        t.robots = t.robots.filter(x => x !== c.seat);
        say(t, `${nameOf(t, c.seat)} reprend la main.`);
      }
      if (t.status === 'waiting' && covered(t) && !t.event?.closed) startDeal(t);
      changed(t);
    });
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    const { pathname } = new URL(req.url, 'http://x');
    if (pathname === '/healthz') return json(res, 200, { ok: true });
    if (!pathname.startsWith('/api/')) return serveStatic(req, pathname, res);
    const device = deviceOf(req, res);
    try {
      const s = pathname.match(/^\/api\/tables\/([0-9a-f]{10})\/stream$/);
      if (s && req.method === 'GET') return await stream(req, res, s[1], device);
      const found = match(req.method, pathname);
      if (!found) throw new HttpError(404, 'Route inconnue');
      if (Object.values(found.params).some(v => !isId(v))) throw new HttpError(404, 'Introuvable');
      // JSON obligatoire en écriture : un autre site ne peut pas envoyer d'action sans « preflight » CORS
      if (req.method !== 'GET' && !String(req.headers['content-type']).startsWith('application/json'))
        throw new HttpError(415, 'Content-Type application/json requis');
      let raw = '';
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 5_000) throw new HttpError(413, 'Requête trop grande');
      }
      let body = {};
      if (raw) { try { body = JSON.parse(raw); } catch { throw new HttpError(400, 'JSON invalide'); } }
      if (typeof body !== 'object' || body === null) throw new HttpError(400, 'JSON invalide');
      json(res, 200, await found.handler({ params: found.params, body, device, req }));
    } catch (e) {
      if (!(e instanceof HttpError)) console.error(e);
      if (res.headersSent) return res.end();
      json(res, e.status || 500, { error: e.status ? e.message : 'Erreur serveur' });
    }
  });
  server.on('close', () => {
    for (const h of [...timers.values(), ...robotTimers.values()]) clearTimeout(h);
    timers.clear(); robotTimers.clear();
  });
  return server;
}

module.exports = { openDb, createApp };

if (require.main === module) {
  const port = Number(process.env.PORT) || 3001;
  const dbPath = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'jeu.db');
  const db = openDb(dbPath);
  const server = createApp(db, { scoreUrl: process.env.SCORE_URL, adminPin: process.env.ADMIN_PIN });
  server.listen(port, () => console.log(`Belote en ligne sur :${port} (db: ${dbPath}, score: ${process.env.SCORE_URL || 'http://127.0.0.1:3000'})`));
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { server.close(); db.close(); process.exit(0); });
}
