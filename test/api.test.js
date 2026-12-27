const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { openDb, createApp } = require('../server');

// Chaque test démarre un serveur neuf sur une base en mémoire (ou celle fournie)
let server;
async function start(db = openDb(':memory:'), options = {}) {
  server = createApp(db, options);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, body, headers = { 'Content-Type': 'application/json' }) => {
    const r = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, data: await r.json() };
  };
  const addPlayer = async name => (await call('POST', '/api/players', { name })).data.players.find(p => p.name === name).id;
  const addEvent = async name => (await call('POST', '/api/events', { name })).data.created;
  return { base, call, addPlayer, addEvent };
}
afterEach(() => server.close());

const fourPlayers = api => Promise.all(['A', 'B', 'C', 'D'].map(n => api.addPlayer(n)));

test('joueurs : ajout, nom nettoyé, doublon refusé', async () => {
  const { call } = await start();
  const { status, data } = await call('POST', '/api/players', { name: '  Alice   Martin ' });
  assert.equal(status, 200);
  assert.equal(data.players[0].name, 'Alice Martin');
  assert.equal((await call('POST', '/api/players', { name: 'alice martin' })).status, 409);
  assert.equal((await call('POST', '/api/players', { name: '   ' })).status, 400);
});

test('parties : scores arrondis à 10 et validations', async () => {
  const api = await start();
  const [a, b, c, d] = await fourPlayers(api);
  const eventId = await api.addEvent('Tournoi');
  const ok = await api.call('POST', '/api/games', { eventId, a: [a, b], b: [c, d], sa: 1275, sb: 984 });
  assert.equal(ok.status, 200);
  assert.deepEqual([ok.data.games[0].sa, ok.data.games[0].sb, ok.data.games[0].eventId], [1280, 980, eventId]);

  const bad = body => api.call('POST', '/api/games', { eventId, ...body }).then(r => r.status);
  assert.equal(await bad({ a: [a, a], b: [c, d], sa: 0, sb: 0 }), 400);            // joueur en double
  assert.equal(await bad({ a: [a, b, c], b: [d], sa: 0, sb: 0 }), 400);            // équipes mal formées
  assert.equal(await bad({ a: [a, b], b: [c, 'ffffffffff'], sa: 0, sb: 0 }), 400); // joueur inconnu
  assert.equal(await bad({ a: [a, b], b: [c, d], sa: -10, sb: 0 }), 400);
  assert.equal(await bad({ a: [a, b], b: [c, d], sa: 1e300, sb: 0 }), 400);
  assert.equal(await bad({ a: [a, b], b: [c, d], sa: 'x', sb: 0 }), 400);
  assert.equal(await bad({ eventId: 'ffffffffff', a: [a, b], b: [c, d], sa: 0, sb: 0 }), 400); // événement inconnu
  assert.equal(await bad({ eventId: undefined, a: [a, b], b: [c, d], sa: 0, sb: 0 }), 400);
});

test('événements : création, nom unique, renommage, suppression avec ses parties', async () => {
  const api = await start();
  const [a, b, c, d] = await fourPlayers(api);
  const e1 = await api.addEvent('Noël');
  const e2 = await api.addEvent('Pâques');
  assert.equal((await api.call('POST', '/api/events', { name: 'noël' })).status, 409);
  assert.equal((await api.call('PATCH', `/api/events/${e2}`, { name: 'Noël' })).status, 409);
  assert.equal((await api.call('PATCH', `/api/events/${e2}`, { name: 'Pâques 2027' })).data.events[1].name, 'Pâques 2027');
  assert.equal((await api.call('PATCH', '/api/events/ffffffffff', { name: 'X' })).status, 404);

  await api.call('POST', '/api/games', { eventId: e1, a: [a, b], b: [c, d], sa: 100, sb: 60 });
  await api.call('POST', '/api/games', { eventId: e2, a: [a, c], b: [b, d], sa: 90, sb: 70 });
  const { data } = await api.call('DELETE', `/api/events/${e1}`);
  assert.deepEqual(data.events.map(e => e.id), [e2]);
  assert.deepEqual(data.games.map(g => g.eventId), [e2]);   // les parties de Pâques sont intactes
  assert.equal(data.players.length, 4);                     // les joueurs sont conservés
});

test('matchs en cours : tables, joueur occupé, score saisi une seule fois', async () => {
  const api = await start();
  const ids = await Promise.all(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'].map(n => api.addPlayer(n)));
  const [a, b, c, d, e, f, g, h] = ids;
  const eventId = await api.addEvent('Tournoi');
  const launch = (x, y) => api.call('POST', '/api/games', { eventId, a: x, b: y });

  const t1 = (await launch([a, b], [c, d])).data.games[0];
  assert.deepEqual([t1.table, t1.sa, t1.sb, t1.finishedAt], [1, null, null, null]);
  const busy = await launch([a, e], [f, g]);
  assert.equal(busy.status, 409);
  assert.match(busy.data.error, /A joue déjà à la table 1/);
  const t2 = (await launch([e, f], [g, h])).data.games[1];
  assert.equal(t2.table, 2);

  assert.equal((await api.call('POST', '/api/games', { eventId, a: [e, f], b: [g, h], sa: 100 })).status, 400); // un seul score
  assert.equal((await api.call('PATCH', `/api/games/${t1.id}`, {})).status, 400);
  const done = await api.call('PATCH', `/api/games/${t1.id}`, { sa: 1275, sb: 984 });
  assert.equal(done.status, 200);
  const g1 = done.data.games.find(x => x.id === t1.id);
  assert.deepEqual([g1.sa, g1.sb, g1.table], [1280, 980, 1]);
  assert.ok(g1.finishedAt);
  assert.equal((await api.call('PATCH', `/api/games/${t1.id}`, { sa: 10, sb: 10 })).status, 409); // déjà saisi
  assert.equal((await api.call('PATCH', '/api/games/ffffffffff', { sa: 10, sb: 10 })).status, 404);

  // La table 1 est libérée et réattribuée ; A et B peuvent rejouer
  assert.equal((await launch([a, c], [b, d])).data.games.at(-1).table, 1);
  // Annuler un match en cours libère ses joueurs
  await api.call('DELETE', `/api/games/${t2.id}`);
  assert.equal((await launch([e, g], [f, h])).status, 200);
});

test('correction : score validé modifiable, conflit détecté', async () => {
  const api = await start();
  const [a, b, c, d] = await fourPlayers(api);
  const eventId = await api.addEvent('Tournoi');
  const g = (await api.call('POST', '/api/games', { eventId, a: [a, b], b: [c, d], sa: 1280, sb: 980 })).data.games[0];
  const fix = body => api.call('PUT', `/api/games/${g.id}/score`, body);

  const ok = await fix({ sa: 1004, sb: 1256, from: [1280, 980] });
  assert.equal(ok.status, 200);
  const after = ok.data.games[0];
  assert.deepEqual([after.sa, after.sb, after.finishedAt], [1000, 1260, g.finishedAt]); // arrondi, date conservée
  // Un autre terminal corrige à partir de l'ancien score : refusé
  const stale = await fix({ sa: 500, sb: 500, from: [1280, 980] });
  assert.equal(stale.status, 409);
  assert.match(stale.data.error, /1000 – 1260/);
  assert.equal((await fix({ sa: 500, sb: 500 })).status, 409);           // sans score de départ
  assert.equal((await fix({ sa: 500, from: [1000, 1260] })).status, 400); // score incomplet
  assert.equal((await api.call('PUT', '/api/games/ffffffffff/score', { sa: 1, sb: 1, from: [0, 0] })).status, 404);

  // Un match en cours ne se corrige pas : il se valide
  const t = (await api.call('POST', '/api/games', { eventId, a: [a, c], b: [b, d] })).data.games[1];
  assert.equal((await api.call('PUT', `/api/games/${t.id}/score`, { sa: 1, sb: 1, from: [null, null] })).status, 409);
});

test('planification : tours, repos, tour en cours, matchs à la main, suppression', async () => {
  const api = await start();
  const ids = await Promise.all(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'].map(n => api.addPlayer(n)));
  const eventId = await api.addEvent('Tournoi');
  const planFor = body => api.call('POST', `/api/events/${eventId}/plan`, { fives: false, ...body });   // repos plutôt que tables de 5

  assert.equal((await planFor({ players: ids.slice(0, 3), rounds: 2 })).status, 400);
  assert.equal((await planFor({ players: ids, rounds: 0 })).status, 400);
  assert.equal((await planFor({ players: [...ids.slice(0, 4), 'ffffffffff'], rounds: 1 })).status, 400);

  const { status, data } = await planFor({ players: ids, rounds: 3 });
  assert.equal(status, 200);
  assert.deepEqual([data.plan.from, data.plan.to, data.plan.partnerRepeats], [1, 3, 0]);
  assert.equal(data.games.length, 6);                                    // 10 joueurs → 2 tables × 3 tours
  assert.ok(data.games.every(g => g.sa === null && g.round >= 1 && [1, 2].includes(g.table)));
  assert.equal(data.rests.length, 6);                                    // 2 au repos × 3 tours
  for (const r of [1, 2, 3]) {
    const inRound = [...data.games.filter(g => g.round === r).flatMap(g => [...g.a, ...g.b]),
      ...data.rests.filter(x => x.round === r).map(x => x.playerId)];
    assert.equal(new Set(inRound).size, 10);
  }

  // Le tour 1 est en cours : ses joueurs ne peuvent pas jouer ailleurs
  const playing = data.games.find(g => g.round === 1).a;
  const rest3 = ids.filter(id => id !== playing[0]).slice(0, 3);
  const busy = await api.call('POST', '/api/games', { eventId, a: [playing[0], rest3[0]], b: rest3.slice(1) });
  assert.equal(busy.status, 409);
  assert.match(busy.data.error, /table \d \(tour 1\)/);
  // Scores du tour 1 saisis : le tour 2 devient le tour en cours
  for (const g of data.games.filter(g => g.round === 1))
    await api.call('PATCH', `/api/games/${g.id}`, { sa: 1000, sb: 600 });
  const inRound2 = data.games.find(g => g.round === 2).b[0];
  const others = ids.filter(id => id !== inRound2).slice(0, 3);
  const busy2 = await api.call('POST', '/api/games', { eventId, a: [inRound2, others[0]], b: others.slice(1) });
  assert.equal(busy2.status, 409);
  assert.match(busy2.data.error, /tour 2/);

  // Un second planning s'ajoute après le tour 3 et évite les partenaires déjà vus
  const more = await planFor({ players: ids, rounds: 2 });
  assert.deepEqual([more.data.plan.from, more.data.plan.to], [4, 5]);
  const pairs = more.data.games.flatMap(g => [g.a, g.b]).map(t => [...t].sort().join());
  assert.equal(new Set(pairs).size, pairs.length);

  // Supprimer le planning restant : seules les parties terminées (tour 1) et leurs repos restent
  const { data: after } = await api.call('DELETE', `/api/events/${eventId}/plan`);
  assert.ok(after.games.every(g => g.sa !== null && g.round === 1));
  assert.deepEqual([...new Set(after.rests.map(r => r.round))], [1]);
  // Un joueur qui s'est seulement reposé peut être supprimé
  const onlyRested = ids.find(id => !after.games.some(g => [...g.a, ...g.b].includes(id)));
  if (onlyRested) assert.equal((await api.call('DELETE', `/api/players/${onlyRested}`)).status, 200);
});

test('planification : matchs à la main à côté des tours planifiés', async () => {
  const api = await start();
  const ids = await Promise.all(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'].map(n => api.addPlayer(n)));
  const eventId = await api.addEvent('Tournoi');
  // 6 joueurs planifiés : 1 table + 2 au repos par tour ; les 4 autres jouent à la main
  await api.call('POST', `/api/events/${eventId}/plan`, { players: ids.slice(0, 6), rounds: 2 });
  const free = ids.slice(6);
  const adhoc = await api.call('POST', '/api/games', { eventId, a: free.slice(0, 2), b: free.slice(2) });
  assert.equal(adhoc.status, 200);
  const g = adhoc.data.games.find(g => g.round === null);
  assert.equal(g.table, 2);                    // la table 1 est celle des tours planifiés
  // Pas de nouveau planning tant qu'un match à la main est en cours
  assert.equal((await api.call('POST', `/api/events/${eventId}/plan`, { players: ids, rounds: 1 })).status, 409);
  await api.call('PATCH', `/api/games/${g.id}`, { sa: 500, sb: 400 });
  assert.equal((await api.call('POST', `/api/events/${eventId}/plan`, { players: ids, rounds: 1 })).data.plan.from, 3);
});

test('clôture : événement en lecture seule, réouvrable', async () => {
  const api = await start();
  const [a, b, c, d] = await fourPlayers(api);
  const eventId = await api.addEvent('Tournoi');
  const pending = (await api.call('POST', '/api/games', { eventId, a: [a, b], b: [c, d] })).data.games[0];
  assert.equal((await api.call('PATCH', `/api/events/${eventId}`, { closed: true })).status, 409);   // match en cours
  await api.call('PATCH', `/api/games/${pending.id}`, { sa: 100, sb: 60 });
  const closed = await api.call('PATCH', `/api/events/${eventId}`, { closed: true });
  assert.ok(closed.data.events[0].closedAt);
  // Plus aucune modification
  assert.equal((await api.call('POST', '/api/games', { eventId, a: [a, b], b: [c, d], sa: 1, sb: 2 })).status, 409);
  assert.equal((await api.call('PUT', `/api/games/${pending.id}/score`, { sa: 1, sb: 2, from: [100, 60] })).status, 409);
  assert.equal((await api.call('DELETE', `/api/games/${pending.id}`)).status, 409);
  assert.equal((await api.call('POST', `/api/events/${eventId}/plan`, { players: [a, b, c, d], rounds: 1 })).status, 409);
  // Renommer reste possible ; rouvrir rend la main
  assert.equal((await api.call('PATCH', `/api/events/${eventId}`, { name: 'Tournoi 2026' })).status, 200);
  const reopened = await api.call('PATCH', `/api/events/${eventId}`, { closed: false });
  assert.equal(reopened.data.events[0].closedAt, null);
  assert.equal((await api.call('DELETE', `/api/games/${pending.id}`)).status, 200);
});

test('mode équipe : équipes fixes, matchs entre équipes, mode verrouillé', async () => {
  const api = await start();
  const [a, b, c, d] = await fourPlayers(api);
  const eventId = (await api.call('POST', '/api/events', { name: 'Équipes', mode: 'team' })).data.created;
  assert.equal((await api.call('POST', '/api/events', { name: 'X', mode: 'autre' })).status, 400);
  const addTeam = body => api.call('POST', `/api/events/${eventId}/teams`, body);
  assert.equal((await addTeam({ players: [a, b], name: 'Les As' })).status, 200);
  assert.equal((await addTeam({ players: [a, c] })).status, 409);                 // A déjà dans une équipe
  assert.equal((await addTeam({ players: [c, c] })).status, 400);
  const { data } = await addTeam({ players: [c, d] });
  const [t1, t2] = data.teams;
  assert.deepEqual([t1.name, t2.name], ['Les As', 'C & D']);                      // nom par défaut
  assert.deepEqual(t2.players, [c, d]);
  // Un match d'équipes reprend les joueurs des équipes
  const g = (await api.call('POST', '/api/games', { eventId, teamA: t1.id, teamB: t2.id, sa: 1000, sb: 800 })).data.games[0];
  assert.deepEqual([g.a, g.b, g.teamA, g.teamB], [[a, b], [c, d], t1.id, t2.id]);
  assert.equal((await api.call('POST', '/api/games', { eventId, teamA: t1.id, teamB: t1.id })).status, 400);
  // Équipe et joueurs protégés tant qu'il y a des parties
  assert.equal((await api.call('DELETE', `/api/teams/${t1.id}`)).status, 409);
  assert.equal((await api.call('DELETE', `/api/players/${a}`)).status, 409);
  assert.equal((await api.call('PATCH', `/api/teams/${t1.id}`, { name: 'Les Rois' })).data.teams[0].name, 'Les Rois');
  // Mode non modifiable une fois des parties jouées ; planification individuelle refusée
  assert.equal((await api.call('PATCH', `/api/events/${eventId}`, { mode: 'individual' })).status, 409);
  assert.equal((await api.call('POST', `/api/events/${eventId}/plan`, { players: [a, b, c, d], rounds: 1 })).status, 400);
});

test('tournoi : poules, qualifiés, phase finale automatique, règles', async () => {
  const api = await start();
  const names = Array.from({ length: 16 }, (_, i) => `J${String(i).padStart(2, '0')}`);
  const ids = [];
  for (const n of names) ids.push(await api.addPlayer(n));
  const eventId = (await api.call('POST', '/api/events', { name: 'Coupe', mode: 'team' })).data.created;
  for (let i = 0; i < 16; i += 2) await api.call('POST', `/api/events/${eventId}/teams`, { players: [ids[i], ids[i + 1]] });
  const launch = body => api.call('POST', `/api/events/${eventId}/tournament`, body);
  assert.equal((await launch({ groups: 3, koSize: 4 })).status, 400);             // 4 ne se répartit pas en 3 poules
  assert.equal((await launch({ groups: 2, koSize: 16 })).status, 400);            // pas assez d'équipes

  // 8 équipes, 2 poules de 4, demi-finales (2 qualifiées par poule)
  let { status, data } = await launch({ groups: 2, koSize: 4 });
  assert.equal(status, 200);
  const ev = data.events[0];
  assert.deepEqual([ev.groups, ev.koSize], [2, 4]);
  const group = data.games.filter(g => g.stage === 'group');
  assert.equal(group.length, 12);                                                 // 2 × (4 × 3 / 2)
  assert.deepEqual([...new Set(group.map(g => g.round))].sort(), [1, 2, 3]);
  assert.ok(data.teams.every(t => t.grp === 0 || t.grp === 1));
  assert.ok(group.every(g => data.teams.find(t => t.id === g.teamA).grp === g.grp && data.teams.find(t => t.id === g.teamB).grp === g.grp));
  assert.equal((await api.call('POST', `/api/events/${eventId}/teams`, { players: [ids[0], ids[2]] })).status, 409);
  assert.equal((await api.call('POST', '/api/games', { eventId, teamA: data.teams[0].id, teamB: data.teams[1].id })).status, 409);
  assert.equal((await api.call('DELETE', `/api/games/${group[0].id}`)).status, 409);
  assert.equal((await api.call('POST', `/api/events/${eventId}/tournament/final`)).status, 409); // poules pas finies

  // Scores de poule : l'équipe créée en premier gagne toujours (classement prévisible)
  const order = data.teams.map(t => t.id);
  for (const g of group) {
    const aFirst = order.indexOf(g.teamA) < order.indexOf(g.teamB);
    await api.call('PATCH', `/api/games/${g.id}`, aFirst ? { sa: 1000, sb: 500 } : { sa: 500, sb: 1000 });
  }
  ({ data } = await api.call('POST', `/api/events/${eventId}/tournament/final`));
  const semis = data.games.filter(g => g.stage === 'ko');
  assert.equal(semis.length, 2);
  assert.ok(semis.every(g => g.ko === 4 && g.sa === null));
  const qualified = semis.flatMap(g => [g.teamA, g.teamB]);
  for (const grp of [0, 1]) {
    const best = order.filter(id => data.teams.find(t => t.id === id).grp === grp).slice(0, 2);
    assert.deepEqual(qualified.filter(id => best.includes(id)).sort(), [...best].sort());
  }
  for (const g of semis) assert.notEqual(data.teams.find(t => t.id === g.teamA).grp, data.teams.find(t => t.id === g.teamB).grp);
  // Poules figées une fois la phase finale lancée
  const played = data.games.find(g => g.id === group[0].id);
  const frozen = await api.call('PUT', `/api/games/${played.id}/score`, { sa: 1, sb: 2, from: [played.sa, played.sb] });
  assert.equal(frozen.status, 409);
  assert.match(frozen.data.error, /poules sont figés/);

  // Pas d'égalité ; la finale se crée quand les deux demies sont jouées
  assert.equal((await api.call('PATCH', `/api/games/${semis[0].id}`, { sa: 800, sb: 800 })).status, 400);
  await api.call('PATCH', `/api/games/${semis[0].id}`, { sa: 900, sb: 700 });
  assert.equal((await api.call('GET', '/api/state')).data.games.filter(g => g.stage === 'ko').length, 2);
  ({ data } = await api.call('PATCH', `/api/games/${semis[1].id}`, { sa: 600, sb: 1000 }));
  const final = data.games.find(g => g.stage === 'ko' && g.ko === 2);
  assert.deepEqual([final.teamA, final.teamB], [semis[0].teamA, semis[1].teamB]);
  // Correction d'une demie : même vainqueur accepté, vainqueur changé refusé
  assert.equal((await api.call('PUT', `/api/games/${semis[0].id}/score`, { sa: 950, sb: 700, from: [900, 700] })).status, 200);
  assert.equal((await api.call('PUT', `/api/games/${semis[0].id}/score`, { sa: 100, sb: 700, from: [950, 700] })).status, 409);
  ({ data } = await api.call('PATCH', `/api/games/${final.id}`, { sa: 1200, sb: 300 }));
  assert.equal(data.games.filter(g => g.stage === 'ko').length, 3);                // pas de tour après la finale
  assert.equal((await api.call('PATCH', `/api/events/${eventId}`, { closed: true })).status, 200);

  // Réinitialisation (après réouverture) : matchs du tournoi et tirage effacés, équipes conservées
  await api.call('PATCH', `/api/events/${eventId}`, { closed: false });
  ({ data } = await api.call('DELETE', `/api/events/${eventId}/tournament`));
  assert.equal(data.games.length, 0);
  assert.equal(data.teams.length, 8);
  assert.ok(data.teams.every(t => t.grp === null));
  assert.equal(data.events[0].groups, null);
});

test('tournoi : poule impaire, équipes exemptées au repos', async () => {
  const api = await start();
  const ids = [];
  for (let i = 0; i < 10; i++) ids.push(await api.addPlayer(`P${i}`));
  const eventId = (await api.call('POST', '/api/events', { name: 'Coupe', mode: 'team' })).data.created;
  for (let i = 0; i < 10; i += 2) await api.call('POST', `/api/events/${eventId}/teams`, { players: [ids[i], ids[i + 1]] });
  const { data } = await api.call('POST', `/api/events/${eventId}/tournament`, { groups: 1, koSize: 2 });
  assert.equal(data.games.length, 10);                                             // 5 équipes : 10 rencontres
  const rounds = [...new Set(data.games.map(g => g.round))];
  assert.equal(rounds.length, 5);                                                  // 5 tours…
  for (const r of rounds) {                                                        // …une équipe exemptée par tour
    const playing = data.games.filter(g => g.round === r).flatMap(g => [g.teamA, g.teamB]);
    assert.equal(data.teams.filter(t => !playing.includes(t.id)).length, 1);
  }
});

test('réglages : validation, couleurs modifiables même clos, arrondi désactivable', async () => {
  const api = await start();
  const [a, b, c, d] = await fourPlayers(api);
  const eventId = await api.addEvent('Soirée');
  const set = settings => api.call('PATCH', `/api/events/${eventId}`, { settings });
  const ev0 = (await api.call('GET', '/api/state')).data.events[0];
  assert.deepEqual([ev0.entry, ev0.endType, ev0.endValue, ev0.count, ev0.rounding, ev0.theme], ['total', 'points', 1000, 'points', true, 'vert']);
  assert.equal((await set({ entry: 'autre' })).status, 400);
  assert.equal((await set({ endType: 'rounds', endValue: 0 })).status, 400);
  assert.equal((await set({ endType: 'points', endValue: 50 })).status, 400);
  assert.equal((await set({ theme: 'rose' })).status, 400);
  assert.equal((await set({ rounding: 'oui' })).status, 400);
  assert.equal((await set({ ambiance: 'carnaval' })).status, 400);
  assert.equal((await set({ ambiance: 'halloween' })).data.events[0].ambiance, 'halloween');
  const noel = (await api.call('POST', '/api/events', { name: 'Réveillon', ambiance: 'noel', theme: 'bordeaux' })).data;
  assert.deepEqual(['ambiance', 'theme'].map(k => noel.events.find(e => e.id === noel.created)[k]), ['noel', 'bordeaux']);
  assert.equal((await api.call('POST', '/api/events', { name: 'X', ambiance: 'carnaval' })).status, 400);
  const ok = await set({ entry: 'deals', endType: 'rounds', endValue: 8, count: 'contract', rounding: false, theme: 'bleu' });
  const ev = ok.data.events[0];
  assert.deepEqual([ev.entry, ev.endType, ev.endValue, ev.count, ev.rounding, ev.theme], ['deals', 'rounds', 8, 'contract', false, 'bleu']);
  // Sans arrondi, un score total est gardé tel quel
  const g = (await api.call('POST', '/api/games', { eventId, a: [a, b], b: [c, d], sa: 1275, sb: 984 })).data.games[0];
  assert.deepEqual([g.sa, g.sb], [1275, 984]);
  await api.call('PATCH', `/api/events/${eventId}`, { closed: true });
  assert.equal((await set({ theme: 'violet' })).status, 200);                      // couleurs : oui
  assert.equal((await set({ ambiance: 'paques' })).status, 200);                   // ambiance : oui
  assert.equal((await set({ endValue: 6 })).status, 409);                          // règles : non
});

test('donnes : partie en points, double saisie, fin automatique, annulation', async () => {
  const api = await start();
  const [a, b, c, d] = await fourPlayers(api);
  const eventId = await api.addEvent('Coinche');
  await api.call('PATCH', `/api/events/${eventId}`, { settings: { entry: 'deals', endType: 'points', endValue: 500 } });
  const g = (await api.call('POST', '/api/games', { eventId, a: [a, b], b: [c, d] })).data.games[0];
  const deal = body => api.call('POST', `/api/games/${g.id}/deals`, body);
  const game = data => data.games.find(x => x.id === g.id);

  assert.equal((await deal({ idx: 0, taker: 'a', contract: 95, points: 100 })).status, 400);  // contrat invalide
  let r = await deal({ idx: 0, taker: 'a', contract: 100, points: 107 });                    // A : 210, B : 50
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.deals.map(x => [x.idx, x.pa, x.pb, x.made]), [[0, 210, 50, true]]);
  // Un autre téléphone qui n'a pas vu la donne 0 est refusé
  assert.equal((await deal({ idx: 0, taker: 'b', contract: 80, points: 90 })).status, 409);
  r = await deal({ idx: 1, taker: 'b', contract: 120, coinche: 2, points: 90, belote: 'a' });  // B chute coinché : A 160+240+20
  assert.deepEqual(r.data.deals.at(-1).pa, 420);
  assert.equal(game(r.data).sa, 630);                                                      // 630 ≥ 500 : partie finie
  assert.deepEqual([game(r.data).sa, game(r.data).sb], [630, 50]);
  assert.equal((await deal({ idx: 2, taker: 'a', contract: 80, points: 90 })).status, 409);  // partie terminée
  // Annuler la dernière donne rouvre la partie
  r = await api.call('DELETE', `/api/games/${g.id}/deals/last`);
  assert.equal(game(r.data).sa, null);
  assert.equal(r.data.deals.length, 1);
});

test('donnes : partie en nombre de donnes, égalité prolongée en phase finale', async () => {
  const api = await start();
  const ids = [];
  for (let i = 0; i < 8; i++) ids.push(await api.addPlayer(`P${i}`));
  const eventId = (await api.call('POST', '/api/events', { name: 'Coupe', mode: 'team' })).data.created;
  await api.call('PATCH', `/api/events/${eventId}`, { settings: { entry: 'deals', endType: 'rounds', endValue: 2, count: 'contract' } });
  for (let i = 0; i < 8; i += 2) await api.call('POST', `/api/events/${eventId}/teams`, { players: [ids[i], ids[i + 1]] });
  let { data } = await api.call('POST', `/api/events/${eventId}/tournament`, { groups: 1, koSize: 2 });
  const play = async (gameId, deals) => {
    let res;
    for (const [i, d] of deals.entries()) res = await api.call('POST', `/api/games/${gameId}/deals`, { idx: i, ...d });
    return res.data;
  };
  // Poule : égalité admise après 2 donnes (A fait 100, puis B fait 100)
  const tie = [{ taker: 'a', contract: 100, made: true }, { taker: 'b', contract: 100, made: true }];
  for (const g of data.games.filter(x => x.stage === 'group')) {
    const order = data.teams.map(t => t.id);
    data = await play(g.id, order.indexOf(g.teamA) < order.indexOf(g.teamB) ? [...tie.slice(0, 1), { taker: 'a', contract: 80, made: true }] : tie);
  }
  assert.ok(data.games.filter(x => x.stage === 'group').every(x => x.sa !== null));
  assert.ok(data.games.some(x => x.stage === 'group' && x.sa === x.sb));            // une égalité en poule
  ({ data } = await api.call('POST', `/api/events/${eventId}/tournament/final`));
  const final = data.games.find(x => x.stage === 'ko');
  data = await play(final.id, tie);
  assert.equal(data.games.find(x => x.id === final.id).sa, null);                   // 100 – 100 : on continue
  ({ data } = await api.call('POST', `/api/games/${final.id}/deals`, { idx: 2, taker: 'a', contract: 80, made: true }));
  const done = data.games.find(x => x.id === final.id);
  assert.deepEqual([done.sa, done.sb], [180, 100]);
  // Les poules sont figées : impossible d'annuler une donne de poule
  const groupGame = data.games.find(x => x.stage === 'group');
  assert.equal((await api.call('DELETE', `/api/games/${groupGame.id}/deals/last`)).status, 409);
});

test('joueurs par événement : création, réutilisation, ajout groupé, retrait', async () => {
  const api = await start();
  const e1 = await api.addEvent('Soirée 1');
  const e2 = await api.addEvent('Soirée 2');
  const enrol = (ev, body) => api.call('POST', `/api/events/${ev}/players`, body);
  const roster = (data, ev) => data.roster.filter(r => r.eventId === ev).map(r => data.players.find(p => p.id === r.playerId).name).sort();
  await enrol(e1, { name: 'Alice' });
  let { data } = await enrol(e1, { name: '  Bob ' });
  assert.deepEqual(roster(data, e1), ['Alice', 'Bob']);
  assert.equal((await enrol(e1, { name: 'alice' })).status, 409);                 // déjà inscrite
  // Même nom dans un autre événement : le joueur existant est réutilisé (pas de doublon)
  ({ data } = await enrol(e2, { name: 'ALICE' }));
  assert.equal(data.players.length, 2);
  assert.deepEqual(roster(data, e2), ['Alice']);
  // Ajout groupé de joueurs existants
  const bob = data.players.find(p => p.name === 'Bob').id;
  ({ data } = await enrol(e2, { ids: [bob] }));
  assert.deepEqual(roster(data, e2), ['Alice', 'Bob']);
  assert.equal((await enrol(e2, { ids: ['ffffffffff'] })).status, 400);
  // Jouer inscrit automatiquement ; un joueur qui a joué ne peut pas être retiré
  const [c, d] = [await api.addPlayer('Chloé'), await api.addPlayer('David')];
  const alice = data.players.find(p => p.name === 'Alice').id;
  ({ data } = await api.call('POST', '/api/games', { eventId: e1, a: [alice, bob], b: [c, d], sa: 100, sb: 50 }));
  assert.deepEqual(roster(data, e1), ['Alice', 'Bob', 'Chloé', 'David']);
  assert.equal((await api.call('DELETE', `/api/events/${e1}/players/${c}`)).status, 409);
  ({ data } = await api.call('DELETE', `/api/events/${e2}/players/${bob}`));
  assert.deepEqual(roster(data, e2), ['Alice']);
  assert.equal(data.players.length, 4);                                            // le joueur existe toujours
  // Renommer : le joueur garde son identité (inscriptions, parties) dans tous ses événements
  assert.equal(data.players.find(p => p.id === alice).events, 2);
  ({ data } = await api.call('PATCH', `/api/players/${alice}`, { name: '  Alice  Durand ' }));
  assert.deepEqual(roster(data, e1), ['Alice Durand', 'Bob', 'Chloé', 'David']);
  assert.deepEqual(roster(data, e2), ['Alice Durand']);
  assert.equal(data.games[0].a[0], alice);
  assert.equal((await api.call('PATCH', `/api/players/${alice}`, { name: 'bob' })).status, 409);
  assert.equal((await api.call('PATCH', `/api/players/${alice}`, { name: ' ' })).status, 400);
  assert.equal((await api.call('PATCH', '/api/players/ffffffffff', { name: 'X' })).status, 404);
  assert.equal((await api.call('PATCH', `/api/players/${alice}`, { name: 'alice durand' })).status, 200);   // casse seule
  await api.call('PATCH', `/api/events/${e1}`, { closed: true });
  assert.equal((await api.call('PATCH', `/api/players/${bob}`, { name: 'Robert' })).status, 200);         // même clos
  // Supprimer un événement retire ses inscriptions
  ({ data } = await api.call('DELETE', `/api/events/${e2}`));
  assert.equal(data.roster.filter(r => r.eventId === e2).length, 0);
});

test('remplacer un joueur : pour la suite ou partout', async () => {
  const api = await start();
  const ev = await api.addEvent('Soirée');
  const enrol = name => api.call('POST', `/api/events/${ev}/players`, { name });
  let data;
  for (const n of ['A', 'B', 'C', 'D', 'E']) ({ data } = await enrol(n));
  const id = n => data.players.find(p => p.name === n).id;
  const [a, b, c, d] = ['A', 'B', 'C', 'D'].map(id);
  const done = (await api.call('POST', '/api/games', { eventId: ev, a: [a, b], b: [c, d], sa: 100, sb: 50 })).data.games[0];
  const live = (await api.call('POST', '/api/games', { eventId: ev, a: [a, c], b: [b, d] })).data.games.find(g => g.sa === null);
  const replace = (pid, body) => api.call('POST', `/api/events/${ev}/players/${pid}/replace`, body);
  const roster = () => data.roster.filter(r => r.eventId === ev).map(r => data.players.find(p => p.id === r.playerId).name).sort();
  // Pour la suite : la partie jouée reste à A, la partie en cours passe à Fanny ; A reste inscrit
  ({ data } = await replace(a, { name: 'Fanny' }));
  const f = id('Fanny');
  assert.deepEqual(data.games.find(g => g.id === done.id).a, [a, b]);
  assert.deepEqual(data.games.find(g => g.id === live.id).a, [f, c]);
  assert.deepEqual(roster(), ['A', 'B', 'C', 'D', 'E', 'Fanny']);
  // Erreurs : déjà inscrit, même joueur, non inscrit, portée invalide, nom vide
  assert.equal((await replace(b, { name: 'e' })).status, 409);
  assert.equal((await replace(b, { id: b })).status, 400);
  assert.equal((await replace('ffffffffff', { name: 'Zoé' })).status, 404);
  assert.equal((await replace(b, { name: 'Zoé', scope: 'x' })).status, 400);
  assert.equal((await replace(b, { name: ' ' })).status, 400);
  // Partout : B quitte l'événement, ses résultats passent à Gaston (joueur existant réutilisé)
  await api.addPlayer('Gaston');
  ({ data } = await replace(b, { name: 'gaston', scope: 'all' }));
  const g = id('Gaston');
  assert.deepEqual(data.games.find(x => x.id === done.id).a, [a, g]);
  assert.deepEqual(data.games.find(x => x.id === live.id).b, [g, d]);
  assert.deepEqual(roster(), ['A', 'C', 'D', 'E', 'Fanny', 'Gaston']);
  // Joueur sans partie : remplacé et retiré ; événement clos : refusé
  ({ data } = await replace(id('E'), { name: 'Hugo' }));
  assert.deepEqual(roster(), ['A', 'C', 'D', 'Fanny', 'Gaston', 'Hugo']);
  await api.call('PATCH', `/api/games/${live.id}`, { sa: 80, sb: 60 });
  assert.equal((await api.call('PATCH', `/api/events/${ev}`, { closed: true })).status, 200);
  assert.equal((await replace(c, { name: 'Inès' })).status, 409);
});

test('remplacer un joueur : équipes et tours planifiés', async () => {
  const api = await start();
  const ev = await api.addEvent('Soirée');
  let data;
  for (const n of ['A', 'B', 'C', 'D', 'E']) ({ data } = await api.call('POST', `/api/events/${ev}/players`, { name: n }));
  ({ data } = await api.call('POST', `/api/events/${ev}/plan`, { rounds: 2, players: data.players.map(p => p.id), fives: false }));
  assert.equal(data.rests.length, 2);
  const rester = data.rests[0].playerId;
  ({ data } = await api.call('POST', `/api/events/${ev}/players/${rester}/replace`, { name: 'Zoé' }));
  const z = data.players.find(p => p.name === 'Zoé').id;
  assert.ok(data.rests.some(r => r.playerId === z) && !data.rests.some(r => r.playerId === rester));
  assert.ok(!data.games.some(g => [...g.a, ...g.b].includes(rester)));
  // Mode équipe : le joueur change dans l'équipe
  const tev = (await api.call('POST', '/api/events', { name: 'Équipes', mode: 'team' })).data.created;
  for (const n of ['A', 'B']) await api.call('POST', `/api/events/${tev}/players`, { name: n });
  ({ data } = await api.call('GET', '/api/state'));
  const [a, b] = ['A', 'B'].map(n => data.players.find(p => p.name === n).id);
  ({ data } = await api.call('POST', `/api/events/${tev}/teams`, { name: 'Les As', players: [a, b] }));
  ({ data } = await api.call('POST', `/api/events/${tev}/players/${a}/replace`, { name: 'Zoé' }));
  assert.deepEqual(data.teams.find(t => t.eventId === tev).players, [z, b]);
});

test('table de 5 : création, donnes, totaux ramenés, victoires, corrections', async () => {
  const api = await start();
  const ev = await api.addEvent('Soirée');
  await api.call('PATCH', `/api/events/${ev}`, { settings: { entry: 'deals', endType: 'rounds', endValue: 4, count: 'contract' } });
  let data;
  for (const n of ['A', 'B', 'C', 'D', 'E', 'F']) ({ data } = await api.call('POST', `/api/events/${ev}/players`, { name: n }));
  const [a, b, c, d, e, f] = ['A', 'B', 'C', 'D', 'E', 'F'].map(n => data.players.find(p => p.name === n).id);
  const create = body => api.call('POST', '/api/games', { eventId: ev, a: [a, b], b: [c, d], ...body });
  assert.equal((await create({ x: a })).status, 400);                            // joueur en double
  assert.equal((await create({ x: e, sa: 100, sb: 50 })).status, 400);           // pas de score direct
  ({ data } = await create({ x: e }));
  const g = data.games[0];
  assert.equal(g.x, e);
  assert.equal((await create({ a: [e, f], b: [a, b] })).status, 409);            // E joue déjà (table de 5)
  assert.equal((await api.call('PATCH', `/api/games/${g.id}`, { sa: 100, sb: 50 })).status, 400);
  // 5 donnes (4 en réglage → 5) : l'équipe « a » de chaque donne réussit 100
  const deal = idx => api.call('POST', `/api/games/${g.id}/deals`, { idx, taker: 'a', contract: 100, made: true });
  for (let i = 0; i < 4; i++) { const r = await deal(i); assert.equal(r.status, 200, JSON.stringify(r.data)); data = r.data; }
  assert.equal(data.games[0].sa, null);
  ({ data } = await deal(4));
  const done = data.games[0];
  assert.equal(done.sa, 0);
  // Côté « a » : donne 0 a1 & a2, 1 b1 & x, 2 b2 & a1, 3 a2 & b1, 4 x & b2 → chacun 2 × 100 ; rien quand on passe
  assert.deepEqual(done.scores, { [a]: 200, [b]: 200, [c]: 200, [d]: 200, [e]: 200 });
  assert.equal((await api.call('PUT', `/api/games/${g.id}/score`, { sa: 1, sb: 2, from: [0, 0] })).status, 400);
  // Annuler la dernière donne rouvre la partie
  ({ data } = await api.call('DELETE', `/api/games/${g.id}/deals/last`));
  assert.deepEqual([data.games[0].sa, data.games[0].scores], [null, null]);
  ({ data } = await deal(4));
  // Remplacement « partout » : le total suit le joueur
  ({ data } = await api.call('POST', `/api/events/${ev}/players/${e}/replace`, { name: 'Gus', scope: 'all' }));
  const gus = data.players.find(p => p.name === 'Gus').id;
  assert.equal(data.games[0].x, gus);
  assert.equal(data.games[0].scores[gus], 200);
  assert.ok(!(e in data.games[0].scores));
});

test('un joueur part : remplaçant, table de 5 qui passe à 4, arrêt, replanification', async () => {
  const api = await start();
  const ev = await api.addEvent('Soirée');
  await api.call('PATCH', `/api/events/${ev}`, { settings: { entry: 'deals', endType: 'rounds', endValue: 4, count: 'contract' } });
  let data;
  for (const n of ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I']) ({ data } = await api.call('POST', `/api/events/${ev}/players`, { name: n }));
  const [a, b, c, d, e, f, g, h, i] = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I'].map(n => data.players.find(p => p.name === n).id);
  const deal = (gid, idx, taker = 'a') => api.call('POST', `/api/games/${gid}/deals`, { idx, taker, contract: 100, made: true });
  const leave = (gid, body) => api.call('POST', `/api/games/${gid}/leave`, body);
  const game = (st, gid) => st.games.find(x => x.id === gid);

  // 1. Table de 4 : A part après 2 donnes, Zoé le remplace ; A garde 200, Zoé et B marquent la suite
  ({ data } = await api.call('POST', '/api/games', { eventId: ev, a: [a, b], b: [c, d] }));
  const g1 = data.games[0].id;
  await deal(g1, 0); await deal(g1, 1);
  assert.equal((await leave(g1, { player: a, mode: 'replace', by: { name: 'Zoé' }, idx: 1 })).status, 409);   // donne manquée
  assert.equal((await leave(g1, { player: e, mode: 'replace', by: { name: 'Zoé' }, idx: 2 })).status, 400);   // pas à cette table
  assert.equal((await leave(g1, { player: a, mode: 'replace', by: { id: c }, idx: 2 })).status, 409);         // déjà à la table
  ({ data } = await leave(g1, { player: a, mode: 'replace', by: { name: 'Zoé' }, idx: 2 }));
  const zoe = data.players.find(p => p.name === 'Zoé').id;
  assert.deepEqual(game(data, g1).a, [zoe, b]);
  assert.deepEqual(game(data, g1).left, [{ id: a, idx: 2, by: zoe }]);
  assert.equal((await api.call('DELETE', `/api/games/${g1}/deals/last`)).status, 409);   // donne jouée avant le départ
  assert.equal((await leave(g1, { player: zoe, mode: 'four', idx: 2 })).status, 400);  // pas une table de 5
  await deal(g1, 2); ({ data } = await deal(g1, 3));
  let done = game(data, g1);
  assert.deepEqual([done.sa, done.sb], [400, 0]);
  assert.deepEqual(done.scores, { [a]: 200, [zoe]: 200, [b]: 400, [c]: 0, [d]: 0 });
  assert.deepEqual(data.deals.filter(x => x.gameId === g1).map(x => x.a), [[a, b], [a, b], [zoe, b], [zoe, b]]);
  assert.equal(data.roster.find(r => r.eventId === ev && r.playerId === a).gone, false);   // remplacé par un nouveau : pas « parti »
  assert.equal((await api.call('PUT', `/api/games/${g1}/score`, { sa: 1, sb: 2, from: [400, 0] })).status, 409);

  // 2. Table de 5 : E part après 3 donnes, les 4 autres continuent sans que personne ne passe
  ({ data } = await api.call('POST', '/api/games', { eventId: ev, a: [e, f], b: [g, h], x: i }));
  const g2 = data.games.find(x => x.x === i).id;
  for (let k = 0; k < 3; k++) ({ data } = await deal(g2, k));
  ({ data } = await leave(g2, { player: e, mode: 'four', idx: 3 }));
  let t = game(data, g2);
  assert.equal(t.x, null); assert.equal(t.five, true);
  assert.ok(![...t.a, ...t.b].includes(e));
  assert.deepEqual(data.roster.find(r => r.eventId === ev && r.playerId === e).gone, true);
  ({ data } = await deal(g2, 3)); assert.equal(game(data, g2).sa, null);
  ({ data } = await deal(g2, 4)); t = game(data, g2);
  assert.equal(t.sa, 0);   // 5 donnes jouées : fin
  // E garde ses points des donnes 0 à 2, les autres ceux de leurs donnes
  const perDeal = data.deals.filter(x => x.gameId === g2);
  const expect = {};
  for (const dl of perDeal) for (const id of dl.a) expect[id] = (expect[id] ?? 0) + 100;
  for (const id of [f, g, h, i]) expect[id] ??= 0;
  assert.deepEqual(t.scores, expect);
  assert.ok(perDeal.slice(3).every(dl => dl.out === null && ![...dl.a, ...dl.b].includes(e)));

  // 3. Arrêt : partie sans donnes, score saisi au départ ; tours suivants replanifiés sans lui
  await api.call('PATCH', `/api/events/${ev}`, { settings: { entry: 'total' } });
  ({ data } = await api.call('POST', `/api/events/${ev}/plan`, { players: [b, c, d, f, g, h, i, zoe], rounds: 3, fives: false }));
  const r1 = data.games.filter(x => x.eventId === ev && x.round === 1);
  const g3 = r1.find(x => [...x.a, ...x.b].includes(b));
  assert.equal((await leave(g3.id, { player: b, mode: 'stop' })).status, 400);         // score requis
  ({ data } = await leave(g3.id, { player: b, mode: 'stop', sa: 324, sb: 156, replan: true }));
  t = game(data, g3.id);
  assert.deepEqual([t.sa, t.sb], [320, 160]);
  assert.equal(t.scores[b], t.a.includes(b) ? 320 : 160);
  const later = data.games.filter(x => x.eventId === ev && x.round > 1);
  assert.equal(new Set(later.map(x => x.round)).size, 2);
  assert.ok(later.every(x => ![...x.a, ...x.b, x.x].includes(b)));
  assert.equal(data.replanned.from, 2);
  // Un joueur parti qui rejoue redevient présent
  await api.call('DELETE', `/api/events/${ev}/plan`);
  ({ data } = await api.call('POST', '/api/games', { eventId: ev, a: [a, e], b: [zoe, c], sa: 10, sb: 20 }));
  assert.equal(data.roster.find(r => r.eventId === ev && r.playerId === e).gone, false);
});

test('table de 5 en places fixes : réglage de l\'événement, rotation, tables pas commencées', async () => {
  const api = await start();
  const ev = await api.addEvent('Soirée');
  const set = settings => api.call('PATCH', `/api/events/${ev}`, { settings });
  assert.equal((await set({ fiveSeats: 'autre' })).status, 400);
  let data;
  for (const n of ['A', 'B', 'C', 'D', 'E']) ({ data } = await api.call('POST', `/api/events/${ev}/players`, { name: n }));
  const [a, b, c, d, e] = ['A', 'B', 'C', 'D', 'E'].map(n => data.players.find(p => p.name === n).id);
  // Table créée en partenaires tournants, puis réglage « places fixes » : pas encore commencée, elle suit
  const g = (await api.call('POST', '/api/games', { eventId: ev, a: [a, b], b: [c, d], x: e })).data.games[0];
  assert.equal(g.seats, 'rotate');
  ({ data } = await set({ entry: 'deals', endType: 'rounds', endValue: 5, count: 'contract', fiveSeats: 'fixed' }));
  assert.equal(data.events[0].fiveSeats, 'fixed');
  assert.equal(data.games[0].seats, 'fixed');
  // Places A, C, B, D, E : à chaque donne, les partenaires sont face à face ; le camp de A gagne 100
  for (let i = 0; i < 5; i++) ({ data } = await api.call('POST', `/api/games/${g.id}/deals`, { idx: i, taker: 'a', contract: 100, made: true }));
  // Donnes : E passe (A&B), A passe (C&D), C passe (B&E), B passe (D&A), D passe (E&C) → chacun 2 × 100
  assert.deepEqual(data.games[0].scores, { [a]: 200, [b]: 200, [c]: 200, [d]: 200, [e]: 200 });
  // Une table commencée garde son mode
  const g2 = (await api.call('POST', '/api/games', { eventId: ev, a: [a, b], b: [c, d], x: e })).data.games.find(x => x.sa === null);
  await api.call('POST', `/api/games/${g2.id}/deals`, { idx: 0, taker: 'a', contract: 80, made: true });
  ({ data } = await set({ fiveSeats: 'rotate' }));
  assert.equal(data.games.find(x => x.id === g2.id).seats, 'fixed');
});

test('migration : totaux des tables de 5 recalculés sans points pour celui qui passe', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'belote-')), 'b.db');
  let api = await start(openDb(file));
  const ev = await api.addEvent('Soirée');
  await api.call('PATCH', `/api/events/${ev}`, { settings: { entry: 'deals', endType: 'rounds', endValue: 5, count: 'contract' } });
  let data;
  for (const n of ['A', 'B', 'C', 'D', 'E']) ({ data } = await api.call('POST', `/api/events/${ev}/players`, { name: n }));
  const ids = data.players.map(p => p.id);
  const g = (await api.call('POST', '/api/games', { eventId: ev, a: ids.slice(0, 2), b: ids.slice(2, 4), x: ids[4] })).data.games[0];
  for (let i = 0; i < 5; i++) await api.call('POST', `/api/games/${g.id}/deals`, { idx: i, taker: 'a', contract: 100, made: true });
  server.close();
  // Ancienne version : totaux ramenés (250) enregistrés
  const raw = new DatabaseSync(file);
  raw.prepare('UPDATE games SET scores = ? WHERE id = ?').run(JSON.stringify(Object.fromEntries(ids.map(id => [id, 250]))), g.id);
  raw.close();
  api = await start(openDb(file));
  ({ data } = await api.call('GET', `/api/state?event=${ev}`));
  assert.deepEqual(Object.values(data.games[0].scores), [200, 200, 200, 200, 200]);
});

test('planification : tables de 5 au lieu du repos', async () => {
  const api = await start();
  const ev = await api.addEvent('Soirée');
  let data;
  for (const n of 'ABCDEFGHI') ({ data } = await api.call('POST', `/api/events/${ev}/players`, { name: n }));
  const players = data.players.map(p => p.id);
  ({ data } = await api.call('POST', `/api/events/${ev}/plan`, { players, rounds: 2 }));
  assert.equal(data.rests.length, 0);
  assert.equal(data.games.length, 4);
  assert.deepEqual(data.games.filter(g => g.round === 1).map(g => !!g.x).sort(), [false, true]);
  ({ data } = await api.call('DELETE', `/api/events/${ev}/plan`));
  ({ data } = await api.call('POST', `/api/events/${ev}/plan`, { players, rounds: 1, fives: false }));
  assert.equal(data.rests.length, 1);
  assert.ok(data.games.every(g => !g.x));
});

test('modifier une partie enregistrée : joueurs et score', async () => {
  const api = await start();
  const ev = await api.addEvent('Soirée');
  let data;
  for (const n of ['A', 'B', 'C', 'D', 'E', 'F']) ({ data } = await api.call('POST', `/api/events/${ev}/players`, { name: n }));
  const [a, b, c, d, e, f] = ['A', 'B', 'C', 'D', 'E', 'F'].map(n => data.players.find(p => p.name === n).id);
  const g = (await api.call('POST', '/api/games', { eventId: ev, a: [a, b], b: [c, d], sa: 100, sb: 50 })).data.games[0];
  const put = body => api.call('PUT', `/api/games/${g.id}/score`, body);
  // Joueurs et score ensemble
  ({ data } = await put({ a: [a, e], b: [c, d], sa: 90, sb: 60, from: [100, 50], fromPlayers: [a, b, c, d] }));
  assert.deepEqual([data.games[0].a, data.games[0].sa, data.games[0].sb], [[a, e], 90, 60]);
  // Version périmée, doublon, joueur inconnu
  assert.equal((await put({ a: [a, f], b: [c, d], sa: 90, sb: 60, from: [90, 60], fromPlayers: [a, b, c, d] })).status, 409);
  assert.equal((await put({ a: [a, a], b: [c, d], sa: 90, sb: 60, from: [90, 60], fromPlayers: [a, e, c, d] })).status, 400);
  assert.equal((await put({ a: [a, 'ffffffffff'], b: [c, d], sa: 90, sb: 60, from: [90, 60], fromPlayers: [a, e, c, d] })).status, 400);
  // Score seul : inchangé pour les joueurs
  ({ data } = await put({ sa: 80, sb: 70, from: [90, 60] }));
  assert.deepEqual([data.games[0].a, data.games[0].sa], [[a, e], 80]);
  // Table de 5 terminée : on change un joueur, son total suit la place
  await api.call('PATCH', `/api/events/${ev}`, { settings: { entry: 'deals', endType: 'rounds', endValue: 5, count: 'contract' } });
  const five = (await api.call('POST', '/api/games', { eventId: ev, a: [a, b], b: [c, d], x: e })).data.games.find(x => x.x);
  for (let i = 0; i < 5; i++) ({ data } = await api.call('POST', `/api/games/${five.id}/deals`, { idx: i, taker: 'a', contract: 80 + 10 * i, made: true }));
  const before = data.games.find(x => x.id === five.id).scores;
  const putFive = body => api.call('PUT', `/api/games/${five.id}/score`, body);
  assert.equal((await putFive({ sa: 1, sb: 2, from: [0, 0] })).status, 400);       // pas de score direct à 5
  ({ data } = await putFive({ a: [a, b], b: [c, f], x: e, fromPlayers: [a, b, c, d, e] }));
  const after = data.games.find(x => x.id === five.id);
  assert.equal(after.b[1], f);
  assert.equal(after.scores[f], before[d]);
  assert.ok(!(d in after.scores));
  // Événement en équipes : joueurs non modifiables ici
  const tev = (await api.call('POST', '/api/events', { name: 'Équipes', mode: 'team' })).data.created;
  await api.call('POST', `/api/events/${tev}/teams`, { name: 'T1' });
  ({ data } = await api.call('POST', `/api/events/${tev}/teams`, { name: 'T2' }));
  const [t1, t2] = data.teams.filter(t => t.eventId === tev).map(t => t.id);
  const tg = (await api.call('POST', '/api/games', { eventId: tev, teamA: t1, teamB: t2, sa: 100, sb: 50 })).data.games.find(x => x.eventId === tev);
  assert.equal((await api.call('PUT', `/api/games/${tg.id}/score`, { a: [a, b], b: [c, d], sa: 100, sb: 40, from: [100, 50], fromPlayers: [null, null, null, null] })).status, 400);
});

test('équipes sans joueurs : un nom suffit, matchs et tournoi', async () => {
  const api = await start();
  const eventId = (await api.call('POST', '/api/events', { name: 'Coupe', mode: 'team' })).data.created;
  await api.call('PATCH', `/api/events/${eventId}`, { settings: { entry: 'deals', endType: 'rounds', endValue: 1, count: 'contract' } });
  const addTeam = body => api.call('POST', `/api/events/${eventId}/teams`, body);
  assert.equal((await addTeam({})).status, 400);                                  // ni nom ni joueurs
  assert.equal((await addTeam({ name: '  ' })).status, 400);
  for (const name of ['Les As', 'Les Rois', 'Les Dames', 'Les Valets']) assert.equal((await addTeam({ name })).status, 200);
  const solo = await api.addPlayer('Alice');
  let { data } = await addTeam({ name: 'Alice et un inconnu', players: [solo] });  // un seul joueur
  assert.deepEqual(data.teams.at(-1).players, [solo, null]);
  assert.ok(data.roster.some(r => r.eventId === eventId && r.playerId === solo));
  const [t1, t2] = data.teams;
  assert.deepEqual(t1.players, [null, null]);
  // Match libre entre équipes sans joueurs, puis équipe occupée
  ({ data } = await api.call('POST', '/api/games', { eventId, teamA: t1.id, teamB: t2.id }));
  const g = data.games[0];
  assert.deepEqual([g.a, g.b], [[null, null], [null, null]]);
  const busy = await api.call('POST', '/api/games', { eventId, teamA: t1.id, teamB: data.teams[2].id });
  assert.equal(busy.status, 409);
  assert.match(busy.data.error, /Les As joue déjà à la table 1/);
  ({ data } = await api.call('POST', `/api/games/${g.id}/deals`, { idx: 0, taker: 'a', contract: 100, made: true }));
  assert.deepEqual([data.games[0].sa, data.games[0].sb], [100, 0]);
  // Tournoi : 5 équipes, 1 poule, finale
  ({ data } = await api.call('POST', `/api/events/${eventId}/tournament`, { groups: 1, koSize: 2 }));
  assert.equal(data.games.filter(x => x.stage === 'group').length, 10);
});

test('code organisateur : gestion protégée, saisie des scores ouverte, essais limités', async () => {
  const { call } = await start(openDb(':memory:'), { adminPin: '4321' });
  const json = { 'Content-Type': 'application/json' };
  const admin = { ...json, 'X-Admin-Pin': '4321' };
  assert.equal((await call('GET', '/api/state')).data.protected, true);
  // Sans code : création refusée ; avec : acceptée
  assert.equal((await call('POST', '/api/events', { name: 'Soirée' })).status, 401);
  const eventId = (await call('POST', '/api/events', { name: 'Soirée' }, admin)).data.created;
  const enrol = name => call('POST', `/api/events/${eventId}/players`, { name }, admin);
  assert.equal((await call('POST', `/api/events/${eventId}/players`, { name: 'Alice' })).status, 401);
  assert.equal((await call('PATCH', '/api/players/x', { name: 'Zoé' })).status, 401);
  for (const n of ['Alice', 'Bob', 'Chloé', 'David']) await enrol(n);
  const ids = (await call('GET', '/api/state')).data.players.map(p => p.id);
  // Joueurs : lancer une partie, saisir donnes et score, annuler une partie en cours : ouvert
  const g = (await call('POST', '/api/games', { eventId, a: ids.slice(0, 2), b: ids.slice(2) })).data.games[0];
  assert.equal((await call('DELETE', `/api/games/${g.id}`)).status, 200);
  const g2 = (await call('POST', '/api/games', { eventId, a: ids.slice(0, 2), b: ids.slice(2) })).data.games[0];
  assert.equal((await call('PATCH', `/api/games/${g2.id}`, { sa: 100, sb: 50 })).status, 200);
  // Résultat enregistré : correction et suppression réservées
  assert.equal((await call('PUT', `/api/games/${g2.id}/score`, { sa: 90, sb: 50, from: [100, 50] })).status, 401);
  assert.equal((await call('DELETE', `/api/games/${g2.id}`)).status, 401);
  assert.equal((await call('PUT', `/api/games/${g2.id}/score`, { sa: 90, sb: 50, from: [100, 50] }, admin)).status, 200);
  assert.equal((await call('PATCH', `/api/events/${eventId}`, { closed: true })).status, 401);
  // Vérification du code, puis blocage après 5 essais ratés (même avec le bon code ensuite)
  assert.equal((await call('POST', '/api/admin/check', {}, admin)).status, 200);
  for (let i = 0; i < 5; i++) assert.equal((await call('POST', '/api/admin/check', {}, { ...json, 'X-Admin-Pin': '0000' })).status, 401);
  assert.equal((await call('POST', '/api/admin/check', {}, admin)).status, 429);
  // Un code périmé n'empêche pas la saisie des scores
  const g3 = (await call('POST', '/api/games', { eventId, a: ids.slice(0, 2), b: ids.slice(2) }, { ...json, 'X-Admin-Pin': '0000' }));
  assert.equal(g3.status, 200);
});

test('sans code organisateur : tout est ouvert', async () => {
  const { call } = await start();
  assert.equal((await call('GET', '/api/state')).data.protected, false);
  assert.equal((await call('POST', '/api/events', { name: 'Soirée' })).status, 200);
  assert.equal((await call('POST', '/api/admin/check', {})).status, 200);
});

test('état par écran : accueil, événement, partie ; 304 si rien n\'a changé', async () => {
  const api = await start();
  const [a, b, c, d] = await fourPlayers(api);
  const e1 = await api.addEvent('Soirée 1');
  const e2 = await api.addEvent('Soirée 2');
  const g1 = (await api.call('POST', '/api/games', { eventId: e1, a: [a, b], b: [c, d], sa: 100, sb: 50 })).data.games[0];
  const g2 = (await api.call('POST', '/api/games', { eventId: e2, a: [a, c], b: [b, d] })).data.games.find(g => g.eventId === e2);
  await api.call('POST', `/api/games/${g2.id}/deals`, { idx: 0, taker: 'a', contract: 100, points: 107 });
  // Accueil : événements avec leurs compteurs, sans parties
  let { data } = await api.call('GET', '/api/state?scope=home');
  assert.deepEqual(data.events.map(e => [e.name, e.played, e.todo]), [['Soirée 1', 1, 0], ['Soirée 2', 0, 1]]);
  assert.deepEqual([data.games.length, data.players.length], [0, 0]);
  // Un événement : seulement ses parties, donnes et inscriptions
  ({ data } = await api.call('GET', `/api/state?event=${e2}`));
  assert.deepEqual(data.games.map(g => g.id), [g2.id]);
  assert.equal(data.deals.length, 1);
  assert.ok(data.roster.every(r => r.eventId === e2));
  assert.ok(data.players.every(p => p.used));
  // Une partie : l'état de son événement
  ({ data } = await api.call('GET', `/api/state?game=${g1.id}`));
  assert.deepEqual(data.games.map(g => g.id), [g1.id]);
  // ETag : 304 tant que rien ne change, puis nouvelle version après une écriture
  const url = `${api.base}/api/state?event=${e2}`;
  const first = await fetch(url);
  const etag = first.headers.get('etag');
  assert.ok(etag);
  assert.equal((await fetch(url, { headers: { 'If-None-Match': etag } })).status, 304);
  await api.call('POST', `/api/games/${g2.id}/deals`, { idx: 1, taker: 'b', contract: 80, points: 90 });
  const after = await fetch(url, { headers: { 'If-None-Match': etag } });
  assert.equal(after.status, 200);
  assert.notEqual(after.headers.get('etag'), etag);
});

test('suppression : joueur avec parties protégé', async () => {
  const api = await start();
  const [a, b, c, d] = await fourPlayers(api);
  const eventId = await api.addEvent('Tournoi');
  const { data } = await api.call('POST', '/api/games', { eventId, a: [a, b], b: [c, d], sa: 100, sb: 60 });
  assert.equal((await api.call('DELETE', `/api/players/${a}`)).status, 409);
  assert.equal((await api.call('DELETE', `/api/games/${data.games[0].id}`)).status, 200);
  assert.equal((await api.call('DELETE', `/api/players/${a}`)).data.players.length, 3);
});

test('migration : une base sans événements range ses parties dans « Tournoi »', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'belote-')), 'old.db');
  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE players (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE games (id TEXT PRIMARY KEY, a1 TEXT NOT NULL, a2 TEXT NOT NULL, b1 TEXT NOT NULL, b2 TEXT NOT NULL,
      sa INTEGER NOT NULL, sb INTEGER NOT NULL, created_at INTEGER NOT NULL);
    INSERT INTO players VALUES ('aaaaaaaaaa','A',1),('bbbbbbbbbb','B',2),('cccccccccc','C',3),('dddddddddd','D',4);
    INSERT INTO games VALUES ('1111111111','aaaaaaaaaa','bbbbbbbbbb','cccccccccc','dddddddddd',1280,980,1000);
  `);
  old.close();

  const { call } = await start(openDb(file));
  const { data } = (await call('GET', '/api/state'));
  assert.equal(data.events.length, 1);
  assert.equal(data.events[0].name, 'Tournoi');
  assert.equal(data.events[0].createdAt, 1000);
  assert.deepEqual(data.games.map(g => [g.id, g.eventId, g.sa]), [['1111111111', data.events[0].id, 1280]]);
  server.close();
  // Réouverture : la migration ne se rejoue pas
  const again = await start(openDb(file));
  assert.equal((await again.call('GET', '/api/state')).data.events.length, 1);
});

test('migration : base avec événements mais sans matchs en cours', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'belote-')), 'v1.db');
  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE players (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE events (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE games (id TEXT PRIMARY KEY, event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      a1 TEXT NOT NULL, a2 TEXT NOT NULL, b1 TEXT NOT NULL, b2 TEXT NOT NULL,
      sa INTEGER NOT NULL, sb INTEGER NOT NULL, created_at INTEGER NOT NULL);
    INSERT INTO players VALUES ('aaaaaaaaaa','A',1),('bbbbbbbbbb','B',2),('cccccccccc','C',3),('dddddddddd','D',4);
    INSERT INTO events VALUES ('eeeeeeeeee','Noël',5);
    INSERT INTO games VALUES ('1111111111','eeeeeeeeee','aaaaaaaaaa','bbbbbbbbbb','cccccccccc','dddddddddd',100,60,7);
  `);
  old.close();
  const { call } = await start(openDb(file));
  const { data } = await call('GET', '/api/state');
  assert.deepEqual(data.events.map(e => e.name), ['Noël']);
  assert.deepEqual(data.games, [{ id: '1111111111', eventId: 'eeeeeeeeee', a: ['aaaaaaaaaa', 'bbbbbbbbbb'],
    b: ['cccccccccc', 'dddddddddd'], x: null, scores: null, seats: null, five: false, left: [], sa: 100, sb: 60, table: null, round: null, finishedAt: 7,
    teamA: null, teamB: null, stage: null, grp: null, ko: null, slot: null }]);
  // Un match en cours peut être créé après migration
  assert.equal((await call('POST', '/api/games', { eventId: 'eeeeeeeeee', a: ['aaaaaaaaaa', 'bbbbbbbbbb'],
    b: ['cccccccccc', 'dddddddddd'] })).data.games[1].table, 1);
});

test('protection CSRF : écriture sans JSON refusée', async () => {
  const { call } = await start();
  assert.equal((await call('POST', '/api/events', { name: 'X' }, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await call('POST', '/api/players', null)).status, 400);
});

test('fichiers statiques', async () => {
  const { base } = await start();
  assert.equal((await fetch(base + '/')).status, 200);
  assert.equal((await fetch(base + '/manifest.webmanifest')).headers.get('content-type'), 'application/manifest+json');
  assert.equal((await fetch(base + '/../server.js')).status, 404);
  assert.equal((await fetch(base + '/%2e%2e/server.js')).status, 404);
});

test('table de 6 : rotation des équipes, fin au multiple de 3, score final et correction', async () => {
  const api = await start();
  const ev = await api.addEvent('Six');
  let data;
  for (const n of ['A', 'B', 'C', 'D', 'E', 'F', 'G']) ({ data } = await api.call('POST', `/api/events/${ev}/players`, { name: n }));
  const [a, b, c, d, e, f, g7] = ['A', 'B', 'C', 'D', 'E', 'F', 'G'].map(n => data.players.find(p => p.name === n).id);
  await api.call('PATCH', `/api/events/${ev}`, { settings: { entry: 'deals', endType: 'rounds', endValue: 4, count: 'contract' } });
  // Création : 6 joueurs différents, pas de score à la création, pas avec un 5e joueur
  assert.equal((await api.call('POST', '/api/games', { eventId: ev, a: [a, b], b: [c, d], c: [e, a] })).status, 400);
  assert.equal((await api.call('POST', '/api/games', { eventId: ev, a: [a, b], b: [c, d], c: [e, f], x: g7 })).status, 400);
  assert.equal((await api.call('POST', '/api/games', { eventId: ev, a: [a, b], b: [c, d], c: [e, f], sa: 10, sb: 20 })).status, 400);
  ({ data } = await api.call('POST', '/api/games', { eventId: ev, a: [a, b], b: [c, d], c: [e, f] }));
  const six = data.games[0];
  assert.equal(six.six, true); assert.deepEqual(six.c, [e, f]);
  // E (équipe C) est déjà à une table
  assert.equal((await api.call('POST', '/api/games', { eventId: ev, a: [e, g7], b: [c, d] })).status, 409);
  // 4 donnes demandées → 3 (multiple de 3 le plus proche) ; A–B, B–C, C–A
  for (let i = 0; i < 3; i++) ({ data } = await api.call('POST', `/api/games/${six.id}/deals`, { idx: i, taker: 'a', contract: 100, made: true }));
  const deals = data.deals.filter(x => x.gameId === six.id);
  assert.deepEqual(deals.map(x => [x.a, x.b, [x.out, x.out2]]), [
    [[a, b], [c, d], [e, f]], [[c, d], [e, f], [a, b]], [[e, f], [a, b], [c, d]]]);
  const done = data.games.find(x => x.id === six.id);
  assert.notEqual(done.sa, null);
  // Chaque équipe a pris une fois (100) et défendu une fois (0) ; elle sort une fois
  assert.deepEqual(done.scores, { [a]: 100, [b]: 100, [c]: 100, [d]: 100, [e]: 100, [f]: 100 });
  assert.equal((await api.call('POST', `/api/games/${six.id}/deals`, { idx: 3, taker: 'a', contract: 80, made: true })).status, 409);
  // Avec des donnes : pas de correction du score final (on corrige la feuille)
  assert.equal((await api.call('PUT', `/api/games/${six.id}/score`, { sa: 1, sb: 2, sc: 3, from: [100, 100, 100] })).status, 400);

  // Score final saisi à la main : chaque joueur prend le score de son équipe
  ({ data } = await api.call('POST', '/api/games', { eventId: ev, a: [a, c], b: [e, g7], c: [b, d] }));
  const g2 = data.games.find(x => x.six && x.sa === null);
  assert.equal((await api.call('POST', `/api/games/${g2.id}/leave`, { player: a, mode: 'stop' })).status, 400);
  assert.equal((await api.call('PATCH', `/api/games/${g2.id}`, { sa: 500, sb: 300 })).status, 400);
  ({ data } = await api.call('PATCH', `/api/games/${g2.id}`, { sa: 504, sb: 300, sc: 300 }));
  assert.deepEqual(data.games.find(x => x.id === g2.id).scores, { [a]: 500, [c]: 500, [e]: 300, [g7]: 300, [b]: 300, [d]: 300 });
  // Correction : ancien score obligatoire
  assert.equal((await api.call('PUT', `/api/games/${g2.id}/score`, { sa: 400, sb: 300, sc: 300, from: [1, 2, 3] })).status, 409);
  ({ data } = await api.call('PUT', `/api/games/${g2.id}/score`, { sa: 400, sb: 300, sc: 310, from: [500, 300, 300] }));
  assert.deepEqual(data.games.find(x => x.id === g2.id).scores[d], 310);
  // Remplacement d'un joueur dans tout l'événement : les donnes et les totaux suivent
  ({ data } = await api.call('POST', `/api/events/${ev}/players/${f}/replace`, { name: 'Zoé', scope: 'all' }));
  const zoe = data.players.find(p => p.name === 'Zoé').id;
  assert.deepEqual(data.games.find(x => x.id === six.id).c, [e, zoe]);
  assert.equal(data.deals.find(x => x.gameId === six.id && x.idx === 0).out2, zoe);
  assert.equal(data.games.find(x => x.id === six.id).scores[zoe], 100);
});

test('table de 6 en points : fin dès qu\'une équipe atteint l\'objectif', async () => {
  const api = await start();
  const ev = await api.addEvent('Six points');
  let data;
  for (const n of ['A', 'B', 'C', 'D', 'E', 'F']) ({ data } = await api.call('POST', `/api/events/${ev}/players`, { name: n }));
  const ids = ['A', 'B', 'C', 'D', 'E', 'F'].map(n => data.players.find(p => p.name === n).id);
  await api.call('PATCH', `/api/events/${ev}`, { settings: { entry: 'deals', endType: 'points', endValue: 300, count: 'contract' } });
  ({ data } = await api.call('POST', '/api/games', { eventId: ev, a: ids.slice(0, 2), b: ids.slice(2, 4), c: ids.slice(4) }));
  const id = data.games[0].id;
  // A prend 160 (A–B), C prend 160 (B–C : camp b = C), A prend 160 (C–A : camp b = A) → A atteint 320
  for (const [i, taker] of [[0, 'a'], [1, 'b'], [2, 'b']]) ({ data } = await api.call('POST', `/api/games/${id}/deals`, { idx: i, taker, contract: 160, made: true }));
  const g = data.games[0];
  assert.notEqual(g.sa, null);
  assert.deepEqual([g.scores[ids[0]], g.scores[ids[2]], g.scores[ids[4]]], [320, 0, 160]);
});

test('planification : tables de 6 seulement sur demande', async () => {
  const api = await start();
  const ev = await api.addEvent('Plan six');
  let data;
  const names = [...'ABCDEFGHIJ'];
  for (const n of names) ({ data } = await api.call('POST', `/api/events/${ev}/players`, { name: n }));
  const players = data.players.map(p => p.id);
  ({ data } = await api.call('POST', `/api/events/${ev}/plan`, { players, rounds: 1 }));
  assert.deepEqual(data.games.map(g => (g.six ? 6 : g.x ? 5 : 4)).sort(), [5, 5]);
  await api.call('DELETE', `/api/events/${ev}/plan`);
  ({ data } = await api.call('POST', `/api/events/${ev}/plan`, { players, rounds: 3, sixes: true }));
  for (let r = 1; r <= 3; r++) assert.deepEqual(data.games.filter(g => g.round === r).map(g => (g.six ? 6 : g.x ? 5 : 4)).sort(), [4, 6]);
  assert.equal(data.plan.partnerRepeats, 0);
});
