// Service worker minimal : rend le jeu installable (écran d'accueil, plein écran).
// Aucun cache : seules les ouvertures de page passent par ici, directement vers le réseau
// (les flux temps réel et l'API ne sont pas interceptés).
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  if (e.request.mode === 'navigate') e.respondWith(fetch(e.request));
});
