// KAI — service worker: deja la app disponible sin conexión.
const CACHE = 'kai-v28';
const JOBS = 'kai-jobs'; // respuestas de Claude terminadas en segundo plano
const FILES = ['./', './index.html', './manifest.webmanifest', './icon-192.png', './icon-512.png', './lib/xlsx.bundle.js', './lib/pptxgen.bundle.js'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE && k !== JOBS).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method === 'POST' && url.origin === location.origin && url.pathname.endsWith('/__claude')){ e.respondWith(relayClaude(e, url)); return; }
  if (e.request.method !== 'GET' || url.origin !== location.origin) return; // la API de Claude va directo a la red
  // Red primero (para recibir actualizaciones), caché si no hay conexión
  e.respondWith(
    fetch(e.request).then(r => {
      const copy = r.clone();
      caches.open(CACHE).then(c => c.put(e.request, copy));
      return r;
    }).catch(() => caches.match(e.request).then(r => r || caches.match('./index.html')))
  );
});

// Notificaciones del servidor de KAI (llegan aunque la app esté cerrada)
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch(_){ d = {title:'KAI', body:e.data ? e.data.text() : ''}; }
  e.waitUntil(self.registration.showNotification(d.title || 'KAI', {
    body:d.body || '', icon:'icon-192.png', badge:'icon-192.png', tag:d.tag || undefined, renotify:!!d.tag,
    data:{url:d.url || './'}, vibrate:[120, 60, 120]
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || './', self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({type:'window', includeUncontrolled:true}).then(list => {
    for (const c of list){ if (c.url.startsWith(self.registration.scope)){ c.postMessage({tipo:'abrir', url}); return c.focus(); } }
    return self.clients.openWindow(url);
  }));
});

/* ---------- Trabajo en segundo plano ----------
   KAI le pide a Claude a través del service worker. Aunque el celular congele o cierre la app,
   el service worker termina de recibir la respuesta, la guarda y avisa con una notificación.
   Al volver, KAI la retoma desde donde quedó. */
async function relayClaude(e, url){
  const job = url.searchParams.get('job') || '', step = url.searchParams.get('step') || '0';
  const h = e.request.headers, body = await e.request.text();
  let up;
  try {
    up = await fetch('https://api.anthropic.com/v1/messages', {method:'POST', body, headers:{
      'content-type':'application/json', 'x-api-key':h.get('x-api-key') || '', 'anthropic-version':h.get('anthropic-version') || '2023-06-01', 'anthropic-dangerous-direct-browser-access':'true'}});
  } catch(_){ return new Response('{"error":{"message":"Sin conexión"}}', {status:599, headers:{'content-type':'application/json'}}); }
  if (!up.ok || !up.body || !job) return up;
  const [toPage, toCache] = up.body.tee();
  e.waitUntil(guardarJob(toCache, job, step, (up.headers.get('content-type') || '').includes('event-stream')));
  return new Response(toPage, {status:up.status, headers:{'content-type':up.headers.get('content-type') || 'text/event-stream'}});
}
async function guardarJob(stream, job, step, sse){
  const reader = stream.getReader(), dec = new TextDecoder(); let txt = '';
  try { for (;;){ const {value, done} = await reader.read(); if (done) break; txt += dec.decode(value, {stream:true}); } }
  catch(_){ return; } // se cortó la red: KAI volverá a pedirlo
  const c = await caches.open(JOBS);
  await c.put(`./__job/${job}/${step}`, new Response(txt, {headers:{'content-type':sse ? 'text/event-stream' : 'application/json', 'x-fecha':String(Date.now())}}));
  // limpieza: respuestas de más de 1 día
  for (const k of await c.keys()){ const r = await c.match(k); if (Date.now() - +(r.headers.get('x-fecha') || 0) > 864e5) await c.delete(k); }
  const vis = (await self.clients.matchAll({type:'window'})).some(x => x.visibilityState === 'visible');
  if (vis || Notification.permission !== 'granted') return;
  const {texto, stop} = leerSSE(txt, sse);
  const final = stop !== 'tool_use' && stop !== 'pause_turn';
  await self.registration.showNotification('KAI', {
    body:final ? (texto || 'Terminé tu solicitud.').replace(/[#*_`>|]/g, '').replace(/\s+/g, ' ').trim().slice(0, 220) : 'Sigo con tu solicitud: toca para que la termine.',
    icon:'icon-192.png', badge:'icon-192.png', tag:'kai-trabajo', renotify:true, data:{url:'./'}, vibrate:[80, 40, 80]
  });
}
function leerSSE(txt, sse){
  if (!sse){ try { const j = JSON.parse(txt); return {texto:(j.content || []).filter(c => c.type === 'text').map(c => c.text).join(' '), stop:j.stop_reason}; } catch(_){ return {texto:'', stop:null}; } }
  let texto = '', stop = null;
  for (const ch of txt.split('\n\n')){
    const l = ch.split('\n').find(x => x.startsWith('data:')); if (!l) continue;
    try { const d = JSON.parse(l.slice(5).trim()); if (d.type === 'content_block_delta' && d.delta.type === 'text_delta') texto += d.delta.text; else if (d.type === 'message_delta') stop = d.delta.stop_reason; } catch(_){}
  }
  return {texto, stop};
}
