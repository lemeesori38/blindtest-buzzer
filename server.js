// Blind Test Buzzer — serveur sans aucune dépendance (Node 18+)
// Lancer : node server.js   puis ouvrir http://localhost:3000
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
// Réglables par le maître du jeu (valeurs par défaut)
const settings = { answerMs: 13000, cooldownMs: 40000, mode: 1, teams: 0, assign: 'master', teamNames: ['Rouge', 'Bleue', 'Verte', 'Jaune'] };
// teams : 0 = chacun pour soi, 2 à 4 = nombre d'équipes ; assign : master | choose | random
const TEAM_COLORS = ['#ff4d5e', '#4d9dff', '#2fd18b', '#ffc94d']; // mode 1 = une réponse, 2 = titre + artiste
const PARTS = () => settings.mode === 2 ? ['title', 'artist'] : ['one'];
const REVEAL_STEP_MS = 3000; // délai entre chaque rang lors du classement

// ---------- État du jeu ----------
let game;
function newGame() {
  game = {
    phase: 'lobby',          // lobby | waiting | open | answering | ended
    players: Object.create(null), // id -> {id,name,score,cooldownUntil,lastSeen}
    buzz: null,              // {id,name,at,until} pendant la phase answering
    pending: null,           // dernier buzz pas encore jugé {id,name}
    video: null,             // {id,start,nonce}
    pos: null,               // position de lecture envoyée par l'écran {t,playing,dur,nonce,at}
    playing: false,
    revealStart: null,
    ranking: null,
    frozen: false,           // buzzers bloqués + pause (pénalités et décompte gelés)
    pausedAt: null,
    history: [],             // buzzeurs de l'extrait en cours, dans l'ordre {id,name,wrong}
    found: {},               // parties trouvées sur cet extrait : { one|title|artist: nom }
    teamScores: [0, 0, 0, 0],
    teamRanking: null,
    mvp: null,
  };
}
newGame();
let answerTimer = null;

// ---------- Connexions temps réel (Server-Sent Events) ----------
const clients = new Set(); // {res, role, pid}

// État commun à tous les écrans : calculé une seule fois par diffusion
function commonState() {
  const now = Date.now();
  const online = new Set([...clients].map(c => c.pid));
  const players = Object.values(game.players).map(p => ({
    id: p.id,
    name: p.name,
    connected: online.has(p.id),
    ping: p.ping == null ? null : p.ping,
    cooldownUntil: p.cooldownUntil,
    team: p.team,
  }));
  return {
    serverNow: now,
    phase: game.phase,
    players,
    buzz: game.buzz,
    pending: game.pending,
    video: game.video,
    playing: game.playing,
    pos: game.pos,
    revealStart: game.revealStart,
    revealStep: REVEAL_STEP_MS,
    frozen: game.frozen,
    pausedAt: game.pausedAt,
    history: game.history,
    found: game.found,
    remaining: PARTS().filter(k => !game.found[k]),
    settings: { answer: settings.answerMs / 1000, cooldown: settings.cooldownMs / 1000, mode: settings.mode, teams: settings.teams, assign: settings.assign },
    teams: teamList(),
    teamRanking: game.phase === 'ended' ? game.teamRanking : null,
    mvp: game.phase === 'ended' ? game.mvp : null,
    // Les points restent cachés jusqu'à la fin de la partie
    ranking: game.phase === 'ended' ? game.ranking : null,
  };
}
function personal(client) {
  return JSON.stringify(client.pid && game.players[client.pid] ? { id: client.pid, name: game.players[client.pid].name } : null);
}
const stateMessage = (base, client) => `data: ${base.slice(0, -1)},"you":${personal(client)}}\n\n`;

function broadcast() {
  const base = JSON.stringify(commonState());
  for (const c of clients) {
    try { c.res.write(stateMessage(base, c)); } catch (e) {}
  }
}

function sendEvent(name, data, role) {
  for (const c of clients) {
    if (role && c.role !== role) continue;
    try { c.res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`); } catch (e) {}
  }
}

// Toutes les 5 s : latences des joueurs (quelques octets). Sert aussi de battement
// de cœur, pour que les téléphones détectent une connexion morte.
setInterval(() => {
  const pings = {};
  for (const p of Object.values(game.players)) if (p.ping != null) pings[p.id] = p.ping;
  sendEvent('pings', pings);
}, 5000);

// ---------- Équipes ----------
function teamList() {
  return Array.from({ length: settings.teams }, (_, i) => ({ id: i, name: settings.teamNames[i], color: TEAM_COLORS[i] }));
}
const inTeams = () => settings.teams > 0;
// Joueurs concernés par une pénalité : le joueur seul, ou toute son équipe
function mates(p) {
  if (!inTeams() || p.team == null) return [p];
  return Object.values(game.players).filter(x => x.team === p.team);
}
function smallestTeam() {
  const n = Array(settings.teams).fill(0);
  for (const p of Object.values(game.players)) if (p.team != null && p.team < settings.teams) n[p.team]++;
  const min = Math.min(...n);
  const c = n.map((v, i) => v === min ? i : -1).filter(i => i >= 0);
  return c[Math.floor(Math.random() * c.length)];
}
function shuffleTeams() {
  const ps = Object.values(game.players);
  for (let i = ps.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [ps[i], ps[j]] = [ps[j], ps[i]]; }
  ps.forEach((p, i) => { p.team = i % settings.teams; });
}

// ---------- Logique ----------
function clearAnswerTimer() { if (answerTimer) { clearTimeout(answerTimer); answerTimer = null; } }

function startAnswerTimer(ms) {
  clearAnswerTimer();
  answerTimer = setTimeout(() => {
    answerTimer = null;
    if (game.phase === 'answering' && !game.frozen) {
      // Fin des 13 s : la vidéo reprend et les autres peuvent buzzer
      game.phase = 'open';
      game.buzz = null;
      game.playing = true;
      broadcast();
    }
  }, Math.max(0, ms));
}

function unfreeze(now) {
  if (!game.frozen) return;
  const delta = now - game.pausedAt;
  // Les pénalités reprennent où elles en étaient
  for (const p of Object.values(game.players))
    if (p.cooldownUntil > game.pausedAt) p.cooldownUntil += delta;
  if (game.phase === 'answering' && game.buzz) {
    game.buzz.until += delta;
    startAnswerTimer(game.buzz.until - now);
  }
  game.frozen = false;
  game.pausedAt = null;
}

// Donne les points pour les parties trouvées (1 point par partie)
function award(id, parts, now) {
  const p = game.players[id];
  if (!p) return { error: 'Joueur inconnu' };
  const left = PARTS().filter(k => !game.found[k]);
  if (!left.length) return { error: 'Tous les points de cet extrait sont déjà donnés' };
  parts = (parts && parts.length ? parts : left).filter(k => left.includes(k));
  if (!parts.length) return { error: 'Déjà trouvé' };
  for (const k of parts) game.found[k] = p.name;
  p.score += parts.length;
  if (inTeams() && p.team != null) game.teamScores[p.team] += parts.length;
  const done = PARTS().every(k => game.found[k]);
  const answering = game.phase === 'answering' && game.buzz;
  if (done) {
    // Tout est trouvé : pas de pénalité, vidéo qui continue, buzzers fermés
    unfreeze(now);
    for (const m of mates(p)) m.cooldownUntil = 0;
    clearAnswerTimer();
    game.pending = null; game.buzz = null;
    game.phase = 'waiting';
    game.playing = true;
  } else if (!answering || game.buzz.id === id) {
    // Une partie reste à trouver : le joueur garde sa pénalité, les autres peuvent buzzer
    if (game.pending && game.pending.id === id) game.pending = null;
    unfreeze(now);
    clearAnswerTimer();
    game.buzz = null;
    game.phase = 'open';
    game.playing = true;
  }
  sendEvent('verdict', { ok: true, partial: !done, id: p.id, name: p.name, pts: parts.length, parts, team: inTeams() ? p.team : null });
  broadcast();
  return { ok: true };
}

function parseYouTube(url) {
  if (!url) return null;
  url = url.trim();
  let id = null, start = 0;
  if (/^[\w-]{11}$/.test(url)) id = url;
  const m = url.match(/(?:v=|youtu\.be\/|shorts\/|embed\/|live\/)([\w-]{11})/);
  if (m) id = m[1];
  const t = url.match(/[?&](?:t|start)=(\d+)/);
  if (t) start = parseInt(t[1], 10);
  return id ? { id, start } : null;
}

function handleAction(a) {
  const now = Date.now();
  switch (a.type) {
    case 'join': {
      let name = String(a.name || '').trim().slice(0, 20);
      if (!name || !a.pid) return { error: 'Pseudo manquant' };
      // Deux joueurs avec le même pseudo : « Marc » puis « Marc 2 »
      const taken = n => Object.values(game.players).some(x => x.id !== a.pid && x.name.toLowerCase() === n.toLowerCase());
      if (taken(name)) { const base = name.slice(0, 17); let i = 2; while (taken(`${base} ${i}`)) i++; name = `${base} ${i}`; }
      const p = game.players[a.pid];
      if (p) p.name = name;
      else {
        game.players[a.pid] = { id: a.pid, name, score: 0, cooldownUntil: 0, team: null };
        if (inTeams() && settings.assign === 'random') game.players[a.pid].team = smallestTeam();
      }
      break;
    }
    case 'buzz': {
      const p = game.players[a.pid];
      if (!p) return { error: 'Joueur inconnu' };
      if (game.frozen) return { error: 'Buzzers bloqués' };
      if (game.phase !== 'open') return { error: 'Buzzers fermés' };
      if (now < p.cooldownUntil) return { error: 'Temps mort' };
      if (inTeams() && p.team == null) return { error: 'Tu n\'as pas encore d\'équipe' };
      // Premier arrivé = premier servi : on bascule tout de suite en phase réponse
      game.phase = 'answering';
      game.playing = false;
      game.buzz = { id: p.id, name: p.name, team: inTeams() ? p.team : null, at: now, until: now + settings.answerMs };
      game.pending = { id: p.id, name: p.name };
      for (const m of mates(p)) m.cooldownUntil = now + settings.cooldownMs; // pénalité pour toute l'équipe
      startAnswerTimer(settings.answerMs);
      if (!game.history.some(h => h.id === p.id)) game.history.push({ id: p.id, name: p.name, team: inTeams() ? p.team : null, wrong: false });
      sendEvent('buzz', { id: p.id, name: p.name });
      break;
    }
    case 'valid': {
      if (!game.pending) return { error: 'Aucune réponse à valider' };
      return award(game.pending.id, a.parts, now);
    }
    case 'stop': { // fin du décompte sans juger : pénalité gardée, les autres peuvent buzzer
      if (game.phase !== 'answering') return { error: 'Personne ne répond' };
      unfreeze(now);
      clearAnswerTimer();
      game.phase = 'open';
      game.buzz = null;
      game.playing = true;
      break;
    }
    case 'teams': { // chacun pour soi (0) ou 2 à 4 équipes + mode de constitution
      const n = Number(a.count);
      const count = [0, 2, 3, 4].includes(n) ? n : settings.teams;
      const assign = ['master', 'choose', 'random'].includes(a.assign) ? a.assign : settings.assign;
      const changed = count !== settings.teams || assign !== settings.assign;
      settings.teams = count; settings.assign = assign;
      for (const p of Object.values(game.players)) if (p.team != null && p.team >= count) p.team = null;
      if (changed && count && assign === 'random') shuffleTeams();
      break;
    }
    case 'shuffle': if (!inTeams()) return { error: 'Pas d\'équipes' }; shuffleTeams(); break;
    case 'setTeam': { // le maître place un joueur, ou un joueur choisit son équipe
      const p = game.players[a.id || a.pid];
      if (!p) return { error: 'Joueur inconnu' };
      if (!a.master && settings.assign !== 'choose') return { error: 'C\'est le maître du jeu qui fait les équipes' };
      const t = a.team === null || a.team === '' ? null : Number(a.team);
      if (t !== null && !(t >= 0 && t < settings.teams)) return { error: 'Équipe inconnue' };
      p.team = t; // les points déjà gagnés restent à l'ancienne équipe
      break;
    }
    case 'teamName': {
      const t = Number(a.team), name = String(a.name || '').trim().slice(0, 16);
      if (!(t >= 0 && t < 4) || !name) return { error: 'Nom invalide' };
      settings.teamNames[t] = name;
      break;
    }
    case 'mode': {
      const m = Number(a.mode) === 2 ? 2 : 1;
      if (m !== settings.mode) { settings.mode = m; game.found = {}; }
      break;
    }
    case 'award': { // valider le point après coup, depuis la liste des buzzeurs
      if (!game.history.some(h => h.id === a.id)) return { error: 'Ce joueur n\'a pas buzzé sur cet extrait' };
      return award(a.id, a.parts, now);
    }
    case 'settings': {
      const ans = Math.round(Number(a.answer)), cd = Math.round(Number(a.cooldown));
      if (!(ans >= 3 && ans <= 120)) return { error: 'Temps de réponse : entre 3 et 120 s' };
      if (!(cd >= 0 && cd <= 300)) return { error: 'Pénalité : entre 0 et 300 s' };
      settings.answerMs = ans * 1000; settings.cooldownMs = cd * 1000;
      break;
    }
    case 'wrong': {
      if (!game.pending) return { error: 'Aucune réponse à refuser' };
      { const h = game.history.find(x => x.id === game.pending.id); if (h) h.wrong = true; }
      unfreeze(now);
      clearAnswerTimer();
      game.pending = null;
      game.buzz = null;
      game.phase = 'open';
      game.playing = true;
      sendEvent('verdict', { ok: false });
      break;
    }
    case 'next': { // nouvel extrait : buzzers ouverts, toutes les pénalités effacées
      clearAnswerTimer();
      game.frozen = false; game.pausedAt = null;
      for (const p of Object.values(game.players)) p.cooldownUntil = 0;
      game.history = []; game.found = {};
      game.buzz = null;
      game.pending = null;
      game.phase = 'open';
      game.playing = true;
      break;
    }
    case 'freeze': { // bloquer-pause / débloquer-lecture (bouton bascule)
      if (game.phase === 'ended') break;
      if (!game.frozen) {
        game.frozen = true;
        game.pausedAt = now;
        game.playing = false;
        clearAnswerTimer();
      } else {
        unfreeze(now);
        game.playing = game.phase !== 'answering' && game.phase !== 'lobby';
      }
      break;
    }
    case 'seek': { // avancer / reculer dans la vidéo (sur l'écran)
      const d = Math.max(-600, Math.min(600, Number(a.delta) || 0));
      sendEvent('seek', { delta: d });
      return { ok: true };
    }
    case 'pos': { // position de la vidéo sur la télé, pour l'aperçu en avance du maître
      if (!game.video || a.nonce !== game.video.nonce || !(a.t >= 0)) return { ok: true };
      game.pos = { t: Number(a.t), playing: !!a.playing, dur: Number(a.dur) || 0, nonce: a.nonce, at: now };
      sendEvent('pos', game.pos, 'master');
      return { ok: true };
    }
    case 'video': {
      const v = parseYouTube(a.url);
      if (!v) return { error: 'Lien YouTube non reconnu' };
      game.video = { ...v, nonce: now };
      game.pos = null;
      game.playing = false;
      break;
    }
    case 'kick': {
      delete game.players[a.id];
      game.history = game.history.filter(h => h.id !== a.id);
      if (game.pending && game.pending.id === a.id) game.pending = null;
      if (game.buzz && game.buzz.id === a.id) { // il était en train de répondre : on rend la main aux autres
        unfreeze(now);
        clearAnswerTimer();
        game.buzz = null; game.phase = 'open'; game.playing = true;
      }
      break;
    }
    case 'end': {
      clearAnswerTimer();
      game.buzz = null;
      game.pending = null;
      game.playing = false;
      game.phase = 'ended';
      game.frozen = false; game.pausedAt = null;
      // Classement du dernier au premier (rang avec gestion des ex-aequo)
      const sorted = Object.values(game.players).sort((x, y) => y.score - x.score);
      let rank = 0, prev = null;
      const ranked = sorted.map((p, i) => {
        if (p.score !== prev) { rank++; prev = p.score; } // ex-aequo : même rang, sans sauter de numéro
        return { name: p.name, score: p.score, rank };
      });
      game.ranking = ranked.reverse();
      if (inTeams()) {
        const ts = teamList().map(t => ({ ...t, score: game.teamScores[t.id], members: Object.values(game.players).filter(p => p.team === t.id).map(p => p.name) }))
          .sort((x, y) => y.score - x.score);
        let r = 0, pv = null;
        ts.forEach(t => { if (t.score !== pv) { r++; pv = t.score; } t.rank = r; });
        game.teamRanking = ts.reverse();
        const best = Math.max(0, ...Object.values(game.players).map(p => p.score));
        game.mvp = best > 0 ? { score: best, names: Object.values(game.players).filter(p => p.score === best).map(p => p.name) } : null;
      } else { game.teamRanking = null; game.mvp = null; }
      game.revealStart = now + 1500;
      break;
    }
    case 'reset': { // nouvelle partie avec les mêmes joueurs
      clearAnswerTimer();
      const keep = game.players;
      const video = game.video;
      newGame();
      for (const p of Object.values(keep)) game.players[p.id] = { ...p, score: 0, cooldownUntil: 0 };
      game.video = video;
      break;
    }
    case 'wipe': clearAnswerTimer(); newGame(); break;
    default: return { error: 'Action inconnue' };
  }
  broadcast();
  return { ok: true };
}

// ---------- Serveur HTTP ----------
const PUBLIC = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
const ROUTES = { '/': 'index.html', '/ecran': 'ecran.html', '/maitre': 'maitre.html', '/joueur': 'joueur.html' };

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
    const p = game.players[url.searchParams.get('pid')];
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
    const client = { res, role: url.searchParams.get('role'), pid: url.searchParams.get('pid') };
    clients.add(client);
    broadcast(); // envoie aussi l'état au nouveau venu
    req.on('close', () => {
      clients.delete(client);
      const p = game.players[client.pid];
      if (p && ![...clients].some(c => c.pid === client.pid)) p.ping = null;
      broadcast();
    });
    return;
  }

  if (url.pathname === '/action' && req.method === 'POST') {
    let body = '';
    req.on('data', d => { body += d; if (body.length > 10000) req.destroy(); });
    req.on('end', () => {
      let result;
      try { result = handleAction(JSON.parse(body)); } catch (e) { result = { error: 'Requête invalide' }; }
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
  console.log(`\n🎵 Blind Test Buzzer lancé sur le port ${PORT}`);
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) for (const n of list || [])
    if (n.family === 'IPv4' && !n.internal) console.log(`   Sur le Wi-Fi : http://${n.address}:${PORT}`);
  console.log(`   Sur ce PC   : http://localhost:${PORT}\n`);
});
