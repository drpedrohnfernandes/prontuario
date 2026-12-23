// Guarda os arquivos do app para abrir sem internet. Nenhum dado de paciente passa por aqui.
const CACHE = 'prontuario-v1.41.0';
const ARQS = ['./', './index.html', './lme-fundo.js', './manifest.webmanifest', './icon-180.png', './icon-192.png', './icon-512.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(ARQS))); self.skipWaiting(); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k))))); self.clients.claim(); });
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method === 'GET' && /fonts\.(googleapis|gstatic)\.com$/.test(url.hostname)) { // fontes: guarda para funcionar sem internet
    e.respondWith(caches.match(e.request).then(c => c || fetch(e.request).then(r => { const k = r.clone(); caches.open(CACHE).then(x => x.put(e.request, k)); return r; })));
    return;
  }
  if (e.request.method !== 'GET' || url.origin !== location.origin) return; // Google e outros: direto pela internet
  // Rede primeiro (pega atualizações), cache se estiver sem internet
  e.respondWith(fetch(e.request).then(r => { const c = r.clone(); caches.open(CACHE).then(k => k.put(e.request, c)); return r; }).catch(() => caches.match(e.request).then(r => r || caches.match('./index.html'))));
});

// 1.36.0: notificações do app do consultório (Web Push). O conteúdo chega cifrado, montado pelo app: primeiro nome do
// paciente, local, dia e hora (e o valor, no pagamento). Nada daqui é guardado. Tocar abre a Agenda do app no dia.
const ntTexto = (v, n) => typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n) : '';
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (x) { d = {}; }
  const tag = ntTexto(d.tag, 80);
  e.waitUntil(self.registration.showNotification(ntTexto(d.titulo, 80) || 'App do consultório', {
    body: ntTexto(d.corpo, 200), icon: './icon-192.png', badge: './icon-192.png', lang: 'pt-BR',
    ...(tag ? {tag, renotify: true} : {}),
    data: {reserva: ntTexto(d.reserva, 64), dia: ntTexto(d.dia, 10)},
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const dados = e.notification.data || {};
  const dia = /^\d{4}-\d{2}-\d{2}$/.test(dados.dia || '') ? dados.dia : '';
  const reserva = /^[A-Za-z0-9_-]{1,64}$/.test(dados.reserva || '') ? dados.reserva : '';
  const alvo = new URL('./', self.registration.scope);
  if (dia) { alvo.searchParams.set('agenda', dia); if (reserva) alvo.searchParams.set('r', reserva); }
  e.waitUntil((async () => {
    const janelas = await self.clients.matchAll({type: 'window', includeUncontrolled: true});
    const aberta = janelas.find(c => c.url.startsWith(self.registration.scope));
    if (aberta) {
      try { await aberta.focus(); } catch (x) {}
      if (dia) aberta.postMessage({tipo: 'principal-abrir-agenda', dia, reserva});
      return;
    }
    await self.clients.openWindow(alvo.href);
  })());
});
