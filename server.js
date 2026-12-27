// Serveur HTTP + SQLite (node:sqlite, aucune dépendance npm).
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const planner = require('./planner');
const tournament = require('./tournament');
const coinche = require('./public/coinche');

const PUBLIC = path.join(__dirname, 'public');
const MAX_SCORE = 100_000;
const MAX_NAME = 40;
const MAX_ROUNDS = 30;
const THEMES = ['vert', 'bleu', 'bordeaux', 'violet', 'orange', 'ardoise'];
// Ambiances visuelles (décor, motifs, animation de l'écran salle), en plus des couleurs
const AMBIANCES = ['aucune', 'noel', 'nouvel-an', 'saint-valentin', 'paques', 'fete-travail', '14-juillet', 'halloween'];

const uid = () => crypto.randomBytes(5).toString('hex');
const cleanName = v => String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, MAX_NAME);

// Rend facultatives des colonnes déclarées NOT NULL : SQLite impose de reconstruire la table.
// Clés étrangères désactivées le temps de l'opération, sinon DROP TABLE supprimerait en cascade (donnes).
function relaxNotNull(db, table, cols) {
  const info = db.prepare(`SELECT name, "notnull" AS nn FROM pragma_table_info('${table}')`).all();
  if (!info.some(c => cols.includes(c.name) && c.nn)) return;
  let sql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table).sql;
  for (const c of cols) sql = sql.replace(new RegExp(`\\b${c} TEXT NOT NULL`), `${c} TEXT`);
  sql = sql.replace(/^CREATE TABLE\s+"?\w+"?/, `CREATE TABLE ${table}_new`);
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN');
    try {
      db.exec(sql);
      db.exec(`INSERT INTO ${table}_new SELECT * FROM ${table}; DROP TABLE ${table};
        ALTER TABLE ${table}_new RENAME TO ${table}; COMMIT`);
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  } finally { db.exec('PRAGMA foreign_keys = ON'); }
}

function openDb(dbPath) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS players (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  `);
  const gamesTable = name => `
  CREATE TABLE ${name} (
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    -- Joueurs : NULL possible pour une équipe inscrite sans ses joueurs (mode équipe)
    a1 TEXT REFERENCES players(id), a2 TEXT REFERENCES players(id),
    b1 TEXT REFERENCES players(id), b2 TEXT REFERENCES players(id),
    -- Scores NULL = match en cours (équipes formées, score saisi à la fin)
    sa INTEGER, sb INTEGER, table_no INTEGER,
    round INTEGER,   -- numéro de tour pour les parties planifiées, NULL pour un match ajouté à la main
    created_at INTEGER NOT NULL, finished_at INTEGER
  );`;
  const cols = db.prepare("SELECT name FROM pragma_table_info('games')").all().map(c => c.name);
  if (!cols.length) {
    db.exec(gamesTable('games'));
  } else if (!cols.includes('table_no')) {
    // Mise à niveau d'une ancienne base (reconstruction de la table, SQLite ne sait pas modifier les colonnes)
    db.exec('BEGIN');
    try {
      let eventId = null;
      if (!cols.includes('event_id')) {
        // Base sans événements : les parties existantes rejoignent un événement « Tournoi »
        const first = db.prepare('SELECT MIN(created_at) AS t FROM games').get().t;
        eventId = uid();
        if (first !== null) db.prepare('INSERT INTO events (id, name, created_at) VALUES (?, ?, ?)').run(eventId, 'Tournoi', first);
      }
      db.exec(gamesTable('games_new'));
      db.prepare(`INSERT INTO games_new (id, event_id, a1, a2, b1, b2, sa, sb, created_at, finished_at)
        SELECT id, ${eventId ? '?' : 'event_id'}, a1, a2, b1, b2, sa, sb, created_at, created_at FROM games`)
        .run(...(eventId ? [eventId] : []));
      db.exec('DROP TABLE games; ALTER TABLE games_new RENAME TO games; COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  // Colonnes ajoutées au fil des versions (ALTER TABLE suffit : colonnes facultatives)
  const addColumn = (table, col, def) => {
    if (!db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(col))
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
  };
  addColumn('games', 'round', 'INTEGER');
  addColumn('games', 'team_a', 'TEXT');   // équipes (événement en mode équipe)
  addColumn('games', 'team_b', 'TEXT');
  addColumn('games', 'stage', 'TEXT');    // 'group' (poule) ou 'ko' (phase finale), NULL hors tournoi
  addColumn('games', 'grp', 'INTEGER');   // numéro de poule (0 = A)
  addColumn('games', 'ko', 'INTEGER');    // phase finale : nombre d'équipes du tour (8 = quarts)
  addColumn('games', 'slot', 'INTEGER');  // phase finale : position du match dans le tableau
  addColumn('games', 'x1', 'TEXT REFERENCES players(id)');   // table de 5 : 5e joueur (un joueur passe à chaque donne)
  addColumn('games', 'scores', 'TEXT');   // table de 5 terminée : total de chaque joueur (JSON { id: points })
  addColumn('games', 'seats', 'TEXT');    // table de 5 : 'fixed' (places fixes) ou NULL (partenaires tournants)
  addColumn('events', 'five_seats', "TEXT NOT NULL DEFAULT 'rotate'");   // tables de 5 : 'rotate' ou 'fixed'
  addColumn('events', 'mode', "TEXT NOT NULL DEFAULT 'individual'");   // 'individual' ou 'team'
  addColumn('events', 'closed_at', 'INTEGER');
  addColumn('events', 'groups', 'INTEGER');    // tournoi : nombre de poules (NULL = pas de tournoi)
  addColumn('events', 'ko_size', 'INTEGER');   // tournoi : équipes au premier tour de la phase finale
  // Réglages de partie : saisie du score final ou donne par donne, fin de partie, décompte, arrondi, couleurs
  addColumn('events', 'entry', "TEXT NOT NULL DEFAULT 'total'");        // 'total' ou 'deals'
  addColumn('events', 'end_type', "TEXT NOT NULL DEFAULT 'points'");    // 'points' ou 'rounds'
  addColumn('events', 'end_value', 'INTEGER NOT NULL DEFAULT 1000');
  addColumn('events', 'count_mode', "TEXT NOT NULL DEFAULT 'points'");  // 'contract' ou 'points'
  addColumn('events', 'rounding', 'INTEGER NOT NULL DEFAULT 1');
  addColumn('events', 'theme', "TEXT NOT NULL DEFAULT 'vert'");
  addColumn('events', 'ambiance', "TEXT NOT NULL DEFAULT 'aucune'");
  db.exec(`
  -- Donnes d'une partie saisie donne par donne (points marqués calculés à la saisie)
  CREATE TABLE IF NOT EXISTS deals (
    game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    idx INTEGER NOT NULL,
    taker TEXT NOT NULL, contract INTEGER NOT NULL, coinche INTEGER NOT NULL, belote TEXT,
    points INTEGER, made INTEGER NOT NULL,
    pa INTEGER NOT NULL, pb INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (game_id, idx)
  );
  -- Équipes fixes d'un événement en mode équipe
  CREATE TABLE IF NOT EXISTS teams (
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    p1 TEXT REFERENCES players(id), p2 TEXT REFERENCES players(id),   -- joueurs facultatifs
    grp INTEGER,
    created_at INTEGER NOT NULL
  );
  -- Joueurs au repos pour un tour planifié (nombre de joueurs non multiple de 4)
  CREATE TABLE IF NOT EXISTS rests (
    event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    round INTEGER NOT NULL,
    player_id TEXT NOT NULL REFERENCES players(id),
    PRIMARY KEY (event_id, round, player_id)
  );
  `);
  relaxNotNull(db, 'games', ['a1', 'a2', 'b1', 'b2']);
  relaxNotNull(db, 'teams', ['p1', 'p2']);
  db.exec('CREATE INDEX IF NOT EXISTS games_event ON games(event_id)');

  // Joueurs inscrits à chaque événement (un joueur garde son identité d'un événement à l'autre)
  const hadRoster = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'event_players'").get();
  db.exec(`CREATE TABLE IF NOT EXISTS event_players (
    event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    player_id TEXT NOT NULL REFERENCES players(id),
    PRIMARY KEY (event_id, player_id)
  )`);
  if (!hadRoster) {
    // Migration : chaque événement reçoit ceux qui y ont joué ; les événements ouverts, tous les joueurs
    // (avant, les joueurs étaient communs : rien ne disparaît des listes en cours)
    db.exec(`INSERT OR IGNORE INTO event_players (event_id, player_id)
      SELECT event_id, p FROM (SELECT event_id, a1 AS p FROM games UNION SELECT event_id, a2 FROM games
        UNION SELECT event_id, b1 FROM games UNION SELECT event_id, b2 FROM games
        UNION SELECT event_id, player_id FROM rests UNION SELECT event_id, p1 FROM teams UNION SELECT event_id, p2 FROM teams)
      WHERE p IS NOT NULL;
      INSERT OR IGNORE INTO event_players (event_id, player_id)
      SELECT e.id, p.id FROM events e, players p WHERE e.closed_at IS NULL`);
  }
  addColumn('event_players', 'gone', 'INTEGER NOT NULL DEFAULT 0');   // parti en cours d'événement
  addColumn('games', 'five', 'INTEGER');          // 1 : table de 5 (même si elle est passée à 4 après un départ)
  addColumn('games', 'left_players', 'TEXT');
  // Table de 6 : 3e équipe (c1, c2) ; à chaque donne deux équipes jouent et la troisième sort (pout, pout2)
  addColumn('games', 'c1', 'TEXT REFERENCES players(id)'); addColumn('games', 'c2', 'TEXT REFERENCES players(id)');     // départs en cours de partie : JSON [{ id, idx }] (idx = 1re donne sans lui)
  db.exec('UPDATE games SET five = 1 WHERE x1 IS NOT NULL AND five IS NULL');
  // Joueurs de chaque donne (camp a, camp b, celui qui passe) : le décompte suit les joueurs réellement à la table
  addColumn('deals', 'pa1', 'TEXT'); addColumn('deals', 'pa2', 'TEXT');
  addColumn('deals', 'pb1', 'TEXT'); addColumn('deals', 'pb2', 'TEXT');
  addColumn('deals', 'pout', 'TEXT'); addColumn('deals', 'pout2', 'TEXT');
  // Donnes saisies avant : joueurs déduits de la table (sans départ possible à l'époque)
  for (const g of db.prepare(`SELECT DISTINCT g.id, a1, a2, b1, b2, x1, seats FROM games g JOIN deals d ON d.game_id = g.id
    WHERE d.pa1 IS NULL AND d.pb1 IS NULL`).all()) {
    for (const { idx } of db.prepare('SELECT idx FROM deals WHERE game_id = ? AND pa1 IS NULL AND pb1 IS NULL').all(g.id)) {
      const s = g.x1 ? coinche.fiveSeats([g.a1, g.a2, g.b1, g.b2, g.x1], idx, g.seats ?? 'rotate')
        : { a: [g.a1, g.a2], b: [g.b1, g.b2], out: null };
      db.prepare('UPDATE deals SET pa1 = ?, pa2 = ?, pb1 = ?, pb2 = ?, pout = ? WHERE game_id = ? AND idx = ?')
        .run(s.a[0], s.a[1], s.b[0], s.b[1], s.out, g.id, idx);
    }
  }
  // Tables de 5 terminées : totaux recalculés depuis les donnes (celui qui passe ne marque rien ; les
  // premières versions ramenaient les points au nombre de donnes). Sans effet si déjà à jour.
  for (const g of db.prepare('SELECT id, scores FROM games WHERE scores IS NOT NULL AND five = 1').all()) {
    const deals = db.prepare('SELECT pa, pb, pa1, pa2, pb1, pb2 FROM deals WHERE game_id = ? ORDER BY idx').all(g.id)
      .map(d => ({ pa: d.pa, pb: d.pb, a: [d.pa1, d.pa2], b: [d.pb1, d.pb2] }));
    if (!deals.length) continue;
    const scores = JSON.stringify(Object.fromEntries(Object.entries(coinche.pointsByPlayer(deals)).map(([id, t]) => [id, t.pts])));
    if (scores !== g.scores) db.prepare('UPDATE games SET scores = ? WHERE id = ?').run(scores, g.id);
  }
  return db;
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const round10 = n => Math.round(n / 10) * 10;
const isId = v => typeof v === 'string' && /^[0-9a-f]{10}$/.test(v);

// Scores tous deux vides → null (match en cours) ; sinon deux scores valides (arrondis à 10 si demandé)
function parseScores(body, rounding = true, three = false) {
  const empty = v => v === undefined || v === null || v === '';
  const keys = three ? ['sa', 'sb', 'sc'] : ['sa', 'sb'];
  if (keys.every(k => empty(body[k]))) return null;
  if (keys.some(k => empty(body[k]))) throw new HttpError(400, three ? 'Saisissez les trois scores' : 'Saisissez les deux scores');
  const scores = keys.map(k => Number(body[k])).map(n => (rounding ? round10(n) : n));
  if (!scores.every(n => Number.isInteger(n) && n >= 0 && n <= MAX_SCORE))
    throw new HttpError(400, `Scores invalides (entre 0 et ${MAX_SCORE})`);
  return scores;
}

function match(routes, method, pathname) {
  for (const [key, handler] of Object.entries(routes)) {
    const [m, pattern] = key.split(' ');
    if (m !== method) continue;
    const pp = pattern.split('/'), ap = pathname.split('/');
    if (pp.length !== ap.length) continue;
    const params = {};
    if (pp.every((seg, i) => seg.startsWith(':') ? (params[seg.slice(1)] = ap[i], true) : seg === ap[i]))
      return { handler, params, key };
  }
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.webmanifest': 'application/manifest+json' };

function serveStatic(req, pathname, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405).end();
  const file = path.normalize(path.join(PUBLIC, pathname === '/' ? 'index.html' : pathname));
  if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404).end('Not found');
    return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
}

const json = (res, status, data) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
};

// Code organisateur : comparaison en temps constant (empreintes de même longueur)
const sameSecret = (a, b) => crypto.timingSafeEqual(
  crypto.createHash('sha256').update(String(a)).digest(), crypto.createHash('sha256').update(String(b)).digest());
const MAX_PIN_FAILURES = 5;
const PIN_LOCK_MS = 10 * 60_000;

/**
 * options.adminPin : code organisateur. S'il est défini, la préparation et la gestion des événements
 * (paramètres, joueurs, équipes, tournoi, clôture, suppressions, corrections) l'exigent ; saisir les
 * scores reste ouvert aux joueurs. Sans code, tout est ouvert.
 */
function createApp(db, options = {}) {
  const adminPin = options.adminPin || null;
  // Essais ratés par adresse : au-delà de MAX_PIN_FAILURES, blocage temporaire
  const failures = new Map();
  // Version des données : change à chaque écriture ; sert d'ETag à GET /api/state (réponse 304 si inchangé)
  const boot = Date.now().toString(36);
  let version = 0;

  const transaction = fn => {
    db.exec('BEGIN');
    try { const r = fn(); db.exec('COMMIT'); return r; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
  };

  // Les joueurs sont communs à tous les événements ; chaque partie appartient à un événement.
  // État renvoyé aux terminaux. scope : undefined = tout ; 'home' = événements seuls (accueil) ;
  // un id d'événement = ses parties, donnes, équipes et inscriptions (écrans de l'événement).
  function getState(scope) {
    const events = db.prepare(`SELECT id, name, created_at AS createdAt, mode, closed_at AS closedAt,
      groups, ko_size AS koSize, entry, end_type AS endType, end_value AS endValue, count_mode AS count,
      rounding, theme, ambiance, five_seats AS fiveSeats,
      (SELECT COUNT(*) FROM games g WHERE g.event_id = e.id AND g.sa IS NOT NULL) AS played,
      (SELECT COUNT(*) FROM games g WHERE g.event_id = e.id AND g.sa IS NULL) AS todo
      FROM events e ORDER BY created_at, rowid`).all().map(e => ({ ...e, rounding: !!e.rounding }));
    const base = { events, protected: !!adminPin, jeuUrl: options.jeuUrl || null };
    if (scope === 'home') return { ...base, players: [], games: [], rests: [], teams: [], deals: [], roster: [] };
    const only = scope ? ' WHERE event_id = ?' : '';
    const args = scope ? [scope] : [];
    // used : le joueur apparaît quelque part (sinon il peut être supprimé définitivement)
    const players = db.prepare(`SELECT id, name, EXISTS (SELECT 1 FROM event_players WHERE player_id = p.id)
      OR EXISTS (SELECT 1 FROM games WHERE p.id IN (a1, a2, b1, b2, x1, c1, c2)) OR EXISTS (SELECT 1 FROM teams WHERE p.id IN (p1, p2)) AS used,
      (SELECT COUNT(*) FROM event_players WHERE player_id = p.id) AS events
      FROM players p ORDER BY created_at, rowid`).all().map(p => ({ ...p, used: !!p.used }));
    const games = db.prepare(`SELECT * FROM games${only} ORDER BY created_at, rowid`).all(...args)
      .map(g => ({ id: g.id, eventId: g.event_id, a: [g.a1, g.a2], b: [g.b1, g.b2], x: g.x1, scores: g.scores ? JSON.parse(g.scores) : null,
        seats: g.five ? g.seats ?? 'rotate' : null, five: !!g.five, ...(g.c1 ? { six: true, c: [g.c1, g.c2] } : {}),
        left: g.left_players ? JSON.parse(g.left_players) : [],
        sa: g.sa, sb: g.sb,
        table: g.table_no, round: g.round, finishedAt: g.finished_at,
        teamA: g.team_a, teamB: g.team_b, stage: g.stage, grp: g.grp, ko: g.ko, slot: g.slot }));
    const rests = db.prepare(`SELECT event_id AS eventId, round, player_id AS playerId FROM rests${only} ORDER BY round`).all(...args);
    const teams = db.prepare(`SELECT id, event_id AS eventId, name, p1, p2, grp FROM teams${only} ORDER BY created_at, rowid`).all(...args)
      .map(({ p1, p2, ...t }) => ({ ...t, players: [p1, p2] }));
    const deals = db.prepare(`SELECT game_id AS gameId, idx, taker, contract, coinche, belote, points, made, pa, pb,
      pa1, pa2, pb1, pb2, pout, pout2 FROM deals${scope ? ' WHERE game_id IN (SELECT id FROM games WHERE event_id = ?)' : ''} ORDER BY game_id, idx`).all(...args)
      .map(({ pa1, pa2, pb1, pb2, pout, pout2, ...d }) => ({ ...d, made: !!d.made, a: [pa1, pa2], b: [pb1, pb2], out: pout,
        ...(pout2 ? { out2: pout2 } : {}) }));
    const roster = db.prepare(`SELECT event_id AS eventId, player_id AS playerId, gone FROM event_players${only}`).all(...args)
      .map(r => ({ ...r, gone: !!r.gone }));
    return { ...base, players, games, rests, teams, deals, roster };
  }

  // Tour planifié en cours : le plus petit tour qui a encore des matchs sans score
  const currentRound = eventId =>
    db.prepare('SELECT MIN(round) AS r FROM games WHERE event_id = ? AND sa IS NULL AND round IS NOT NULL').get(eventId).r;

  const getEvent = id => {
    const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(id);
    if (!ev) throw new HttpError(404, 'Événement introuvable (supprimé depuis un autre appareil ?)');
    return ev;
  };
  const assertOpen = ev => {
    if (ev.closed_at) throw new HttpError(409, `L'événement « ${ev.name} » est clos : rouvrez-le pour le modifier.`);
    return ev;
  };
  const gameOf = id => {
    const g = db.prepare('SELECT * FROM games WHERE id = ?').get(id);
    if (!g) throw new HttpError(404, 'Partie introuvable (supprimée depuis un autre appareil ?)');
    return g;
  };
  const nextRound = eventId => (db.prepare('SELECT MAX(round) AS r FROM games WHERE event_id = ?').get(eventId).r ?? 0) + 1;
  const insertGame = db.prepare(`INSERT INTO games (id, event_id, a1, a2, b1, b2, sa, sb, table_no, round, created_at,
    finished_at, team_a, team_b, stage, grp, ko, slot, x1, seats, five) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  // Table de 5 (five = 1), même passée à 4 après un départ ; x1 = 5e joueur tant qu'ils sont 5 à la table
  const isFive = g => !!g.five;
  const fivePlayers = g => [g.a1, g.a2, g.b1, g.b2, g.x1];
  const seatMode = g => g.seats ?? 'rotate';
  const leftOf = g => (g.left_players ? JSON.parse(g.left_players) : []);
  const lineupOf = g => [g.a1, g.a2, g.b1, g.b2, g.x1, g.c1, g.c2].filter(Boolean);
  // Table de 6 : 3 équipes fixes, une sort à chaque donne
  const isSix = g => !!g.c1;
  const sixTeams = g => [[g.a1, g.a2], [g.b1, g.b2], [g.c1, g.c2]];
  // Camps de la donne idx d'après les joueurs actuellement à la table (out : celui ou ceux qui ne jouent pas)
  const seatsFor = (g, idx) => (isSix(g) ? coinche.sixSeats(sixTeams(g), idx)
    : g.x1 ? coinche.fiveSeats(fivePlayers(g), idx, seatMode(g)) : { a: [g.a1, g.a2], b: [g.b1, g.b2], out: null });
  // Scores individuels d'une table de 6 saisie à la main (score final de chaque équipe)
  const sixScoresMap = (g, scores) => Object.fromEntries(sixTeams(g).flatMap((t, i) => t.map(id => [id, scores[i]])));
  const dealRows = gameId => db.prepare('SELECT pa, pb, pa1, pa2, pb1, pb2 FROM deals WHERE game_id = ? ORDER BY idx').all(gameId)
    .map(d => ({ pa: d.pa, pb: d.pb, a: [d.pa1, d.pa2], b: [d.pb1, d.pb2] }));
  // Points de chaque joueur d'après les donnes jouées (les joueurs actuels de la table figurent, même à 0)
  const pointsMap = (g, deals) => {
    const pts = Object.fromEntries(Object.entries(coinche.pointsByPlayer(deals)).map(([id, t]) => [id, t.pts]));
    for (const id of lineupOf(g)) pts[id] ??= 0;
    return pts;
  };
  const finishGame = (g, sa, sb, scores) => db.prepare('UPDATE games SET sa = ?, sb = ?, scores = ?, finished_at = ? WHERE id = ?')
    .run(sa, sb, scores ? JSON.stringify(scores) : null, Date.now(), g.id);
  // Partie à 4 terminée par un score final saisi à la main après un départ : celui qui part garde le
  // score de son camp à son départ, son remplaçant le reste ; les autres prennent le score de leur camp
  function splitAfterLeave(g, scores) {
    const indiv = Object.fromEntries(Object.entries(coinche.pointsByPlayer(dealRows(g.id))).map(([id, t]) => [id, t.pts]));
    for (const id of [g.a1, g.a2]) if (id) indiv[id] = scores[0];
    for (const id of [g.b1, g.b2]) if (id) indiv[id] = scores[1];
    for (const l of leftOf(g)) if (l.at) {
      indiv[l.id] = l.at[l.side];
      if (l.by && l.by in indiv) indiv[l.by] = Math.max(0, scores[l.side] - l.at[l.side]);
    }
    return indiv;
  }
  // Remplace un joueur dans les donnes d'une partie (deux passes : un échange de places reste juste)
  function renameInDeals(gameId, from, to) {
    for (const c of ['pa1', 'pa2', 'pb1', 'pb2', 'pout', 'pout2'])
      db.prepare(`UPDATE deals SET ${c} = ? WHERE game_id = ? AND ${c} = ?`).run('~' + to, gameId, from);
  }
  const settleDealRenames = gameId => { for (const c of ['pa1', 'pa2', 'pb1', 'pb2', 'pout', 'pout2'])
    db.prepare(`UPDATE deals SET ${c} = substr(${c}, 2) WHERE game_id = ? AND ${c} LIKE '~%'`).run(gameId); };
  // Fin de partie en saisie donne par donne
  function checkEnd(g, ev) {
    const deals = dealRows(g.id), n = deals.length, end = { type: ev.end_type, value: ev.end_value };
    if (isSix(g)) {
      // Table de 6 : en donnes, multiple de 3 (chaque équipe sort autant de fois) ; en points, dès qu'une équipe atteint l'objectif
      const pts = pointsMap(g, deals);
      const over = end.type === 'rounds' ? n >= coinche.sixRounds(end.value) : n > 0 && lineupOf(g).some(id => pts[id] >= end.value);
      if (over) finishGame(g, 0, 0, pts);
      return;
    }
    if (isFive(g)) {
      // Table de 5 : en donnes, multiple de 5 ; en points, en fin de tour de 5 donnes (à tout moment une fois passée à 4)
      const pts = pointsMap(g, deals);
      const over = end.type === 'rounds' ? n >= coinche.fiveRounds(end.value)
        : n > 0 && (!g.x1 || n % 5 === 0) && lineupOf(g).some(id => pts[id] >= end.value);
      if (over) finishGame(g, 0, 0, pts);   // sa/sb = 0 : marque seulement la partie terminée
      return;
    }
    const sa = deals.reduce((t, d) => t + d.pa, 0), sb = deals.reduce((t, d) => t + d.pb, 0);
    if (coinche.isOver(sa, sb, n, end, g.stage === 'ko')) {
      finishGame(g, sa, sb, leftOf(g).length ? pointsMap(g, deals) : null);
      if (g.stage === 'ko') advanceKnockout(g.event_id, g.ko);
    }
  }
  // Tours planifiés : insertion (planification, ou replanification après un départ)
  function insertRounds(ev, players, rounds, first, fives, sixes = false) {
    const games = db.prepare('SELECT a1, a2, b1, b2, x1, c1, c2 FROM games WHERE event_id = ?').all(ev.id)
      .map(g => (g.c1 ? [g.a1, g.a2, g.b1, g.b2, g.c1, g.c2] : [g.a1, g.a2, g.b1, g.b2, g.x1]));
    const rests = db.prepare('SELECT player_id FROM rests WHERE event_id = ?').all(ev.id).map(r => r.player_id);
    const result = planner.plan(players, rounds, { games, rests }, Math.random, { fives, sixes });
    const now = Date.now();
    const addGame = db.prepare(`INSERT INTO games (id, event_id, a1, a2, b1, b2, x1, seats, five, table_no, round, created_at, c1, c2)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const addRest = db.prepare('INSERT INTO rests (event_id, round, player_id) VALUES (?, ?, ?)');
    enroll(ev.id, players);
    result.rounds.forEach(({ tables, rest }, i) => {
      tables.forEach((t, j) => {
        const six = t.length === 6, five = t.length === 5;
        addGame.run(uid(), ev.id, t[0], t[1], t[2], t[3], five ? t[4] : null, five ? newSeats(ev) : null,
          five ? 1 : null, j + 1, first + i, now, six ? t[4] : null, six ? t[5] : null);
      });
      rest.forEach(id => addRest.run(ev.id, first + i, id));
    });
    return result;
  }
  // Mode de placement d'une nouvelle table de 5 : celui de l'événement
  const newSeats = ev => (ev.five_seats === 'fixed' ? 'fixed' : null);
  // Match entre deux équipes fixes : les joueurs sont repris de l'équipe
  const teamGame = (eventId, ta, tb, extra) => {
    const t = id => db.prepare('SELECT p1, p2 FROM teams WHERE id = ?').get(id);
    const [x, y] = [t(ta), t(tb)];
    insertGame.run(uid(), eventId, x.p1, x.p2, y.p1, y.p2, extra.sa ?? null, extra.sb ?? null, extra.table ?? null,
      extra.round ?? null, Date.now(), extra.sa != null ? Date.now() : null, ta, tb,
      extra.stage ?? null, extra.grp ?? null, extra.ko ?? null, extra.slot ?? null, null, null, null);
  };
  const winnerOf = g => (g.sa > g.sb ? g.team_a : g.team_b);
  // Un joueur qui joue dans un événement y est inscrit
  // (un joueur parti qui rejoue redevient présent)
  const enroll = (eventId, ids) => ids.filter(Boolean).forEach(id =>
    db.prepare(`INSERT INTO event_players (event_id, player_id) VALUES (?, ?)
      ON CONFLICT (event_id, player_id) DO UPDATE SET gone = 0`).run(eventId, id));
  const playerName = id => (id ? db.prepare('SELECT name FROM players WHERE id = ?').get(id)?.name : undefined);
  const scoring = ev => ({ count: ev.count_mode, rounding: !!ev.rounding });

  // Un résultat qui contredirait la suite du tournoi (poules figées, vainqueur déjà qualifié) est refusé
  function assertResultEditable(g, newScores) {
    if (g.stage === 'group' && db.prepare("SELECT 1 FROM games WHERE event_id = ? AND stage = 'ko'").get(g.event_id))
      throw new HttpError(409, 'La phase finale a commencé : les résultats des poules sont figés.');
    if (g.stage === 'ko' && g.sa !== null && db.prepare("SELECT 1 FROM games WHERE event_id = ? AND stage = 'ko' AND ko = ?").get(g.event_id, g.ko / 2)
      && (!newScores || (newScores[0] > newScores[1]) !== (g.sa > g.sb)))
      throw new HttpError(409, 'Le tour suivant est déjà lancé : cette modification changerait le vainqueur.');
  }

  // Validation des réglages de partie (PATCH /api/events/:id)
  function parseSettings(body, ev) {
    const s = {
      entry: body.entry ?? ev.entry, end_type: body.endType ?? ev.end_type, end_value: Number(body.endValue ?? ev.end_value),
      count_mode: body.count ?? ev.count_mode, rounding: body.rounding ?? !!ev.rounding, theme: body.theme ?? ev.theme,
      ambiance: body.ambiance ?? ev.ambiance, five_seats: body.fiveSeats ?? ev.five_seats,
    };
    if (!['total', 'deals'].includes(s.entry)) throw new HttpError(400, 'Mode de saisie invalide');
    if (!['points', 'rounds'].includes(s.end_type)) throw new HttpError(400, 'Fin de partie invalide');
    const [min, max] = s.end_type === 'rounds' ? [1, 50] : [100, 10_000];
    if (!Number.isInteger(s.end_value) || s.end_value < min || s.end_value > max)
      throw new HttpError(400, s.end_type === 'rounds' ? `Nombre de donnes : entre ${min} et ${max}` : `Objectif : entre ${min} et ${max} points`);
    if (!['contract', 'points'].includes(s.count_mode)) throw new HttpError(400, 'Décompte invalide');
    if (typeof s.rounding !== 'boolean') throw new HttpError(400, 'Arrondi invalide');
    if (!THEMES.includes(s.theme)) throw new HttpError(400, 'Couleurs invalides');
    if (!AMBIANCES.includes(s.ambiance)) throw new HttpError(400, 'Ambiance invalide');
    if (!['rotate', 'fixed'].includes(s.five_seats)) throw new HttpError(400, 'Tables de 5 : réglage invalide');
    return { ...s, rounding: s.rounding ? 1 : 0 };
  }

  // Phase finale : quand tous les matchs d'un tour sont joués, le tour suivant est créé
  function advanceKnockout(eventId, ko) {
    const games = db.prepare("SELECT * FROM games WHERE event_id = ? AND stage = 'ko' AND ko = ? ORDER BY slot").all(eventId, ko);
    if (ko <= 2 || games.some(g => g.sa === null)) return;
    if (db.prepare("SELECT 1 FROM games WHERE event_id = ? AND stage = 'ko' AND ko = ?").get(eventId, ko / 2)) return;
    const round = nextRound(eventId);
    tournament.nextKnockoutRound(games.map(winnerOf)).forEach(([ta, tb], i) =>
      teamGame(eventId, ta, tb, { table: i + 1, round, stage: 'ko', ko: ko / 2, slot: i }));
  }

  const eventName = (body, exceptId = '') => {
    const name = cleanName(body.name);
    if (!name) throw new HttpError(400, 'Nom requis');
    if (db.prepare('SELECT 1 FROM events WHERE name = ? COLLATE NOCASE AND id != ?').get(name, exceptId))
      throw new HttpError(409, `L'événement « ${name} » existe déjà.`);
    return name;
  };

  const routes = {
    // ?scope=home (accueil), ?event=<id> ou ?game=<id> (écrans d'un événement), rien = tout (fiche joueur)
    'GET /api/state': ({ query }) => {
      if (query.get('scope') === 'home') return getState('home');
      const gameId = query.get('game');
      const eventId = gameId ? db.prepare('SELECT event_id FROM games WHERE id = ?').get(gameId)?.event_id : query.get('event');
      if (eventId && db.prepare('SELECT 1 FROM events WHERE id = ?').get(eventId)) return getState(eventId);
      return gameId || query.get('event') ? getState('home') : getState();   // partie ou événement supprimé
    },

    // Vérifie le code organisateur (pour déverrouiller la gestion sur un appareil)
    'POST /api/admin/check': ({ isAdmin }) => {
      if (!isAdmin()) throw new HttpError(401, 'Code organisateur incorrect.');
      return { ok: true };
    },

    'POST /api/events': ({ body }) => {
      const id = uid();
      const mode = body.mode ?? 'individual';
      if (!['individual', 'team'].includes(mode)) throw new HttpError(400, 'Mode invalide');
      // Ambiance et couleurs facultatives dès la création (l'interface propose celle de la période)
      const ambiance = body.ambiance ?? 'aucune', theme = body.theme ?? 'vert';
      if (!AMBIANCES.includes(ambiance)) throw new HttpError(400, 'Ambiance invalide');
      if (!THEMES.includes(theme)) throw new HttpError(400, 'Couleurs invalides');
      db.prepare('INSERT INTO events (id, name, created_at, mode, ambiance, theme) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, eventName(body), Date.now(), mode, ambiance, theme);
      return { ...getState(), created: id };
    },

    // Renommer, changer de mode (tant que rien n'est joué), clore ou rouvrir
    'PATCH /api/events/:id': ({ params, body }) => {
      const ev = getEvent(params.id);
      transaction(() => {
        if (body.name !== undefined) db.prepare('UPDATE events SET name = ? WHERE id = ?').run(eventName(body, ev.id), ev.id);
        if (body.mode !== undefined && body.mode !== ev.mode) {
          assertOpen(ev);
          if (!['individual', 'team'].includes(body.mode)) throw new HttpError(400, 'Mode invalide');
          if (db.prepare('SELECT 1 FROM games WHERE event_id = ? UNION SELECT 1 FROM teams WHERE event_id = ?').get(ev.id, ev.id))
            throw new HttpError(409, 'Le mode ne peut plus changer : cet événement a déjà des parties ou des équipes.');
          db.prepare('UPDATE events SET mode = ? WHERE id = ?').run(body.mode, ev.id);
        }
        if (body.closed === true && !ev.closed_at) {
          if (db.prepare('SELECT 1 FROM games WHERE event_id = ? AND sa IS NULL').get(ev.id))
            throw new HttpError(409, 'Des parties sont encore en cours ou planifiées : saisissez leurs scores ou supprimez-les avant de clore.');
          db.prepare('UPDATE events SET closed_at = ? WHERE id = ?').run(Date.now(), ev.id);
        }
        if (body.closed === false) db.prepare('UPDATE events SET closed_at = NULL WHERE id = ?').run(ev.id);
        if (body.settings !== undefined) {
          if (typeof body.settings !== 'object' || body.settings === null) throw new HttpError(400, 'Réglages invalides');
          const s = parseSettings(body.settings, ev);
          // Les couleurs et l'ambiance restent modifiables sur un événement clos, pas les règles de partie
          const rulesChanged = ['entry', 'end_type', 'end_value', 'count_mode', 'rounding', 'five_seats'].some(k => s[k] !== ev[k]);
          if (rulesChanged) assertOpen(getEvent(ev.id));
          db.prepare(`UPDATE events SET entry = ?, end_type = ?, end_value = ?, count_mode = ?, rounding = ?, theme = ?,
            ambiance = ?, five_seats = ? WHERE id = ?`).run(s.entry, s.end_type, s.end_value, s.count_mode, s.rounding, s.theme, s.ambiance,
            s.five_seats, ev.id);
          // Tables de 5 pas encore commencées (sans donne) : elles suivent le nouveau réglage ; les autres gardent le leur
          if (s.five_seats !== ev.five_seats) db.prepare(`UPDATE games SET seats = ? WHERE event_id = ? AND x1 IS NOT NULL AND sa IS NULL
            AND NOT EXISTS (SELECT 1 FROM deals WHERE game_id = games.id)`).run(s.five_seats === 'fixed' ? 'fixed' : null, ev.id);
        }
      });
      return getState();
    },

    'DELETE /api/events/:id': ({ params }) => {
      transaction(() => {
        db.prepare('DELETE FROM games WHERE event_id = ?').run(params.id);
        db.prepare('DELETE FROM rests WHERE event_id = ?').run(params.id);
        db.prepare('DELETE FROM teams WHERE event_id = ?').run(params.id);
        db.prepare('DELETE FROM event_players WHERE event_id = ?').run(params.id);
        db.prepare('DELETE FROM events WHERE id = ?').run(params.id);
      });
      return getState();
    },

    // Planification automatique de plusieurs tours, ajoutés après les tours existants
    'POST /api/events/:id/plan': ({ params, body }) => {
      const ev = assertOpen(getEvent(params.id));
      if (ev.mode !== 'individual') throw new HttpError(400, 'La planification des partenaires concerne les événements en individuel.');
      const { players } = body;
      const rounds = Number(body.rounds);
      if (!Array.isArray(players) || !players.every(isId) || new Set(players).size !== players.length)
        throw new HttpError(400, 'Liste de joueurs invalide');
      if (players.length < 4) throw new HttpError(400, 'Il faut au moins 4 joueurs');
      const known = db.prepare(`SELECT COUNT(*) AS n FROM players WHERE id IN (${players.map(() => '?').join()})`).get(...players).n;
      if (known !== players.length) throw new HttpError(400, 'Joueur inconnu (supprimé depuis un autre appareil ?)');
      if (!Number.isInteger(rounds) || rounds < 1 || rounds > MAX_ROUNDS)
        throw new HttpError(400, `Nombre de tours invalide (entre 1 et ${MAX_ROUNDS})`);
      if (db.prepare('SELECT 1 FROM games WHERE event_id = ? AND sa IS NULL AND round IS NULL').get(params.id))
        throw new HttpError(409, 'Terminez ou annulez les parties en cours avant de planifier des tours.');

      // Tout ce qui a été joué ou prévu dans l'événement compte pour éviter les répétitions ;
      // tables de 5 plutôt que des joueurs au repos, sauf demande contraire
      const first = (db.prepare('SELECT MAX(round) AS r FROM games WHERE event_id = ?').get(params.id).r ?? 0) + 1;
      let result;
      transaction(() => { result = insertRounds(ev, players, rounds, first, body.fives !== false, body.sixes === true); });
      return { ...getState(), plan: { from: first, to: first + rounds - 1,
        partnerRepeats: result.partnerRepeats, opponentRepeats: result.opponentRepeats } };
    },

    // Supprime les matchs planifiés pas encore joués (les parties terminées restent)
    'DELETE /api/events/:id/plan': ({ params }) => {
      assertOpen(getEvent(params.id));
      transaction(() => {
        db.prepare('DELETE FROM games WHERE event_id = ? AND sa IS NULL AND round IS NOT NULL AND stage IS NULL').run(params.id);
        db.prepare(`DELETE FROM rests WHERE event_id = ? AND round NOT IN
          (SELECT round FROM games WHERE event_id = ? AND round IS NOT NULL)`).run(params.id, params.id);
      });
      return getState();
    },

    'POST /api/events/:id/teams': ({ params, body }) => {
      const ev = assertOpen(getEvent(params.id));
      if (ev.mode !== 'team') throw new HttpError(400, "Cet événement n'est pas en mode équipe.");
      if (ev.groups) throw new HttpError(409, 'Le tournoi est lancé : les équipes ne peuvent plus changer.');
      // Joueurs facultatifs (0, 1 ou 2) : un nom d'équipe peut suffire
      const ids = (body.players ?? []).filter(Boolean);
      if (!Array.isArray(body.players ?? []) || ids.length > 2 || !ids.every(isId) || new Set(ids).size !== ids.length)
        throw new HttpError(400, 'Choisissez au plus 2 joueurs différents');
      const names = ids.map(playerName);
      if (names.includes(undefined)) throw new HttpError(400, 'Joueur inconnu (supprimé depuis un autre appareil ?)');
      for (const [i, id] of ids.entries()) {
        const other = db.prepare('SELECT name FROM teams WHERE event_id = ? AND ? IN (p1, p2)').get(ev.id, id);
        if (other) throw new HttpError(409, `${names[i]} fait déjà partie de l'équipe « ${other.name} ».`);
      }
      const name = cleanName(body.name) || names.join(' & ');
      if (!name) throw new HttpError(400, "Donnez un nom à l'équipe (ou choisissez ses joueurs)");
      if (db.prepare('SELECT 1 FROM teams WHERE event_id = ? AND name = ? COLLATE NOCASE').get(ev.id, name))
        throw new HttpError(409, `L'équipe « ${name} » existe déjà.`);
      transaction(() => {
        db.prepare('INSERT INTO teams (id, event_id, name, p1, p2, created_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(uid(), ev.id, name, ids[0] ?? null, ids[1] ?? null, Date.now());
        enroll(ev.id, ids);
      });
      return getState();
    },

    'PATCH /api/teams/:id': ({ params, body }) => {
      const team = db.prepare('SELECT * FROM teams WHERE id = ?').get(params.id);
      if (!team) throw new HttpError(404, 'Équipe introuvable');
      assertOpen(getEvent(team.event_id));
      const name = cleanName(body.name);
      if (!name) throw new HttpError(400, 'Nom requis');
      if (db.prepare('SELECT 1 FROM teams WHERE event_id = ? AND name = ? COLLATE NOCASE AND id != ?').get(team.event_id, name, team.id))
        throw new HttpError(409, `L'équipe « ${name} » existe déjà.`);
      db.prepare('UPDATE teams SET name = ? WHERE id = ?').run(name, team.id);
      return getState();
    },

    'DELETE /api/teams/:id': ({ params }) => {
      const team = db.prepare('SELECT * FROM teams WHERE id = ?').get(params.id);
      if (!team) return getState();
      const ev = assertOpen(getEvent(team.event_id));
      if (ev.groups) throw new HttpError(409, 'Le tournoi est lancé : les équipes ne peuvent plus changer.');
      if (db.prepare('SELECT 1 FROM games WHERE ? IN (team_a, team_b)').get(team.id))
        throw new HttpError(409, "Cette équipe a des parties enregistrées : supprimez-les d'abord.");
      db.prepare('DELETE FROM teams WHERE id = ?').run(team.id);
      return getState();
    },

    // Lance le tournoi : tirage des poules et matchs de poule (chacun contre chacun), en tours
    'POST /api/events/:id/tournament': ({ params, body }) => {
      const ev = assertOpen(getEvent(params.id));
      if (ev.mode !== 'team') throw new HttpError(400, 'Le tournoi se joue en mode équipe.');
      if (ev.groups) throw new HttpError(409, 'Le tournoi est déjà lancé.');
      if (db.prepare('SELECT 1 FROM games WHERE event_id = ? AND sa IS NULL').get(ev.id))
        throw new HttpError(409, 'Terminez ou annulez les parties en cours avant de lancer le tournoi.');
      const teams = db.prepare('SELECT id FROM teams WHERE event_id = ? ORDER BY created_at, rowid').all(ev.id).map(t => t.id);
      const groups = Number(body.groups), koSize = Number(body.koSize);
      try { tournament.checkConfig(teams.length, groups, koSize); }
      catch (e) { throw new HttpError(400, e.message); }

      const drawn = tournament.drawGroups(teams, groups);
      const schedules = drawn.map(tournament.roundRobin);
      const first = nextRound(ev.id);
      transaction(() => {
        db.prepare('UPDATE events SET groups = ?, ko_size = ? WHERE id = ?').run(groups, koSize, ev.id);
        drawn.forEach((ids, g) => ids.forEach(id => db.prepare('UPDATE teams SET grp = ? WHERE id = ?').run(g, id)));
        // L'équipe exemptée d'un tour (poule impaire) est celle de la poule qui n'y joue pas : rien à stocker
        const rounds = Math.max(...schedules.map(s => s.length));
        for (let r = 0; r < rounds; r++) {
          let table = 0;
          schedules.forEach((sched, g) => {
            for (const [ta, tb] of sched[r]?.pairs ?? []) teamGame(ev.id, ta, tb, { table: ++table, round: first + r, stage: 'group', grp: g });
          });
        }
      });
      return getState();
    },

    // Phase finale : les meilleures équipes de chaque poule, croisées entre poules
    'POST /api/events/:id/tournament/final': ({ params }) => {
      const ev = assertOpen(getEvent(params.id));
      if (!ev.groups) throw new HttpError(409, "Le tournoi n'est pas lancé.");
      if (db.prepare("SELECT 1 FROM games WHERE event_id = ? AND stage = 'ko'").get(ev.id))
        throw new HttpError(409, 'La phase finale a déjà commencé.');
      if (db.prepare("SELECT 1 FROM games WHERE event_id = ? AND stage = 'group' AND sa IS NULL").get(ev.id))
        throw new HttpError(409, 'Toutes les parties de poule doivent être jouées avant la phase finale.');
      const perGroup = ev.ko_size / ev.groups;
      const games = db.prepare("SELECT team_a AS ta, team_b AS tb, sa, sb FROM games WHERE event_id = ? AND stage = 'group'").all(ev.id);
      const qualified = Array.from({ length: ev.groups }, (_, g) => {
        const ids = db.prepare('SELECT id FROM teams WHERE event_id = ? AND grp = ? ORDER BY name').all(ev.id, g).map(t => t.id);
        return tournament.standings(ids, games).slice(0, perGroup).map(t => t.id);
      });
      const round = nextRound(ev.id);
      transaction(() => tournament.firstKnockoutRound(qualified).forEach(([ta, tb], i) =>
        teamGame(ev.id, ta, tb, { table: i + 1, round, stage: 'ko', ko: ev.ko_size, slot: i })));
      return getState();
    },

    // Réinitialise le tournoi : supprime ses matchs (joués ou non) et le tirage des poules
    'DELETE /api/events/:id/tournament': ({ params }) => {
      const ev = assertOpen(getEvent(params.id));
      transaction(() => {
        db.prepare('DELETE FROM games WHERE event_id = ? AND stage IS NOT NULL').run(ev.id);
        db.prepare(`DELETE FROM rests WHERE event_id = ? AND round NOT IN
          (SELECT round FROM games WHERE event_id = ? AND round IS NOT NULL)`).run(ev.id, ev.id);
        db.prepare('UPDATE teams SET grp = NULL WHERE event_id = ?').run(ev.id);
        db.prepare('UPDATE events SET groups = NULL, ko_size = NULL WHERE id = ?').run(ev.id);
      });
      return getState();
    },

    // Inscrire des joueurs à un événement : par nom (joueur existant réutilisé, sinon créé) ou par ids
    'POST /api/events/:id/players': ({ params, body }) => {
      const ev = assertOpen(getEvent(params.id));
      let ids;
      if (body.ids !== undefined) {
        if (!Array.isArray(body.ids) || !body.ids.length || !body.ids.every(isId)) throw new HttpError(400, 'Liste de joueurs invalide');
        if (body.ids.some(id => !playerName(id))) throw new HttpError(400, 'Joueur inconnu (supprimé depuis un autre appareil ?)');
        ids = body.ids;
      } else {
        const name = cleanName(body.name);
        if (!name) throw new HttpError(400, 'Nom requis');
        const existing = db.prepare('SELECT id, name FROM players WHERE name = ? COLLATE NOCASE').get(name);
        if (existing && db.prepare('SELECT 1 FROM event_players WHERE event_id = ? AND player_id = ?').get(ev.id, existing.id))
          throw new HttpError(409, `« ${existing.name} » est déjà inscrit à cet événement.`);
        ids = [existing?.id ?? uid()];
        if (!existing) db.prepare('INSERT INTO players (id, name, created_at) VALUES (?, ?, ?)').run(ids[0], name, Date.now());
      }
      transaction(() => enroll(ev.id, ids));
      return getState();
    },

    // Remplacer un joueur par un autre dans un événement.
    // scope 'upcoming' : parties non terminées (en cours, tours planifiés), équipes et repos de ces
    //   tours ; les résultats déjà joués restent à l'ancien joueur (remplaçant en cours de soirée).
    // scope 'all' : toutes les parties de l'événement, y compris jouées (erreur de joueur).
    'POST /api/events/:id/players/:player/replace': ({ params, body }) => {
      const ev = assertOpen(getEvent(params.id));
      const old = params.player;
      const inEvent = id => !!db.prepare('SELECT 1 FROM event_players WHERE event_id = ? AND player_id = ?').get(ev.id, id);
      if (!inEvent(old)) throw new HttpError(404, "Ce joueur n'est pas inscrit à cet événement.");
      const scope = body.scope ?? 'upcoming';
      if (!['upcoming', 'all'].includes(scope)) throw new HttpError(400, 'Portée invalide');
      let by, created = null;
      if (body.id !== undefined) {
        if (!isId(body.id) || !playerName(body.id)) throw new HttpError(400, 'Joueur inconnu (supprimé depuis un autre appareil ?)');
        by = body.id;
      } else {
        const name = cleanName(body.name);
        if (!name) throw new HttpError(400, 'Nom du remplaçant requis');
        by = db.prepare('SELECT id FROM players WHERE name = ? COLLATE NOCASE').get(name)?.id;
        if (!by) created = { id: (by = uid()), name };
      }
      if (by === old) throw new HttpError(400, 'Choisissez un autre joueur.');
      if (inEvent(by)) throw new HttpError(409, `« ${playerName(by)} » est déjà inscrit à cet événement.`);
      const only = scope === 'all' ? '' : ' AND sa IS NULL';
      transaction(() => {
        if (created) db.prepare('INSERT INTO players (id, name, created_at) VALUES (?, ?, ?)').run(created.id, created.name, Date.now());
        for (const g of db.prepare(`SELECT * FROM games WHERE event_id = ? AND ? IN (a1, a2, b1, b2, x1, c1, c2)${only}`).all(ev.id, old)) {
          const n = db.prepare('SELECT COUNT(*) AS n FROM deals WHERE game_id = ?').get(g.id).n;
          if (scope === 'all') { renameInDeals(g.id, old, by); settleDealRenames(g.id); }
          // Partie commencée : l'ancien joueur garde les points des donnes jouées, le remplaçant prend la suite
          else if (n) db.prepare('UPDATE games SET left_players = ? WHERE id = ?').run(JSON.stringify([...leftOf(g), { id: old, idx: n }]), g.id);
        }
        if (scope === 'all') for (const g of db.prepare('SELECT id, left_players FROM games WHERE event_id = ? AND left_players IS NOT NULL').all(ev.id)) {
          renameInDeals(g.id, old, by); settleDealRenames(g.id);
          db.prepare('UPDATE games SET left_players = ? WHERE id = ?').run(JSON.stringify(leftOf(g).map(l => (l.id === old ? { ...l, id: by } : l))), g.id);
        }
        for (const c of ['a1', 'a2', 'b1', 'b2', 'x1', 'c1', 'c2'])
          db.prepare(`UPDATE games SET ${c} = ? WHERE event_id = ? AND ${c} = ?${only}`).run(by, ev.id, old);
        for (const c of ['p1', 'p2']) db.prepare(`UPDATE teams SET ${c} = ? WHERE event_id = ? AND ${c} = ?`).run(by, ev.id, old);
        // Tables de 5 terminées : les totaux individuels suivent le joueur
        if (scope === 'all') for (const g of db.prepare('SELECT id, scores FROM games WHERE event_id = ? AND scores IS NOT NULL').all(ev.id)) {
          const sc = JSON.parse(g.scores);
          if (!(old in sc)) continue;
          sc[by] = sc[old]; delete sc[old];
          db.prepare('UPDATE games SET scores = ? WHERE id = ?').run(JSON.stringify(sc), g.id);
        }
        db.prepare(`UPDATE rests SET player_id = ? WHERE event_id = ? AND player_id = ?` + (scope === 'all' ? ''
          : ' AND round IN (SELECT round FROM games WHERE event_id = rests.event_id AND sa IS NULL AND round IS NOT NULL)')).run(by, ev.id, old);
        enroll(ev.id, [by]);
        // L'ancien joueur reste inscrit s'il garde des parties jouées ou des points (son classement en tient compte)
        if (!db.prepare(`SELECT 1 FROM games WHERE event_id = ? AND (? IN (a1, a2, b1, b2, x1, c1, c2) OR left_players LIKE '%' || ? || '%')`).get(ev.id, old, old)) {
          db.prepare('DELETE FROM rests WHERE event_id = ? AND player_id = ?').run(ev.id, old);
          db.prepare('DELETE FROM event_players WHERE event_id = ? AND player_id = ?').run(ev.id, old);
        }
      });
      return getState();
    },

    // Un joueur quitte une partie en cours. mode :
    //   'replace' : un remplaçant prend sa place (il marque à partir de son arrivée) ;
    //   'four'    : table de 5, les 4 restants continuent en 2 contre 2 sans que personne ne passe ;
    //   'stop'    : la partie s'arrête au score actuel.
    // Celui qui part garde les points des donnes jouées, sans partie ni victoire au classement.
    // Sans feuille de points (score saisi à la fin), sa/sb = score au moment du départ (final pour 'stop').
    // replan : replanifie les tours suivants sans lui (avec son remplaçant s'il en a un).
    'POST /api/games/:id/leave': ({ params, body }) => {
      const g = gameOf(params.id);
      const ev = assertOpen(getEvent(g.event_id));
      if (g.sa !== null) throw new HttpError(409, 'Cette partie est terminée.');
      if (ev.mode === 'team' || g.stage) throw new HttpError(400, "Dans un événement par équipes, modifiez plutôt l'équipe.");
      if (isSix(g)) throw new HttpError(400, 'Table de 6 : remplacez plutôt le joueur depuis la liste des joueurs de l\'événement (il garde ses points).');
      const pid = body.player;
      if (!isId(pid) || !lineupOf(g).includes(pid)) throw new HttpError(400, "Ce joueur n'est pas à cette table.");
      const n = db.prepare('SELECT COUNT(*) AS n FROM deals WHERE game_id = ?').get(g.id).n;
      if (body.idx !== undefined && body.idx !== n)
        throw new HttpError(409, "Une donne vient d'être saisie sur un autre appareil : vérifiez le score avant de continuer.");
      const mode = body.mode;
      if (!['replace', 'four', 'stop'].includes(mode)) throw new HttpError(400, 'Choix invalide');
      if (mode === 'four' && !g.x1) throw new HttpError(400, 'Seule une table de 5 peut continuer à 4.');
      const side = [g.a1, g.a2].includes(pid) ? 0 : [g.b1, g.b2].includes(pid) ? 1 : null;
      const at = n ? null : parseScores(body, !!ev.rounding);   // score saisi à la main au moment du départ
      if (mode === 'stop' && !n && (!at || isFive(g)))
        throw new HttpError(400, isFive(g) ? 'Aucune donne jouée : rien à compter.' : 'Saisissez le score atteint.');
      if (at && side === null) throw new HttpError(400, 'Score au départ : seulement pour une table de 4.');

      let by = null, created = null;
      if (mode === 'replace') {
        if (body.by?.id !== undefined) {
          if (!isId(body.by.id) || !playerName(body.by.id)) throw new HttpError(400, 'Joueur inconnu (supprimé depuis un autre appareil ?)');
          by = body.by.id;
        } else {
          const name = cleanName(body.by?.name);
          if (!name) throw new HttpError(400, 'Nom du remplaçant requis');
          by = db.prepare('SELECT id FROM players WHERE name = ? COLLATE NOCASE').get(name)?.id;
          if (!by) created = { id: (by = uid()), name };
        }
        if (lineupOf(g).includes(by) || leftOf(g).some(l => l.id === by)) throw new HttpError(409, `« ${playerName(by)} » joue déjà à cette table.`);
        if (db.prepare(`SELECT 1 FROM games g WHERE event_id = ? AND sa IS NULL AND id != ? AND ? IN (a1, a2, b1, b2, x1, c1, c2)
          AND EXISTS (SELECT 1 FROM deals WHERE game_id = g.id)`).get(ev.id, g.id, by))
          throw new HttpError(409, `« ${playerName(by)} » joue une autre partie en ce moment.`);
      }
      const wasIn = by && !!db.prepare('SELECT 1 FROM event_players WHERE event_id = ? AND player_id = ?').get(ev.id, by);
      // Tours suivants : entièrement à venir (aucune partie commencée)
      const later = g.round === null ? [] : db.prepare(`SELECT DISTINCT round FROM games WHERE event_id = ? AND round > ? ORDER BY round`)
        .all(ev.id, g.round).map(r => r.round).filter(r => !db.prepare(`SELECT 1 FROM games g WHERE event_id = ? AND round = ?
          AND (sa IS NOT NULL OR EXISTS (SELECT 1 FROM deals WHERE game_id = g.id))`).get(ev.id, r));
      let replanned = null;
      transaction(() => {
        if (created) db.prepare('INSERT INTO players (id, name, created_at) VALUES (?, ?, ?)').run(created.id, created.name, Date.now());
        const left = leftOf(g);
        // Départ avant toute donne, sans score : simple changement de joueur
        if (n || at) left.push({ id: pid, idx: n, ...(at ? { at, side } : {}), ...(by ? { by } : {}) });
        const slot = ['a1', 'a2', 'b1', 'b2', 'x1'].find(c => g[c] === pid);
        const upd = (sql, ...a) => db.prepare(`UPDATE games SET ${sql} WHERE id = ?`).run(...a, g.id);
        upd('left_players = ?', left.length ? JSON.stringify(left) : null);
        if (mode === 'replace') {
          upd(`${slot} = ?`, by);
          enroll(ev.id, [by]);
        } else if (mode === 'four') {
          // Les 4 restants gardent les camps de la prochaine donne où il aurait passé son tour
          const k = [0, 1, 2, 3, 4].map(i => n + i).find(i => seatsFor(g, i).out === pid);
          const t = seatsFor(g, k);
          upd('a1 = ?, a2 = ?, b1 = ?, b2 = ?, x1 = NULL', t.a[0], t.a[1], t.b[0], t.b[1]);
          if (!n) upd('five = NULL, seats = NULL');
        }
        const fresh = gameOf(g.id);
        if (mode === 'stop') {
          if (n) {
            const deals = dealRows(g.id), pts = pointsMap(fresh, deals);
            if (isFive(fresh)) finishGame(fresh, 0, 0, pts);
            else finishGame(fresh, deals.reduce((t, d) => t + d.pa, 0), deals.reduce((t, d) => t + d.pb, 0), pts);
          } else {
            const pts = { [fresh.a1]: at[0], [fresh.a2]: at[0], [fresh.b1]: at[1], [fresh.b2]: at[1] };
            finishGame(fresh, at[0], at[1], pts);
          }
        } else if (n) checkEnd(fresh, ev);   // une table de 5 passée à 4 peut avoir déjà atteint l'objectif

        // Tours suivants : le nouveau venu y prend la place de celui qui part ; sinon il en est retiré
        if (mode === 'replace' && !wasIn) {
          for (const c of ['a1', 'a2', 'b1', 'b2', 'x1', 'c1', 'c2'])
            db.prepare(`UPDATE games SET ${c} = ? WHERE event_id = ? AND ${c} = ? AND sa IS NULL AND id != ?
              AND NOT EXISTS (SELECT 1 FROM deals WHERE game_id = games.id)`).run(by, ev.id, pid, g.id);
          if (g.round !== null) db.prepare('UPDATE rests SET player_id = ? WHERE event_id = ? AND player_id = ? AND round > ?').run(by, ev.id, pid, g.round);
          for (const c of ['p1', 'p2']) db.prepare(`UPDATE teams SET ${c} = ? WHERE event_id = ? AND ${c} = ?`).run(by, ev.id, pid);
        }
        if (!(mode === 'replace' && !wasIn)) {
          db.prepare('UPDATE event_players SET gone = 1 WHERE event_id = ? AND player_id = ?').run(ev.id, pid);
          if (body.replan && later.length) {
            const marks = later.map(() => '?').join(', ');
            const fives = !!db.prepare(`SELECT 1 FROM games WHERE event_id = ? AND round IN (${marks}) AND x1 IS NOT NULL`).get(ev.id, ...later)
              || !db.prepare(`SELECT 1 FROM rests WHERE event_id = ? AND round IN (${marks})`).get(ev.id, ...later);
            const sixes = !!db.prepare(`SELECT 1 FROM games WHERE event_id = ? AND round IN (${marks}) AND c1 IS NOT NULL`).get(ev.id, ...later);
            db.prepare(`DELETE FROM games WHERE event_id = ? AND round IN (${marks})`).run(ev.id, ...later);
            db.prepare(`DELETE FROM rests WHERE event_id = ? AND round IN (${marks})`).run(ev.id, ...later);
            const players = db.prepare('SELECT player_id FROM event_players WHERE event_id = ? AND gone = 0').all(ev.id).map(r => r.player_id);
            if (players.length >= 4) {
              const r = insertRounds(ev, players, later.length, later[0], fives, sixes);
              replanned = { from: later[0], to: later[0] + later.length - 1, partnerRepeats: r.partnerRepeats };
            }
          }
        }
      });
      return { ...getState(), replanned };
    },

    'DELETE /api/events/:id/players/:player': ({ params }) => {
      const ev = assertOpen(getEvent(params.id));
      const pid = params.player;
      if (db.prepare('SELECT 1 FROM games WHERE event_id = ? AND ? IN (a1, a2, b1, b2, x1, c1, c2)').get(ev.id, pid))
        throw new HttpError(409, 'Ce joueur a des parties (jouées ou planifiées) dans cet événement : supprimez-les d\'abord.');
      const team = db.prepare('SELECT name FROM teams WHERE event_id = ? AND ? IN (p1, p2)').get(ev.id, pid);
      if (team) throw new HttpError(409, `Ce joueur fait partie de l'équipe « ${team.name} ».`);
      transaction(() => {
        db.prepare('DELETE FROM rests WHERE event_id = ? AND player_id = ?').run(ev.id, pid);
        db.prepare('DELETE FROM event_players WHERE event_id = ? AND player_id = ?').run(ev.id, pid);
      });
      return getState();
    },

    'POST /api/players': ({ body }) => {
      const name = cleanName(body.name);
      if (!name) throw new HttpError(400, 'Nom requis');
      if (db.prepare('SELECT 1 FROM players WHERE name = ? COLLATE NOCASE').get(name))
        throw new HttpError(409, `« ${name} » existe déjà.`);
      db.prepare('INSERT INTO players (id, name, created_at) VALUES (?, ?, ?)').run(uid(), name, Date.now());
      return getState();
    },

    // Renommer un joueur : son identité est partagée, le nouveau nom vaut donc dans tous ses
    // événements (y compris clos : corriger une faute ne change aucun résultat).
    'PATCH /api/players/:id': ({ params, body }) => {
      const player = db.prepare('SELECT id FROM players WHERE id = ?').get(params.id);
      if (!player) throw new HttpError(404, 'Joueur introuvable');
      const name = cleanName(body.name);
      if (!name) throw new HttpError(400, 'Nom requis');
      if (db.prepare('SELECT 1 FROM players WHERE name = ? COLLATE NOCASE AND id != ?').get(name, player.id))
        throw new HttpError(409, `« ${name} » existe déjà.`);
      db.prepare('UPDATE players SET name = ? WHERE id = ?').run(name, player.id);
      return getState();
    },

    'DELETE /api/players/:id': ({ params }) => {
      const used = db.prepare('SELECT 1 FROM games WHERE ? IN (a1, a2, b1, b2, x1, c1, c2) LIMIT 1').get(params.id);
      if (used) throw new HttpError(409, "Ce joueur a des parties enregistrées dans un événement : supprimez-les d'abord.");
      const team = db.prepare('SELECT name FROM teams WHERE ? IN (p1, p2)').get(params.id);
      if (team) throw new HttpError(409, `Ce joueur fait partie de l'équipe « ${team.name} » : retirez-la d'abord.`);
      transaction(() => {
        db.prepare('DELETE FROM rests WHERE player_id = ?').run(params.id);
        db.prepare('DELETE FROM event_players WHERE player_id = ?').run(params.id);
        db.prepare('DELETE FROM players WHERE id = ?').run(params.id);
      });
      return getState();
    },

    'POST /api/games': ({ body }) => {
      const { eventId } = body;
      let { a, b } = body;
      if (!isId(eventId) || !db.prepare('SELECT 1 FROM events WHERE id = ?').get(eventId))
        throw new HttpError(400, 'Événement introuvable (supprimé depuis un autre appareil ?)');
      const ev = assertOpen(getEvent(eventId));
      let teamIds = [null, null], teams = null;
      if (ev.mode === 'team') {
        if (ev.groups) throw new HttpError(409, 'Pendant le tournoi, les parties sont générées automatiquement.');
        const team = id => isId(id) && db.prepare('SELECT * FROM teams WHERE id = ? AND event_id = ?').get(id, eventId);
        teams = [team(body.teamA), team(body.teamB)];
        const [ta, tb] = teams;
        if (!ta || !tb) throw new HttpError(400, 'Choisissez deux équipes de cet événement');
        if (ta.id === tb.id) throw new HttpError(400, 'Choisissez deux équipes différentes');
        [a, b, teamIds] = [[ta.p1, ta.p2], [tb.p1, tb.p2], [ta.id, tb.id]];   // joueurs éventuellement absents
      } else {
        if (!Array.isArray(a) || !Array.isArray(b) || a.length !== 2 || b.length !== 2)
          throw new HttpError(400, 'Il faut 2 joueurs par équipe');
        if (body.c !== undefined && body.c !== null && (!Array.isArray(body.c) || body.c.length !== 2)) throw new HttpError(400, 'Il faut 2 joueurs par équipe');
        if (body.c && body.x) throw new HttpError(400, 'Table de 5 ou de 6 : choisissez l\'une ou l\'autre.');
        // Table de 5 (facultatif) : un 5e joueur, qui tourne avec les autres à chaque donne ;
        // table de 6 (facultatif) : une 3e équipe, une équipe sort à chaque donne
        const ids = [...a, ...b, ...(body.x ? [body.x] : []), ...(body.c ?? [])];
        if (!ids.every(isId) || new Set(ids).size !== ids.length) throw new HttpError(400, `Il faut ${ids.length} joueurs différents`);
        const known = db.prepare(`SELECT COUNT(*) AS n FROM players WHERE id IN (${ids.map(() => '?').join()})`).get(...ids).n;
        if (known !== ids.length) throw new HttpError(400, 'Joueur inconnu (supprimé depuis un autre appareil ?)');
      }
      const x = ev.mode === 'team' ? null : body.x || null;
      const c = ev.mode === 'team' ? null : body.c || null;
      const ids = [...a, ...b, ...(x ? [x] : []), ...(c ?? [])];
      const scores = parseScores(body, !!ev.rounding);
      if (x && scores) throw new HttpError(400, 'Une table de 5 se joue avec la feuille de points (donne par donne) : laissez le score vide.');
      if (c && scores) throw new HttpError(400, 'Table de 6 : saisissez le score à la fin de la partie (laissez-le vide ici).');
      const now = Date.now();
      transaction(() => {
        // Un joueur ne peut pas être à deux tables à la fois : matchs ajoutés à la main en cours
        // et tables du tour planifié en cours (les tours suivants ne sont pas encore joués)
        const pending = db.prepare('SELECT * FROM games WHERE event_id = ? AND sa IS NULL').all(eventId);
        const round = currentRound(eventId);
        for (const g of pending.filter(g => g.round === null || g.round === round)) {
          // En équipes, on contrôle les équipes (leurs joueurs peuvent ne pas être renseignés)
          const who = teams ? teams.find(t => [g.team_a, g.team_b].includes(t.id))?.name
            : playerName(ids.find(id => lineupOf(g).includes(id)));
          if (who) throw new HttpError(409, `${who} joue déjà à la table ${g.table_no}${g.round ? ` (tour ${g.round})` : ''}.`);
        }
        // Match en cours : première table libre (sans reprendre un numéro de table d'un tour planifié)
        let table = null;
        if (!scores) {
          const used = new Set(pending.map(g => g.table_no));
          for (table = 1; used.has(table); table++);
        }
        const id = uid();
        insertGame.run(id, eventId, ...a, ...b, scores?.[0] ?? null, scores?.[1] ?? null, table, null, now,
          scores ? now : null, ...teamIds, null, null, null, null, x, x ? newSeats(ev) : null, x ? 1 : null);
        if (c) db.prepare('UPDATE games SET c1 = ?, c2 = ? WHERE id = ?').run(c[0], c[1], id);
        enroll(eventId, ids);
      });
      return getState();
    },

    'PATCH /api/games/:id': ({ params, body }) => {
      const g = db.prepare('SELECT * FROM games WHERE id = ?').get(params.id);
      if (!g) throw new HttpError(404, 'Partie introuvable (annulé depuis un autre appareil ?)');
      const ev = assertOpen(getEvent(g.event_id));
      if (isFive(g)) throw new HttpError(400, 'Une table de 5 se joue avec la feuille de points (donne par donne).');
      if (isSix(g)) {
        // Table de 6 : score final de chaque équipe (chaque joueur prend le score de son équipe)
        const sc = parseScores(body, !!ev.rounding, true);
        if (!sc) throw new HttpError(400, 'Saisissez les trois scores');
        if (db.prepare('SELECT 1 FROM deals WHERE game_id = ?').get(g.id)) throw new HttpError(409, 'Cette partie se compte sur la feuille de points.');
        const done = db.prepare('UPDATE games SET sa = 0, sb = 0, scores = ?, finished_at = ? WHERE id = ? AND sa IS NULL')
          .run(JSON.stringify(sixScoresMap(g, sc)), Date.now(), g.id).changes;
        if (!done) throw new HttpError(409, 'Le score de cette partie a déjà été saisi (depuis un autre appareil ?)');
        return getState();
      }
      const scores = parseScores(body, !!ev.rounding);
      if (!scores) throw new HttpError(400, 'Saisissez les deux scores');
      if (g.stage === 'ko' && scores[0] === scores[1]) throw new HttpError(400, "Pas d'égalité en phase finale : il faut un vainqueur.");
      // Après un départ : ceux qui sont partis gardent les points de leurs donnes, ceux qui finissent le score de leur camp
      let indiv = null;
      if (leftOf(g).length) indiv = splitAfterLeave(g, scores);
      transaction(() => {
        const done = db.prepare('UPDATE games SET sa = ?, sb = ?, scores = ?, finished_at = ? WHERE id = ? AND sa IS NULL')
          .run(...scores, indiv ? JSON.stringify(indiv) : null, Date.now(), g.id).changes;
        if (!done) throw new HttpError(409, 'Le score de cette partie a déjà été saisi (depuis un autre appareil ?)');
        if (g.stage === 'ko') advanceKnockout(g.event_id, g.ko);
      });
      return getState();
    },

    // Correction d'une partie déjà validée. `from` = score affiché lors de la correction :
    // si un autre terminal l'a changé entre-temps, on refuse plutôt que d'écraser sa correction.
    'PUT /api/games/:id/score': ({ params, body }) => {
      const g = gameOf(params.id);
      const ev = assertOpen(getEvent(g.event_id));
      if (g.sa === null) throw new HttpError(409, "Cette partie n'est pas terminée : saisissez son score dans l'onglet Partie.");
      if (isSix(g)) {
        // Table de 6 : correction des trois scores d'équipe (sans feuille de points) ; les joueurs se changent par « Remplacer »
        if (body.a !== undefined || body.b !== undefined) throw new HttpError(400, 'Table de 6 : remplacez un joueur depuis la liste des joueurs de l\'événement.');
        if (db.prepare('SELECT 1 FROM deals WHERE game_id = ?').get(g.id))
          throw new HttpError(400, 'Table de 6 : corrigez les donnes sur la feuille de points (annuler la dernière donne rouvre la partie).');
        const sc = parseScores(body, !!ev.rounding, true);
        if (!sc) throw new HttpError(400, 'Saisissez les trois scores');
        const cur = JSON.parse(g.scores ?? '{}'), now = sixTeams(g).map(t => cur[t[0]] ?? 0);
        if (!Array.isArray(body.from) || body.from.join() !== now.join())
          throw new HttpError(409, `Le score a été modifié entre-temps (${now.join(' – ')}) : vérifiez avant de corriger.`);
        db.prepare('UPDATE games SET scores = ? WHERE id = ?').run(JSON.stringify(sixScoresMap(g, sc)), g.id);
        return getState();
      }
      // Joueurs (facultatif) : seulement pour une partie individuelle hors tournoi ; même nombre de joueurs
      const oldIds = [g.a1, g.a2, g.b1, g.b2, ...(isFive(g) ? [g.x1] : [])];
      let ids = null;
      if (body.a !== undefined || body.b !== undefined || body.x !== undefined) {
        if (ev.mode === 'team' || g.stage) throw new HttpError(400, 'Les joueurs de cette partie viennent des équipes : modifiez plutôt les équipes.');
        const a = body.a, b = body.b;
        if (!Array.isArray(a) || !Array.isArray(b) || a.length !== 2 || b.length !== 2) throw new HttpError(400, 'Il faut 2 joueurs par équipe');
        ids = [...a, ...b, ...(isFive(g) ? [body.x] : [])];
        if (!ids.every(isId) || new Set(ids).size !== ids.length) throw new HttpError(400, `Il faut ${ids.length} joueurs différents`);
        if (ids.some(id => !playerName(id))) throw new HttpError(400, 'Joueur inconnu (supprimé depuis un autre appareil ?)');
        if (!Array.isArray(body.fromPlayers) || body.fromPlayers.join() !== oldIds.join())
          throw new HttpError(409, 'Les joueurs de cette partie ont été modifiés entre-temps : vérifiez avant de corriger.');
        if (leftOf(g).length) throw new HttpError(409, 'Un joueur a quitté cette partie en cours : ses joueurs ne peuvent plus être modifiés.');
      }
      // Score : partie à 4 uniquement (une table de 5 se corrige donne par donne sur sa feuille)
      let scores = null;
      if (!isFive(g)) {
        scores = parseScores(body, !!ev.rounding);
        if (!scores) throw new HttpError(400, 'Saisissez les deux scores');
        if (g.stage === 'ko' && scores[0] === scores[1]) throw new HttpError(400, "Pas d'égalité en phase finale : il faut un vainqueur.");
        // Tournoi : une correction ne doit pas contredire la suite déjà générée
        assertResultEditable(g, scores);
        const from = body.from;
        if (!Array.isArray(from) || from[0] !== g.sa || from[1] !== g.sb)
          throw new HttpError(409, `Le score a été modifié entre-temps (${g.sa} – ${g.sb}) : vérifiez avant de corriger.`);
      } else if (!ids) throw new HttpError(400, 'Table de 5 : corrigez les donnes sur la feuille de points (annuler la dernière donne rouvre la partie).');
      if (scores && leftOf(g).length && db.prepare('SELECT 1 FROM deals WHERE game_id = ?').get(g.id))
        throw new HttpError(409, 'Un joueur a quitté cette partie en cours : corrigez les donnes sur la feuille de points.');
      transaction(() => {
        if (scores) db.prepare('UPDATE games SET sa = ?, sb = ? WHERE id = ?').run(...scores, g.id);
        // Partie à 4 sans donnes après un départ : chacun de ceux qui finissent prend le score de son camp
        if (scores && leftOf(g).length && !isFive(g))
          db.prepare('UPDATE games SET scores = ? WHERE id = ?').run(JSON.stringify(splitAfterLeave(g, scores)), g.id);
        if (ids) {
          db.prepare('UPDATE games SET a1 = ?, a2 = ?, b1 = ?, b2 = ?, x1 = ? WHERE id = ?').run(ids[0], ids[1], ids[2], ids[3], ids[4] ?? null, g.id);
          // Les donnes suivent les joueurs (même place)
          oldIds.forEach((old, i) => { if (old !== ids[i]) renameInDeals(g.id, old, ids[i]); });
          settleDealRenames(g.id);
          // Table de 5 : chaque total suit la place du joueur
          if (g.scores) {
            const old = JSON.parse(g.scores);
            db.prepare('UPDATE games SET scores = ? WHERE id = ?').run(JSON.stringify(Object.fromEntries(ids.map((id, i) => [id, old[oldIds[i]] ?? 0]))), g.id);
          }
          enroll(g.event_id, ids);
        }
      });
      return getState();
    },

    // Saisie donne par donne. `idx` = nombre de donnes connues du terminal : si une autre donne a été
    // saisie entre-temps (autre téléphone à la même table), on refuse plutôt que de la doubler.
    'POST /api/games/:id/deals': ({ params, body }) => {
      const g = gameOf(params.id);
      const ev = assertOpen(getEvent(g.event_id));
      if (g.sa !== null) throw new HttpError(409, 'Cette partie est terminée.');
      const count = db.prepare('SELECT COUNT(*) AS n FROM deals WHERE game_id = ?').get(g.id).n;
      if (body.idx !== count) throw new HttpError(409, 'Une donne vient d\'être saisie sur un autre appareil : vérifiez le score avant de continuer.');
      const deal = { taker: body.taker, contract: Number(body.contract), coinche: Number(body.coinche ?? 1), belote: body.belote ?? null,
        points: body.points === undefined || body.points === null || body.points === '' ? null : Number(body.points), made: body.made,
        decided: body.decided === true };   // donne jouée en ligne : contrat fait ou chuté établi par le jeu
      const settings = scoring(ev);
      const err = coinche.checkDeal(deal, settings);
      if (err) throw new HttpError(400, err);
      if (deal.decided && typeof deal.made !== 'boolean') throw new HttpError(400, 'Indiquez si le contrat est fait ou chuté.');
      const { pa, pb, made } = coinche.scoreDeal(deal, settings);
      const seats = seatsFor(g, count);
      transaction(() => {
        db.prepare(`INSERT INTO deals (game_id, idx, taker, contract, coinche, belote, points, made, pa, pb, created_at,
          pa1, pa2, pb1, pb2, pout, pout2) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(g.id, count, deal.taker, deal.contract,
          deal.coinche, deal.belote, deal.contract === coinche.CAPOT || settings.count === 'contract' ? null : deal.points, made ? 1 : 0,
          pa, pb, Date.now(), seats.a[0], seats.a[1], seats.b[0], seats.b[1],
          Array.isArray(seats.out) ? seats.out[0] : seats.out ?? null, Array.isArray(seats.out) ? seats.out[1] : null);
        checkEnd(g, ev);
      });
      return getState();
    },

    // Annule la dernière donne (erreur de saisie) ; si elle avait terminé la partie, la partie reprend
    'DELETE /api/games/:id/deals/last': ({ params, requireAdmin }) => {
      const g = gameOf(params.id);
      assertOpen(getEvent(g.event_id));
      const last = db.prepare('SELECT MAX(idx) AS i FROM deals WHERE game_id = ?').get(g.id).i;
      if (last === null) throw new HttpError(409, 'Aucune donne à annuler.');
      const gone = leftOf(g).find(l => l.idx > last);
      if (gone) throw new HttpError(409, `Cette donne a été jouée avant le départ de ${playerName(gone.id)} : elle ne peut plus être annulée.`);
      if (g.sa !== null) requireAdmin();   // rouvrir une partie terminée
      if (g.sa !== null) assertResultEditable(g, null);
      transaction(() => {
        db.prepare('DELETE FROM deals WHERE game_id = ? AND idx = ?').run(g.id, last);
        db.prepare('UPDATE games SET sa = NULL, sb = NULL, scores = NULL, finished_at = NULL WHERE id = ?').run(g.id);
      });
      return getState();
    },

    'DELETE /api/games/:id': ({ params, requireAdmin }) => {
      const g = db.prepare('SELECT * FROM games WHERE id = ?').get(params.id);
      if (!g) return getState();
      assertOpen(getEvent(g.event_id));
      if (g.stage) throw new HttpError(409, 'Les parties du tournoi ne se suppriment pas une par une : réinitialisez le tournoi si besoin.');
      if (g.sa !== null) requireAdmin();   // annuler une partie en cours reste ouvert ; supprimer un résultat, non
      db.prepare('DELETE FROM games WHERE id = ?').run(g.id);
      return getState();
    },
  };

  // Routes réservées à l'organisateur quand un code est défini (les autres : consultation et saisie des scores)
  const ADMIN_ROUTES = new Set(['POST /api/events', 'PATCH /api/events/:id', 'DELETE /api/events/:id',
    'POST /api/events/:id/plan', 'DELETE /api/events/:id/plan', 'POST /api/events/:id/teams', 'PATCH /api/teams/:id',
    'DELETE /api/teams/:id', 'POST /api/events/:id/tournament', 'POST /api/events/:id/tournament/final',
    'DELETE /api/events/:id/tournament', 'POST /api/events/:id/players', 'DELETE /api/events/:id/players/:player',
    'POST /api/events/:id/players/:player/replace',
    'POST /api/players', 'PATCH /api/players/:id', 'DELETE /api/players/:id', 'PUT /api/games/:id/score']);
  for (const key of ADMIN_ROUTES) if (!routes[key]) throw new Error(`Route inconnue : ${key}`);

  // Adresse du client (derrière Traefik : première adresse de X-Forwarded-For)
  const clientIp = req => String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() || req.socket.remoteAddress;
  function checkPin(req) {
    if (!adminPin) return true;
    const pin = req.headers['x-admin-pin'];
    if (pin === undefined) return false;
    const ip = clientIp(req), now = Date.now();
    const f = failures.get(ip);
    if (f && f.until > now) throw new HttpError(429, 'Trop d\'essais de code : réessayez dans quelques minutes.');
    if (sameSecret(pin, adminPin)) { failures.delete(ip); return true; }
    const count = (f && f.until <= now && f.count >= MAX_PIN_FAILURES ? 0 : f?.count ?? 0) + 1;
    failures.set(ip, { count, until: count >= MAX_PIN_FAILURES ? now + PIN_LOCK_MS : 0 });
    return false;
  }

  return http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    const { pathname, searchParams } = new URL(req.url, 'http://x');
    if (pathname === '/healthz') return json(res, 200, { ok: true });
    if (!pathname.startsWith('/api/')) return serveStatic(req, pathname, res);

    const found = match(routes, req.method, pathname);
    if (!found) return json(res, 404, { error: 'Route inconnue' });
    try {
      // Exiger du JSON force un « preflight » CORS pour toute requête venant d'un autre site :
      // le navigateur la bloque, ce qui protège contre le CSRF (y compris derrière basicauth).
      if (req.method !== 'GET' && !String(req.headers['content-type']).startsWith('application/json'))
        throw new HttpError(415, 'Content-Type application/json requis');
      let raw = '';
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 10_000) throw new HttpError(413, 'Requête trop grande');
      }
      let body = {};
      if (raw) { try { body = JSON.parse(raw); } catch { throw new HttpError(400, 'JSON invalide'); } }
      if (typeof body !== 'object' || body === null) throw new HttpError(400, 'JSON invalide');
      // Code vérifié seulement quand l'action l'exige : un code périmé ne gêne pas la saisie des scores
      let admin;
      const isAdmin = () => (admin ??= checkPin(req));
      const requireAdmin = () => { if (!isAdmin()) throw new HttpError(401, 'Réservé à l\'organisateur : code organisateur requis.'); };
      if (ADMIN_ROUTES.has(found.key)) requireAdmin();
      if (req.method === 'GET' && pathname === '/api/state') {
        // Rien n'a changé depuis la dernière réponse à ce terminal : 304, sans renvoyer les données
        const etag = `W/"${boot}-${version}-${searchParams}"`;
        res.setHeader('ETag', etag);
        if (req.headers['if-none-match'] === etag) { res.writeHead(304, { 'Cache-Control': 'no-store' }); return res.end(); }
      }
      const result = found.handler({ body, params: found.params, query: searchParams, isAdmin, requireAdmin });
      if (req.method !== 'GET') version++;
      json(res, 200, result);
    } catch (e) {
      if (!(e instanceof HttpError)) console.error(e);
      json(res, e.status || 500, { error: e.status ? e.message : 'Erreur serveur' });
    }
  });
}

module.exports = { openDb, createApp };

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const dbPath = process.env.DB_PATH || path.join(__dirname, 'data', 'belote.db');
  const db = openDb(dbPath);
  // JEU_URL : adresse publique du jeu en ligne (bouton « Jouer en ligne » sur les tables)
  const server = createApp(db, { adminPin: process.env.ADMIN_PIN, jeuUrl: process.env.JEU_URL });
  server.listen(port, () => console.log(`Belote score sur :${port} (db: ${dbPath})${process.env.ADMIN_PIN ? ', code organisateur actif' : ''}`));
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { server.close(); db.close(); process.exit(0); });
}
