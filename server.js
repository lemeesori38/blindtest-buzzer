// Blind Test Frère — serveur sans aucune dépendance (Node 18+)
// Lancer : node server.js   puis ouvrir http://localhost:3000
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const crypto = require('crypto');

const { Game } = require('./game');

const PORT = process.env.PORT || 3000;
const game = new Game({ emit: (name, data) => sendEvent(name, data) });

// ---------- Connexions temps réel (Server-Sent Events) ----------
const clients = new Set(); // {res, role, pid}  pid = jeton secret du téléphone, ou identifiant de l'écran

function broadcast() {
  const base = JSON.stringify(game.common()).slice(0, -1); // partie commune calculée une seule fois
  for (const c of clients) {
    const you = c.role === 'player' ? game.personal(c.pid) : null;
    try { c.res.write(`data: ${base},"you":${JSON.stringify(you)}}\n\n`); } catch (e) {}
  }
}
function sendEvent(name, data) {
  const msg = `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of clients) { try { c.res.write(msg); } catch (e) {} }
}

// Changements automatiques : fin du décompte, extrait suivant, maître absent
setInterval(() => { if (game.tick()) broadcast(); }, 50);
// Latences + battement de cœur, pour détecter une connexion morte
setInterval(() => {
  const pings = {};
  for (const p of game.players.values()) if (p.ping != null) pings[p.id] = p.ping;
  sendEvent('pings', pings);
}, 5000);

function handleAction(a) {
  const r = game.act(a);
  if (!r.error && !r.quiet) broadcast();
  else if (r.pos) sendEvent('pos', game.posState());
  return r;
}

// ---------- Serveur HTTP ----------
const PUBLIC = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
const ROUTES = { '/': 'index.html', '/ecran': 'ecran.html', '/maitre': 'joueur.html', '/joueur': 'joueur.html' };

// Fichiers chargés une fois en mémoire, compressés, avec empreinte (304 si inchangé)
const FILES = new Map();
for (const f of fs.readdirSync(PUBLIC)) {
  const data = fs.readFileSync(path.join(PUBLIC, f));
  FILES.set(f, { data, gz: zlib.gzipSync(data), etag: `W/"${crypto.createHash('sha1').update(data).digest('hex').slice(0, 16)}"`, type: TYPES[path.extname(f)] || 'application/octet-stream' });
}

const server = http.createServer((req, res) => {
  let url;
  // Une adresse mal formée (robots) ne doit pas faire tomber la partie
  try { url = new URL(req.url, 'http://x'); } catch (e) { res.writeHead(400); return res.end(); }

  if (url.pathname === '/ping') { // mesure de latence : réponse minuscule, aucun calcul
    const p = game.byToken(url.searchParams.get('pid'));
    const ms = Number(url.searchParams.get('ms'));
    if (p && ms >= 0 && ms < 60000) p.ping = Math.round(ms);
    res.writeHead(204, { 'Cache-Control': 'no-store' });
    return res.end();
  }

  if (url.pathname === '/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 1500\n\n');
    const client = { res, role: url.searchParams.get('role') === 'screen' ? 'screen' : 'player', pid: (url.searchParams.get('pid') || '').slice(0, 64) };
    const tv = client.role === 'screen';
    clients.add(client);
    if (tv) game.connectScreen(client.pid); else game.connect(client.pid);
    broadcast(); // envoie aussi l'état complet au nouveau venu
    req.on('close', () => {
      clients.delete(client);
      if (tv) game.disconnectScreen(client.pid); else game.disconnect(client.pid);
      broadcast();
    });
    return;
  }

  if (url.pathname === '/action' && req.method === 'POST') {
    let body = '';
    req.on('data', d => { body += d; if (body.length > 10000) req.destroy(); });
    req.on('end', () => {
      let result;
      try { result = handleAction(JSON.parse(body)); } catch (e) { console.error(e); result = { error: 'Requête invalide' }; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    });
    return;
  }

  const f = FILES.get(ROUTES[url.pathname] || url.pathname.slice(1));
  if (!f) { res.writeHead(404); return res.end('Introuvable'); }
  const head = { 'Content-Type': f.type, 'Cache-Control': 'no-cache', 'ETag': f.etag, 'Vary': 'Accept-Encoding' };
  if (req.headers['if-none-match'] === f.etag) { res.writeHead(304, head); return res.end(); }
  const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  if (gz) head['Content-Encoding'] = 'gzip';
  res.writeHead(200, head);
  res.end(gz ? f.gz : f.data);
});

// Garde les connexions ouvertes plus longtemps que le proxy de l'hébergeur (évite des erreurs 502)
server.keepAliveTimeout = 120000;
server.headersTimeout = 125000;

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n🎵 Blind Test Frère lancé sur le port ${PORT}`);
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) for (const n of list || [])
    if (n.family === 'IPv4' && !n.internal) console.log(`   Sur le Wi-Fi : http://${n.address}:${PORT}`);
  console.log(`   Sur ce PC   : http://localhost:${PORT}\n`);
});
