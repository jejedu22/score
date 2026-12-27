# Score Belote

Score individuel d'un tournoi de belote (équipes différentes à chaque partie, scores arrondis à 10).
Les parties sont rangées par **événement** (un tournoi = un événement, avec son propre classement).
Chaque événement a **sa liste de joueurs** ; on peut y reprendre des joueurs d'autres événements, qui
gardent leur identité (et leur historique). En mode équipe, les joueurs d'une équipe sont facultatifs :
un nom d'équipe suffit. Une base existante sans événements est migrée
automatiquement au démarrage : ses parties rejoignent un événement « Tournoi ».

Plusieurs matchs peuvent se jouer en même temps : on forme les équipes à l'avance (scores vides),
chaque match reçoit un numéro de table, et le score total est saisi à la fin depuis n'importe quel
terminal. Un joueur ne peut pas être à deux tables, et un score ne peut être saisi qu'une fois.

Les tours peuvent être **planifiés automatiquement** (onglet Parties → « Planifier des tours ») :
on coche les joueurs présents et le nombre de tours, et `planner.js` répartit les tables en évitant
d'abord qu'un joueur rejoue avec un même partenaire (parties déjà jouées dans l'événement comprises),
puis de retrouver les mêmes adversaires. Si le nombre de joueurs n'est pas un multiple de 4, les
joueurs en trop se reposent à tour de rôle. Le tour suivant devient actif quand tous les scores du
tour en cours sont saisis.

À la création, un événement est **individuel** (partenaires différents à chaque partie, classement par
joueur) ou **en équipes fixes** (paires inscrites au départ, classement par équipe). En équipes, on peut
organiser un **tournoi** (`tournament.js`) : poules tirées au sort où chaque équipe rencontre toutes les
autres, puis phase finale à élimination directe (16es, 8es, quarts, demies ou finale) avec les N premiers
de chaque poule, croisés entre poules. Les tours de la phase finale s'enchaînent automatiquement ; pas
d'égalité possible en phase finale.

Un événement peut être **clos** : il passe en consultation seule (plus de saisie, correction ni
planification) et peut être rouvert.

**Paramètres de partie** (accueil → « Préparer » l'événement) : saisie du score final ou **donne par donne**
(belote coinchée), fin de partie en points ou en nombre de donnes, décompte « enchère seule » ou
« enchère + points faits » (points de la défense calculés automatiquement), arrondi à la dizaine,
et jeu de couleurs propre à l'événement. Les règles de décompte sont dans `public/coinche.js`,
partagé par le navigateur (aperçu de la donne) et le serveur (calcul enregistré) :
contrats 80 à 160 et capot (250), coinche ×2, surcoinche ×4. En « enchère + points faits » : belote +20,
chute : la défense marque 160 + contrat. En « enchère seule » : la belote ne compte que pour atteindre
le contrat (aucun point), chute : la défense marque le contrat. Plusieurs téléphones peuvent suivre et saisir la même partie : une donne
saisie en double est refusée.

**Écrans** : l'accueil liste les événements ; « Préparer » règle les paramètres, puis les joueurs
(et équipes) ; toucher un événement ouvre son écran de jeu (`#evenement/<id>`, lien partageable),
avec seulement les onglets Classement et Parties.

Chaque partie a sa **feuille de points** sur un écran à part, à l'adresse `#feuille/<id>` : on peut
l'ouvrir directement sur le téléphone de la table ou partager son lien. Elle affiche les totaux, le
détail de chaque donne avec le cumul, la saisie de la donne suivante, et garde l'écran allumé.
Les données sont stockées dans SQLite côté serveur ; les terminaux se synchronisent toutes les 5 s.

## PWA
L'application s'installe sur l'écran d'accueil (Android : « Installer l'application » ; iOS : Partager → « Sur l'écran d'accueil »).
Hors connexion, elle affiche le dernier classement chargé (lecture seule). L'installation exige HTTPS, fourni par Traefik.

## Lancer
    npm start                 # Node >= 22.13, http://localhost:3000
    npm test                  # tests de l'API (node:test, base en mémoire)
    docker compose up -d      # voir docker-compose.yml (labels Traefik)

Variables : `PORT` (3000), `DB_PATH` (`./data/belote.db`, `/data/belote.db` dans l'image).

## Configuration (.env)
    cp .env.example .env      # puis adapter les valeurs
    docker compose up -d --build

L'image est construite une seule fois (`score-belote:local`) et partagée par les services `score` et `jeu`.
En cas d'erreur `429 Too Many Requests` de Docker Hub (limite de téléchargements anonymes) : se connecter
avec `docker login` (compte gratuit, limite plus haute) ou patienter, puis relancer la commande.

`.env` contient le domaine, le nom du routeur, le réseau, l'entrypoint et le resolver Traefik,
ainsi que les identifiants d'authentification basique (optionnelle). Il n'est pas versionné.

## Traefik
L'application utilise des URLs relatives et fonctionne aussi sous un préfixe (`PathPrefix` + `StripPrefix`).
Pas d'authentification intégrée : renseigner `BASIC_AUTH_USERS` dans `.env` et décommenter les deux lignes du middleware dans `docker-compose.yml`.

**Code organisateur** : renseigner `ADMIN_PIN` dans `.env`. Il est alors exigé (une fois par appareil,
5 essais ratés → blocage de 10 minutes) pour créer, préparer, clore, supprimer, gérer joueurs, équipes,
tournoi et planification, et pour corriger ou supprimer un résultat. Lancer une partie et saisir les
scores restent ouverts. Sans code, tout est ouvert.

**Écran salle** (`#salle/<id>`) : plein écran pour télévision ou vidéoprojecteur, fond sombre, tailles
proportionnelles à l'écran. Bandeau (événement, tour, heure, QR pour suivre), classement avec podium,
tables en cours avec score et progression, tour suivant ou derniers résultats, vainqueur du tournoi.
Chaque panneau défile seul quand il déborde ; en tournoi, les vues (phase finale, poules, bilan) tournent.
Échap ou ✕ pour quitter ; écran maintenu allumé.
**Résultats** (`#resultats/<id>`) : page mise en forme pour l'impression → « Enregistrer en PDF ».
**QR des tables** (`#qr/<id>`) : soit un QR fixe par table, imprimé une fois (`#table/<id>/<n>` ouvre
la partie qui se joue à cette table et passe seul à la suivante), soit un QR par partie en cours.
Les QR codes utilisent `public/vendor/qrcode.js` (qrcode-generator de Kazuhiko Arase, licence MIT).

**Statistiques des donnes** (Classement, résultats, fiche joueur) : contrats pris et réussis, contrat
moyen, capots, coinches gagnées, chutes infligées.

Chaque écran ne charge que ses données (`/api/state?scope=home`, `?event=<id>`, `?game=<id>`), et le
serveur répond `304` tant que rien n'a changé.

**Ambiances** (paramètres de l'événement) : Noël, Nouvel an, Saint-Valentin, Pâques, Fête du travail,
14 juillet, Halloween ou aucune. Chacune donne une icône à côté du nom, des motifs de fond très
discrets, des couleurs proposées et, sur l'écran salle, une animation (neige, confettis, cœurs,
chauves-souris…), coupée si l'appareil demande moins d'animations. À la création, l'ambiance de la
période est proposée. Tout est dessiné dans l'application (emoji ou SVG), sans image téléchargée.

**Renommer un joueur** : lien « Renommer » dans la liste des joueurs de l'événement (Préparer → Joueurs),
possible même sur un événement clos. Le joueur garde son identité, ses parties et son historique ;
s'il est inscrit à plusieurs événements, le nouveau nom s'applique partout.

**Remplacer un joueur** : lien « Remplacer » (Préparer → Joueurs), par un joueur existant ou un nouveau nom.
« Pour la suite seulement » : les parties déjà jouées restent à l'ancien joueur (qui garde son classement),
les parties en cours ou planifiées, son équipe et ses tours de repos passent au remplaçant.
« Partout » : corrige une erreur de joueur, toutes les parties de l'événement passent au remplaçant.

**Tables de 5** (événement individuel) : à chaque donne, 4 joueurs jouent en 2 contre 2 et le 5e passe son
tour ; la rotation est automatique (sur 5 donnes, chacun passe une fois et joue une fois avec chacun des 4 autres).
- La planification fait des tables de 5 plutôt que de laisser des joueurs au repos quand le nombre de joueurs
  n'est pas un multiple de 4 (9 → 4 + 5, 10 → 5 + 5, 13 → 4 + 4 + 5…) ; avec 6, 7 ou 11 joueurs, il reste du repos.
  Les places aux tables de 5 tournent entre les joueurs. Une case permet de revenir au repos.
- Une table de 5 peut aussi se lancer à la main (« 5e joueur » dans Nouvelle partie).
- Elle se joue toujours sur la feuille de points (donne par donne), même si l'événement est en score final.
- Fin de partie : en nombre de donnes, multiple de 5 le plus proche du réglage (8 → 10) ; en points, à la fin
  d'un tour de 5 donnes dès qu'un joueur atteint l'objectif.
- Chacun marque les points de son camp sur les donnes qu'il joue ; celui qui passe ne marque rien. Les 2
  meilleurs totaux marquent une victoire (en cas d'égalité avec le 3e, seuls ceux au-dessus gagnent).
- Correction : annuler la dernière donne sur la feuille rouvre la partie.
- Paramètre de l'événement « Tables de 5 » : **partenaires tournants** (les joueurs changent de place ; chacun
  joue une fois avec chacun des 4 autres) ou **places fixes** (la feuille impose l'ordre des places, dans le sens
  des aiguilles d'une montre, avec un plan de table ; celui qui passe laisse sa place vide, les partenaires sont
  face à face : on joue 2 fois avec chacun de ses 2 vis-à-vis, jamais avec ses voisins). Une table de 5 déjà
  commencée garde son mode si le réglage change.

**Tables de 6** (événement individuel) : 3 équipes fixes de 2 (A, B, C) ; à chaque donne, deux équipes jouent
et la troisième sort : A contre B (C sort), puis B contre C (A sort), puis C contre A (B sort), et ainsi de suite.
- Plan de table (sur la feuille de points) : A1, B1, C1, A2, B2, C2 dans le sens des aiguilles d'une montre ;
  partenaires face à face, personne ne bouge. Quelle que soit l'équipe qui sort, les 4 joueurs restants alternent.
  La donne passe au joueur suivant qui joue.
- Lancement à la main : case « Table de 6 » dans Nouvelle partie (à partir de 6 joueurs libres).
- Planification : case « Tables de 6 » (désactivée par défaut) ; les autres joueurs jouent à 4 (ou à 5)
  (10 → 4 + 6, 12 → 6 + 6, 14 → 4 + 4 + 6). Les équipes ne sont pas reformées d'un tour à l'autre tant que c'est possible.
- Score : donne par donne sur la feuille (l'équipe qui sort marque 0), ou score final de chaque équipe.
- Fin de partie (feuille) : en nombre de donnes, multiple de 3 le plus proche du réglage (chaque équipe sort
  autant de fois) ; en points, dès qu'une équipe atteint l'objectif.
- Classement : chaque joueur reçoit les points de son équipe ; seule l'équipe première marque une victoire
  (égalité en tête : pas de vainqueur).
- Un joueur qui part : le remplacer depuis Préparer → Joueurs. Les tables de 6 ne se jouent pas en ligne.

**Modifier une partie enregistrée** : bouton « Modifier » dans l'historique (organisateur). Partie individuelle :
joueurs et score ; table de 5 : joueurs (chacun reprend la place et les points de celui qu'il remplace, les
donnes se corrigent sur la feuille) ; en équipes et en tournoi : score seulement (les joueurs viennent des équipes).


**Un joueur part en cours de partie** (événement individuel, hors tournoi) : lien « Un joueur part en cours
de partie… » sur la feuille de points (ou sur la carte du match en saisie du score final). Au choix :
- **Remplacé** : un remplaçant (joueur existant ou nouveau nom) prend sa place et marque à partir de son
  arrivée ; la partie continue. Un nouveau venu prend aussi sa place dans les tours déjà planifiés.
- **Continuer à 4** (table de 5) : les 4 restants jouent en 2 contre 2 sans que personne ne passe.
- **Arrêter ici** : la partie se termine au score atteint et compte au classement (égalité : pas de vainqueur).

Chaque donne enregistre ses joueurs : celui qui part garde les points de son camp sur les donnes qu'il a
jouées, sans partie ni victoire ; la partie compte pour ceux qui la finissent. En saisie du score final, on
indique le score au moment du départ (son remplaçant marque le reste). Il est marqué « départ » dans la liste
des joueurs, n'est plus coché par défaut pour planifier, et les tours suivants pas encore commencés peuvent
être replanifiés sans lui. Les donnes jouées avant un départ ne s'annulent plus.

**Cumul de plusieurs événements** (accueil → « Cumul de plusieurs événements », `#cumul/<id>,<id>…`) : on coche
les événements, et chaque joueur voit ses parties, victoires et points additionnés (rang : victoires, puis
points ; moyenne de points par partie). L'adresse garde la sélection : « Partager le lien de ce cumul » (partage du téléphone ou copie) et
« QR code » la transmettent ; ouverte ailleurs, elle affiche directement le classement. La page s'imprime en PDF.

## Jeu en ligne (service `jeu`)

Belote coinchée à distance : chaque joueur joue sur son téléphone, le serveur distribue et arbitre, et chaque
donne s'enregistre automatiquement sur la feuille de points de l'application de score (classement, écran salle,
cumul et statistiques suivent). Deuxième service du même dépôt (`jeu/`), même image Docker.

- **Mise en route** : renseigner `JEU_DOMAIN` dans `.env` (DNS vers le même serveur), puis `docker compose up -d --build`.
  L'application de score affiche alors « 🌐 Jouer en ligne » dans l'onglet Parties (lien et QR code de l'événement)
  et sur chaque table de 4.
- **Qui êtes-vous ?** Chaque joueur ouvre le lien de l'événement et touche son nom : c'est **définitif sur ce
  téléphone** (cookie de l'appareil). Un joueur déjà pris ne peut pas être choisi par un autre téléphone. Seul
  l'organisateur (code `ADMIN_PIN`, le même) peut **dissocier** un téléphone, en bas de la page de l'événement.
  À savoir : navigation privée, données du navigateur effacées ou changement de téléphone font perdre
  l'association ; sur iPhone, installer l'application *avant* de s'identifier.
- **La table** : la première donne commence quand les 4 joueurs ont ouvert la table ; chacun ne reçoit que ses
  cartes. Un joueur déconnecté met la table en attente de son retour. Après chaque donne : « Donne suivante »
  quand les 4 sont prêts, ou automatiquement après 20 s. La partie s'arrête selon les réglages de l'événement.
  Tables de 4 seulement (pas de table de 5 en ligne).
- **Robots** : une place vide peut être confiée à un robot (« 🤖 Robot à sa place » par un joueur de la table,
  ou par l'organisateur avec le code), par exemple pour un joueur absent ou déconnecté, ou un joueur « Robot »
  ajouté exprès pour compléter une table. Un joueur peut aussi laisser un robot jouer pour lui le temps de
  s'absenter. Dès qu'il rouvre la table, le joueur reprend la main ; les résultats comptent pour lui.
  Le robot joue honnêtement : il ne voit que sa main et les cartes jouées. Trois **niveaux**, choisis en
  plaçant le robot et modifiables ensuite :
  - *Débutant* : enchères timides, joue souvent une carte permise au hasard ;
  - *Confirmé* : annonce selon la valeur de sa main, tire les atouts, charge quand son partenaire est maître,
    prend au moindre coût ;
  - *Expert* : retient qui ne peut plus fournir ou couper, imagine les mains adverses compatibles avec ce qu'il a
    vu et simule la fin de la donne pour chaque carte avant de choisir ; coinche et surcoinche plus volontiers.
- **Affichage plein écran**, sans défilement : barre (menu ☰, scores, plein écran ⛶), contrat, tapis, action
  (enchères, résultat) et main ; en paysage, tapis et main à gauche, le reste à droite. Robots, style des cartes,
  journal, mains de départ et retour à l'événement sont dans le menu ☰. Le bouton ⛶ masque la barre d'adresse
  (Android, ordinateur) et reste retenu ; sur iPhone, ajouter le jeu à l'écran d'accueil (Partager → « Sur
  l'écran d'accueil ») : il s'ouvre alors en plein écran, sur la dernière table ouverte. **Styles de cartes** au choix de chaque joueur (mémorisé sur le téléphone) :
  classique, 4 couleurs, grands index, ancien, sombre.

**Règles du jeu en ligne**
- Enchères de 80 à 160 (par 10) et capot ; atout pique, cœur, carreau, trèfle, **tout atout** ou **sans atout** ;
  coinche par un adversaire du dernier enchérisseur (fin des enchères), puis surcoinche possible par l'équipe
  du preneur. Quand les trois autres ont passé, la parole revient au dernier enchérisseur : il passe (le contrat
  est joué) ou monte sur sa propre enchère dans une **autre couleur** (ex. 80 cœur, puis 90 sans atout).
  Si tout le monde passe, le donneur suivant redistribue.
- Jeu de la carte : fournir ; à l'atout, monter si possible ; sans la couleur demandée, couper si le partenaire
  n'est pas maître, surcouper si possible, sinon pisser ; partenaire maître : libre. Tout atout : fournir et
  monter dans toutes les couleurs. Sans atout : fournir.
- Valeurs (152 points + 10 de der = 162 dans les trois cas) : atout V 20, 9 14, A 11, 10 10, R 4, D 3 ; couleur
  A 11, 10 10, R 4, D 3, V 2 ; tout atout V 14, 9 9, A 6, 10 5, R 3, D 1 ; sans atout A 19, 10 10, R 4, D 3, V 2.
- **Belote-rebelote** (roi et dame d'atout dans la même main, annoncés automatiquement en jouant) : seule annonce ;
  elle ne sert qu'à **atteindre le contrat** du preneur : 0 pour un contrat de 80, 10 à 90, 20 au-delà. En tout
  atout, chaque paire roi-dame compte ; pas de belote en sans atout.
- La donne est envoyée à la feuille de points avec le contrat fait ou chuté établi par ces règles ; les points
  marqués suivent les réglages de l'événement (enchère seule ou points faits, arrondi).

Lancer en local : `node server.js` (score, port 3000) et `SCORE_URL=http://127.0.0.1:3000 PORT=3001 node jeu/server.js`,
avec `JEU_URL=http://127.0.0.1:3001` pour l'application de score.
