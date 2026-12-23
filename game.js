// Moteur du jeu : tout l'état et toutes les décisions. Aucun réseau ni minuterie ici :
// l'heure est fournie par `clock`, et `tick()` est appelé régulièrement par le serveur.
// Les règles (extraits, bonus, recalage…) sont décrites dans le README.
const TEAM_COLORS = ['#ff4d5e', '#4d9dff', '#2fd18b', '#ffc94d'];
const REVEAL_STEP_MS = 3000;
const AWAY_GRACE_MS = 4000;      // coupure tolérée du téléphone du maître avant la pause
const RELEASE_AFTER_MS = 30000;  // la télé peut libérer le rôle après cette absence
const WINNER_BUFFER_MS = 1000;   // boutons du gagnant cachés après la réponse du maître
const LATE_WINNER_MS = 2000;     // choix du gagnant parti juste avant le changement d'extrait
const MIN_SAMPLE_S = 3;          // deux appuis plus proches que ça = double appui
const MAX_EXTRAPOLATE_MS = 5000; // sans nouvelles de la télé, le temps de la vidéo s'arrête

function parseYouTube(url) {
  url = String(url || '').trim();
  let id = null, start = 0;
  if (/^[\w-]{11}$/.test(url)) id = url;
  const m = url.match(/(?:v=|youtu\.be\/|shorts\/|embed\/|live\/)([\w-]{11})/);
  if (m) id = m[1];
  const t = url.match(/[?&](?:t|start)=(\d+)/);
  if (t) start = parseInt(t[1], 10);
  return id ? { id, start } : null;
}

// ---------- Calibration : durée d'un extrait déduite des appuis sur « Nouveau » ----------
// Un segment = suite de temps continue (sans saut ni bonus) : a = premier repère, b = dernier.
class Calibration {
  constructor() { this.segs = []; this.lost = false; }
  get seg() { return this.segs[this.segs.length - 1] || null; }
  restart(idx, t) { this.segs = this.segs.filter(s => s.b); this.segs.push({ a: { idx, t }, b: null }); this.lost = false; }
  mark(idx, t) {
    const s = this.seg;
    if (!s) return this.restart(idx, t);
    if (idx === s.a.idx) s.a.t = t; else s.b = { idx, t };
  }
  // Temps total entre repères / nombre d'extraits entre repères : pas d'arrondis cumulés
  get duration() {
    let t = 0, n = 0;
    for (const s of this.segs) if (s.b) { t += s.b.t - s.a.t; n += s.b.idx - s.a.idx; }
    return n ? t / n : null;
  }
  boundary(idx) {
    const s = this.seg, d = this.duration;
    if (!s || !d || this.lost) return null;
    const ref = s.b || s.a;
    return ref.t + (idx - ref.idx) * d;
  }
}

class Game {
  constructor({ clock = Date.now, random = Math.random, emit = () => {} } = {}) {
    this.clock = clock; this.random = random; this.emit = emit;
    this.nextId = 1; this.nonce = 0; this.pauseMsg = 0;
    this.settings = { answer: 13, good: 1, bad: 0, teams: 0, assign: 'manual', perTeam: false, teamNames: ['Rouge', 'Bleue', 'Verte', 'Jaune'] };
    this.screens = new Map(); // sid -> nombre de connexions
    this.screen = null; this.tv = { ready: false, error: false };
    this.online = new Map(); // jeton secret -> nombre de connexions
    this.wipe();
  }

  wipe() {
    this.players = new Map(); // id public -> joueur
    this.tokens = new Map();  // jeton secret du téléphone -> id public
    this.master = null; this.masterLostAt = null;
    this.video = null; this.played = 0;
    this.toSetup();
  }
  toSetup() {
    this.phase = 'setup'; // setup | play | ended
    this.rounds = []; this.cal = new Calibration(); this.armed = false;
    this.answer = null;   // { id, name, team, left, from } : from = null quand le décompte est gelé
    this.hideUntil = 0; this.settingsOpen = false; this.tvPause = false; this.away = false;
    this.playing = false; this.pos = null; this.endedAt = null; this.rev = 0;
  }

  // ---------- Joueurs ----------
  byToken(tok) { return this.players.get(this.tokens.get(tok)); }
  isOnline(p) { return this.online.has(p.token); }
  get round() { return this.rounds[this.rounds.length - 1] || null; }
  get teamMode() { return this.settings.teams > 0; }
  teamList() { return Array.from({ length: this.settings.teams }, (_, i) => ({ id: i, name: this.settings.teamNames[i], color: TEAM_COLORS[i] })); }

  connect(tok) { this.online.set(tok, (this.online.get(tok) || 0) + 1); this.presence(); }
  disconnect(tok) {
    const n = (this.online.get(tok) || 0) - 1;
    if (n > 0) this.online.set(tok, n); else { this.online.delete(tok); const p = this.byToken(tok); if (p) p.ping = null; }
    this.presence();
  }
  connectScreen(sid) { this.screens.set(sid, (this.screens.get(sid) || 0) + 1); }
  disconnectScreen(sid) {
    const n = (this.screens.get(sid) || 0) - 1;
    if (n > 0) this.screens.set(sid, n); else { this.screens.delete(sid); if (this.screen === sid) this.tv.ready = false; }
  }
  // Suit la présence du maître ; la pause n'arrive qu'après un court délai (voir tick)
  presence() {
    const m = this.players.get(this.master);
    if (m && this.isOnline(m)) { this.masterLostAt = null; this.away = false; }
    else if (this.masterLostAt === null) this.masterLostAt = this.clock();
    this.refresh();
  }
  setMaster(id) { this.master = id; this.masterLostAt = null; this.presence(); }

  shuffle() {
    const ps = [...this.players.values()];
    for (let i = ps.length - 1; i > 0; i--) { const j = Math.floor(this.random() * (i + 1)); [ps[i], ps[j]] = [ps[j], ps[i]]; }
    ps.forEach((p, i) => { p.team = i % this.settings.teams; });
  }
  smallestTeam() {
    const n = Array(this.settings.teams).fill(0);
    for (const p of this.players.values()) if (p.team != null) n[p.team]++;
    return n.indexOf(Math.min(...n));
  }

  // ---------- Temps de la vidéo et pauses ----------
  videoTime() {
    if (!this.pos) return this.video ? this.video.start : 0;
    const run = this.playing && this.pos.playing;
    return this.pos.t + (run ? Math.min(this.clock() - this.pos.at, MAX_EXTRAPOLATE_MS) / 1000 : 0);
  }
  get pauseReason() {
    return this.phase !== 'play' ? null : this.away ? 'away' : this.settingsOpen ? 'settings' : this.tvPause ? 'tv' : null;
  }
  answerLeft() { const a = this.answer; return a ? Math.max(0, a.left - (a.from === null ? 0 : this.clock() - a.from)) : 0; }
  // À appeler après chaque changement : gèle ou relance ensemble la vidéo et le décompte
  refresh() {
    const now = this.clock(), stop = this.phase !== 'play' || !!this.pauseReason;
    const a = this.answer;
    if (a) {
      if (stop && a.from !== null) { a.left = this.answerLeft(); a.from = null; }
      if (!stop && a.from === null) a.from = now;
    }
    const playing = !stop && !a;
    if (this.playing && !playing && this.pos) this.pos = { ...this.pos, t: this.videoTime(), at: now, playing: false };
    this.playing = playing;
  }

  // ---------- Extraits ----------
  advance(kind, start) {
    const now = this.clock(), prev = this.round;
    if (prev) prev.closedAt = now;
    this.armed = false; this.hideUntil = 0;
    this.rounds.push({ n: this.rounds.length + 1, kind, start, bonusAt: kind === 'bonus' ? start : null, buzz: [], win: null, log: [], good: this.settings.good, bad: this.settings.bad, closedAt: null });
  }
  // Vrai si un appui maintenant corrige le début de l'extrait en cours (sinon : extrait suivant)
  corrects(t) {
    const r = this.round, d = this.cal.duration;
    return !!r && r.kind === 'normal' && !this.cal.lost && t - r.start < (d ? d / 2 : MIN_SAMPLE_S);
  }
  pressNew() {
    if (!this.playing) return { error: 'Attends que la vidéo reprenne' };
    const t = this.videoTime(), r = this.round;
    if (r && r.kind === 'bonus') return { error: 'Bonus en cours : appuie sur Bonus pour le terminer' };
    if (this.corrects(t)) { r.start = t; this.cal.mark(r.n, t); return; }
    const restart = !r || this.cal.lost;
    this.advance(this.armed ? 'bonus' : 'normal', t);
    if (restart) this.cal.restart(this.round.n, t); else this.cal.mark(this.round.n, t);
  }
  pressBonus() {
    if (!this.playing) return { error: 'Attends que la vidéo reprenne' };
    const t = this.videoTime(), r = this.round;
    if (!r) { this.advance('bonus', t); return; }
    if (r.kind === 'bonus') {
      if (t - r.bonusAt < MIN_SAMPLE_S) { // appui par erreur : on revient comme avant
        r.kind = 'normal'; r.bonusAt = null;
        if (!this.cal.seg) this.cal.restart(r.n, r.start);
        return;
      }
      this.advance('normal', t); this.cal.restart(this.round.n, t);
      return;
    }
    if (this.armed) { this.armed = false; return; }
    if (this.corrects(t)) { r.kind = 'bonus'; r.bonusAt = t; return; }
    if (this.cal.duration && !this.cal.lost) { this.armed = true; return; } // le prochain extrait sera le bonus
    const known = !this.cal.lost;
    this.advance('bonus', t);
    if (known) this.cal.mark(this.round.n, t);
  }

  // ---------- Buzz ----------
  // Pourquoi ce joueur ne peut pas buzzer sur cet extrait (null = il peut)
  blocked(p) {
    if (this.teamMode && p.team == null) return 'team';
    const r = this.round;
    if (!r) return 'intro';
    if (r.buzz.some(b => b.id === p.id)) return 'me';
    if (this.teamMode && this.settings.perTeam && r.buzz.some(b => b.team === p.team)) return 'mate';
    return null;
  }
  endAnswer() {
    if (!this.answer) return;
    if (this.answer.id === this.master) this.hideUntil = this.clock() + WINNER_BUFFER_MS;
    this.answer = null; this.refresh();
  }

  // ---------- Gagnants et points : toujours recalculés depuis les décisions ----------
  candidates(r) {
    const seen = new Map();
    for (const b of r.buzz) {
      const key = this.teamMode ? b.team : b.id;
      if (!seen.has(key)) seen.set(key, { key, name: this.teamMode ? this.settings.teamNames[b.team] : b.name, color: this.teamMode ? TEAM_COLORS[b.team] : null });
    }
    return [...seen.values()];
  }
  decide(r, win) {
    if (win !== null && win !== 'none' && !this.candidates(r).some(c => c.key === win)) return { error: 'Ce joueur n\'a pas buzzé sur cet extrait' };
    if (r.win === win) return { same: true };
    r.log.push({ at: this.clock(), from: r.win, to: win });
    r.win = win; this.rev++;
  }
  scores() {
    const sc = new Map();
    for (const r of this.rounds) if (r.win !== null)
      for (const c of this.candidates(r)) sc.set(c.key, (sc.get(c.key) || 0) + (c.key === r.win ? r.good : r.bad));
    return sc;
  }
  static rank(list) { // ex-aequo : même rang, sans sauter de numéro ; du dernier au premier
    list.sort((x, y) => y.score - x.score);
    let rank = 0, prev = null;
    for (const p of list) { if (p.score !== prev) { rank++; prev = p.score; } p.rank = rank; }
    return list.reverse();
  }
  results() {
    const sc = this.scores(), ps = [...this.players.values()];
    if (!this.teamMode) return { ranking: Game.rank(ps.map(p => ({ name: p.name, score: sc.get(p.id) || 0 }))), teamRanking: null };
    return { ranking: null, teamRanking: Game.rank(this.teamList().map(t => ({ ...t, score: sc.get(t.id) || 0, members: ps.filter(p => p.team === t.id).map(p => p.name) }))) };
  }
  finish() {
    if (this.phase !== 'play') return;
    if (this.round) this.round.closedAt = this.clock();
    this.phase = 'ended'; this.answer = null; this.settingsOpen = false; this.tvPause = false; this.armed = false;
    this.endedAt = this.clock(); this.refresh();
  }

  // ---------- Horloge ----------
  tick() {
    const now = this.clock();
    let changed = false;
    if (!this.away && this.masterLostAt !== null && this.phase === 'play' && now - this.masterLostAt >= AWAY_GRACE_MS) { this.away = true; this.refresh(); changed = true; }
    if (this.answer && this.answer.from !== null && this.answerLeft() <= 0) { this.endAnswer(); changed = true; }
    const r = this.round;
    if (this.playing && r && r.kind === 'normal') {
      const b = this.cal.boundary(r.n + 1);
      if (b !== null && this.videoTime() >= b) { this.advance(this.armed ? 'bonus' : 'normal', b); changed = true; }
    }
    return changed;
  }

  // ---------- Actions ----------
  // Renvoie { ok } ou { error }, et { quiet: true } s'il n'y a rien à diffuser
  act(a) {
    const r = this[`tv_${a.type}`] && a.sid ? this.actTv(a) : this.actPhone(a);
    this.refresh();
    return r && r.error ? r : { ok: true, ...r };
  }

  actTv(a) {
    if (!this.screens.has(a.sid)) return { error: 'Écran inconnu' };
    // Un seul écran pilote le temps ; un autre ne prend le relais que si le premier est parti
    if (this.screen !== a.sid && a.type === 'hello' && !(this.screens.has(this.screen) && this.tv.ready)) this.screen = a.sid;
    if (this.screen !== a.sid) return { quiet: true, mirror: true };
    return this[`tv_${a.type}`](a);
  }
  tv_hello(a) { this.tv = { ready: !!a.ready, error: !!a.error }; }
  tv_pause() { if (this.phase !== 'play') return { error: 'Pas de partie en cours' }; this.tvPause = !this.tvPause; }
  tv_release() {
    if (this.master === null) return { quiet: true };
    if (this.masterLostAt === null || this.clock() - this.masterLostAt < RELEASE_AFTER_MS) return { error: 'Le maître du jeu est encore là' };
    this.master = null;
  }
  tv_pos(a) {
    const t = Number(a.t), now = this.clock();
    if (this.phase === 'ended' || !this.video || a.nonce !== this.video.nonce || !(t >= 0)) return { quiet: true };
    const p = this.pos;
    let quiet = true;
    // Saut dans la vidéo : la position ne peut pas s'expliquer par la lecture normale
    if (p && this.round && !this.cal.lost && (t < p.t - 1.5 || t > p.t + (now - p.at) / 1000 + 1.5)) { this.cal.lost = true; this.armed = false; quiet = false; }
    this.pos = { t, playing: !!a.playing, at: now };
    if (a.ended && this.phase === 'play' && this.playing) { this.finish(); quiet = false; }
    if (this.tick()) quiet = false;
    return { quiet, pos: true };
  }

  actPhone(a) {
    const tok = typeof a.pid === 'string' && a.pid.length >= 8 && a.pid.length <= 64 ? a.pid : null;
    if (!tok) return { error: 'Requête invalide' };
    const now = this.clock();
    let me = this.byToken(tok);

    if (a.type === 'join') {
      let name = String(a.name || '').replace(/\s+/g, ' ').trim().slice(0, 20);
      if (!name) return { error: 'Pseudo manquant' };
      if (!me && this.players.size >= 60) return { error: 'La partie est complète' };
      const taken = n => [...this.players.values()].some(x => x !== me && x.name.toLowerCase() === n.toLowerCase());
      if (taken(name)) { const base = name.slice(0, 17); let i = 2; while (taken(`${base} ${i}`)) i++; name = `${base} ${i}`; }
      if (me) me.name = name;
      else {
        me = { id: 'j' + this.nextId++, token: tok, name, team: null, ping: null };
        this.players.set(me.id, me); this.tokens.set(tok, me.id);
        if (this.teamMode && this.settings.assign === 'random' && this.phase === 'setup') me.team = this.smallestTeam();
      }
      return a.master ? this.claim(me) : undefined;
    }
    if (!me) return { error: 'Tu n\'es plus dans la partie' };

    switch (a.type) {
      case 'claim': return this.claim(me);
      case 'buzz': {
        if (this.phase !== 'play') return { error: 'Buzzers fermés' };
        if (this.answer) return { error: 'Trop tard 😅' };
        if (!this.playing) return { error: 'Pause' };
        if (this.round && a.round !== this.round.n) return { error: 'Trop tard 😅' }; // appui parti pendant l'extrait d'avant
        const b = this.blocked(me);
        if (b) return { error: { team: 'En attente d\'une équipe', intro: 'Pas encore commencé', me: 'Déjà buzzé', mate: 'Ton équipe a déjà buzzé' }[b] };
        const team = this.teamMode ? me.team : null;
        this.round.buzz.push({ id: me.id, name: me.name, team, at: now });
        this.answer = { id: me.id, name: me.name, team, left: this.settings.answer * 1000, from: now };
        this.emit('buzz', { id: me.id, name: me.name });
        return;
      }
      case 'answered':
        if (!this.answer || this.answer.id !== me.id) return { quiet: true };
        if (this.pauseReason) return { error: 'Pause' };
        this.endAnswer();
        return;
    }
    if (me.id !== this.master) return { error: 'Réservé au maître du jeu' };
    return this.actMaster(a, me, now);
  }

  claim(me) {
    if (this.master === me.id) return;
    if (this.master !== null) return { lost: true, masterName: (this.players.get(this.master) || {}).name };
    this.setMaster(me.id);
    return { master: true };
  }

  actMaster(a, me, now) {
    const play = this.phase === 'play', setup = this.phase === 'setup', S = this.settings;
    const onlySetup = { error: 'Impossible pendant la partie' };
    switch (a.type) {
      case 'transfer': {
        const p = this.players.get(a.to);
        if (!p || p === me) return { error: 'Joueur inconnu' };
        if (!this.isOnline(p)) return { error: `${p.name} n'est pas connecté` };
        this.setMaster(p.id);
        return;
      }
      case 'video': {
        if (!setup) return onlySetup;
        const v = parseYouTube(a.url);
        if (!v) return { error: 'Lien YouTube non reconnu' };
        this.video = { ...v, nonce: ++this.nonce }; this.pos = null; this.tv.error = false;
        return;
      }
      case 'settings': {
        const n = { ...S };
        for (const [k, min, max, label] of [['answer', 3, 120, 'Temps de réponse'], ['good', 0, 20, 'Points si juste'], ['bad', -20, 20, 'Points si faux']])
          if (a[k] !== undefined) {
            const v = Number(a[k]);
            if (a[k] === '' || !Number.isInteger(v) || v < min || v > max) return { error: `${label} : entre ${min} et ${max}` };
            n[k] = v;
          }
        if (a.perTeam !== undefined) n.perTeam = !!a.perTeam;
        if (a.teams !== undefined || a.assign !== undefined) {
          if (!setup) return onlySetup;
          if (a.teams !== undefined) { if (![0, 2, 3, 4].includes(a.teams)) return { error: 'Nombre d\'équipes invalide' }; n.teams = a.teams; }
          if (a.assign !== undefined) n.assign = a.assign === 'random' ? 'random' : 'manual';
        }
        const redo = n.teams && n.assign === 'random' && (n.teams !== S.teams || n.assign !== S.assign);
        this.settings = n;
        for (const p of this.players.values()) if (p.team != null && p.team >= n.teams) p.team = null;
        if (redo) this.shuffle();
        return;
      }
      case 'teamName': {
        const name = String(a.name || '').trim().slice(0, 16);
        if (!(a.team >= 0 && a.team < 4) || !name) return { error: 'Nom d\'équipe invalide' };
        if (S.teamNames.some((x, i) => i !== a.team && x.toLowerCase() === name.toLowerCase())) return { error: 'Ce nom d\'équipe est déjà pris' };
        S.teamNames[a.team] = name;
        return;
      }
      case 'shuffle':
        if (!setup) return onlySetup;
        if (!this.teamMode) return { error: 'Pas d\'équipes' };
        this.shuffle();
        return;
      case 'setTeam': {
        const p = this.players.get(a.id), t = a.team;
        if (!p || !this.teamMode) return { error: 'Joueur inconnu' };
        if (!setup && p.team != null) return { error: 'Les équipes sont verrouillées pendant la partie' };
        if (!(t === null && setup) && !(Number.isInteger(t) && t >= 0 && t < S.teams)) return { error: 'Équipe inconnue' };
        p.team = t;
        return;
      }
      case 'kick': {
        const p = this.players.get(a.id);
        if (!p) return { quiet: true };
        if (p === me) return { error: 'Transfère d\'abord le rôle de maître du jeu' };
        if (this.answer && this.answer.id === p.id) this.endAnswer();
        this.players.delete(p.id); this.tokens.delete(p.token);
        return;
      }
      case 'launch': {
        if (!setup) return { quiet: true };
        if (!this.video) return { error: 'Choisis d\'abord une vidéo YouTube' };
        if (!this.tv.ready) return { error: 'Clique d\'abord sur « Activer l\'écran » sur la télé' };
        if (this.tv.error) return { error: 'YouTube refuse cette vidéo : choisis-en une autre' };
        if (this.teamMode) {
          const ps = [...this.players.values()];
          if (ps.some(p => p.team == null)) return { error: 'Il reste des joueurs sans équipe' };
          if (new Set(ps.map(p => p.team)).size < 2) return { error: 'Il faut des joueurs dans au moins 2 équipes' };
        }
        this.toSetup();
        this.video.nonce = ++this.nonce; this.phase = 'play'; this.played++;
        return;
      }
      case 'openSettings': if (!play) return { quiet: true }; if (!this.settingsOpen) this.pauseMsg++; this.settingsOpen = true; return;
      case 'closeSettings': this.settingsOpen = false; return;
      case 'new': return play ? this.pressNew() : { error: 'Pas de partie en cours' };
      case 'bonus': return play ? this.pressBonus() : { error: 'Pas de partie en cours' };
      case 'recalibrate':
        if (!play) return { quiet: true };
        this.cal = new Calibration(); this.cal.lost = true; this.armed = false;
        return;
      case 'seek': {
        if (!play) return { error: 'Pas de partie en cours' };
        const d = Math.max(-600, Math.min(600, Number(a.delta) || 0));
        if (!d) return { quiet: true };
        // On ne devine pas combien d'extraits ont été sautés : le prochain « Nouveau » recale tout
        this.cal.lost = true; this.armed = false;
        if (this.pos) this.pos = { ...this.pos, t: Math.max(0, this.videoTime() + d), at: now };
        this.emit('seek', { delta: d });
        return;
      }
      case 'winner': { // pendant le jeu, pour l'extrait en cours
        const r = this.rounds[a.round - 1];
        if (!play || !r || (r.closedAt !== null && now - r.closedAt > LATE_WINNER_MS)) return { error: 'Extrait terminé : corrige-le dans Réglages' };
        if (this.answer && this.answer.id === me.id || now < this.hideUntil) return { error: 'Attends un instant' };
        const res = this.decide(r, a.win);
        if (res) return res.same ? { quiet: true } : res;
        if (a.win !== null && a.win !== 'none') {
          const c = this.candidates(r).find(x => x.key === a.win);
          this.emit('verdict', { ok: true, id: this.teamMode ? null : c.key, name: c.name, team: this.teamMode ? c.key : null, pts: r.good });
        }
        return;
      }
      case 'correct': { // depuis les réglages, n'importe quel extrait
        const r = this.rounds[a.round - 1];
        if (!r) return { error: 'Extrait inconnu' };
        const res = this.decide(r, a.win);
        return res && res.same ? { quiet: true } : res;
      }
      case 'end': if (!play) return { quiet: true }; this.finish(); return;
      case 'replay': // mêmes joueurs, mêmes équipes, mêmes réglages
        if (this.phase !== 'ended') return { quiet: true };
        this.toSetup();
        if (this.video) this.video.nonce = ++this.nonce;
        return;
      case 'wipe': if (play) return onlySetup; this.wipe(); return;
    }
    return { error: 'Action inconnue' };
  }

  // ---------- État envoyé aux écrans ----------
  common() {
    const now = this.clock(), r = this.round, a = this.answer, m = this.players.get(this.master);
    const b = r && r.kind === 'normal' ? this.cal.boundary(r.n + 1) : null;
    return {
      serverNow: now, phase: this.phase, playing: this.playing,
      pause: this.pauseReason, pauseMsg: this.pauseMsg, played: this.played,
      players: [...this.players.values()].map(p => ({ id: p.id, name: p.name, team: p.team, ping: p.ping, connected: this.isOnline(p), buzzed: !!r && r.buzz.some(x => x.id === p.id) })),
      master: m ? { id: m.id, name: m.name, lostAt: this.masterLostAt } : null, releaseAfter: RELEASE_AFTER_MS,
      video: this.video && { id: this.video.id, nonce: this.video.nonce, t: this.pos ? this.videoTime() : this.video.start },
      pos: this.posState(),
      round: r && { n: r.n, kind: r.kind, start: r.start, end: b },
      answer: a && { id: a.id, name: a.name, team: a.team, left: this.answerLeft(), run: a.from !== null, total: this.settings.answer * 1000 },
      settings: this.settings, teams: this.teamList(), tv: this.tv,
      revealStart: this.endedAt === null ? null : this.endedAt + 1500, revealStep: REVEAL_STEP_MS, rev: this.rev,
      ...(this.phase === 'ended' ? this.results() : { ranking: null, teamRanking: null }), // points cachés jusqu'à la fin
    };
  }
  posState() { return { t: this.videoTime(), at: this.clock(), run: this.playing && !!this.pos && this.pos.playing }; }
  // Ce que seul ce téléphone doit savoir
  personal(tok) {
    const p = this.byToken(tok);
    if (!p) return null;
    const you = { id: p.id, name: p.name, team: p.team, master: p.id === this.master, blocked: this.blocked(p) };
    if (you.master) Object.assign(you, {
      duration: this.cal.duration, lost: this.cal.lost, armed: this.armed, hideUntil: this.hideUntil,
      rounds: this.rounds.map(r => ({ n: r.n, kind: r.kind, win: r.win, cands: this.candidates(r) })),
    });
    return you;
  }
}

module.exports = { Game, Calibration, parseYouTube, RELEASE_AFTER_MS, AWAY_GRACE_MS };
