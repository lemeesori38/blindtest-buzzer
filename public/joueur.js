// Page téléphone : joueur, et maître du jeu qui joue. Elle ne fait qu'afficher ce que décide le serveur.
const pid = BT.pid(), $ = id => document.getElementById(id), esc = s => BT.esc(s);
const show = (id, on, as = 'block') => { const v = on ? as : 'none'; if ($(id).style.display !== v) $(id).style.display = v; };
const text = (el, t) => { if (el.textContent !== t) el.textContent = t; };
let role = null, fixEnd = false, flash = '', flashUntil = 0;

let toastT;
function toast(m) { $('toast').textContent = m; $('toast').className = 'on'; clearTimeout(toastT); toastT = setTimeout(() => { $('toast').className = ''; }, 3200); }
async function act(type, data) { const r = await BT.act({ type, pid, ...data }); if (r.error) toast(r.error); return r; }
let answerModal = null;
function ask(q, yes) { // confirmation dans la page : ne bloque ni l'horloge ni la connexion
  if (answerModal) answerModal(false);
  $('mtext').textContent = q; $('myes').textContent = yes; show('modal', true, 'flex');
  return new Promise(ok => { answerModal = v => { answerModal = null; show('modal', false); ok(v); }; });
}
$('myes').onclick = () => answerModal && answerModal(true);
$('mno').onclick = () => answerModal && answerModal(false);

// ---------- Arrivée ----------
$('asPlayer').onclick = () => { role = 'player'; render(); $('name').focus(); };
$('asMaster').onclick = () => { role = 'master'; render(); $('name').focus(); };
$('back').onclick = () => { role = null; render(); };
try { $('name').value = localStorage.getItem('btf_name') || ''; } catch (e) {}
$('go').onclick = async () => {
  const name = $('name').value.trim();
  if (!name) return $('name').focus();
  $('go').disabled = true;
  const r = await act('join', { name, master: role === 'master' });
  $('go').disabled = false;
  if (r.error) return;
  try { localStorage.setItem('btf_name', name); } catch (e) {}
  if (r.lost) toast(`${r.masterName || 'Quelqu\'un'} est déjà maître du jeu : tu es joueur.`);
  BT.keepAwake(); BT.beep(660, .05);
};
$('name').addEventListener('keydown', e => { if (e.key === 'Enter') $('go').click(); });
$('claim').onclick = $('claimEnd').onclick = async () => { const r = await act('claim'); if (r.lost) toast(`${r.masterName} a été plus rapide !`); };

// ---------- Jeu ----------
$('buzz').onpointerdown = async () => { // réagit dès que le doigt touche
  const s = BT.state; if ($('buzz').disabled || !s.round) return;
  $('buzz').disabled = true;
  if (navigator.vibrate) navigator.vibrate(80);
  const r = await BT.act({ type: 'buzz', pid, round: s.round.n });
  if (r.error) { flash = r.error; flashUntil = Date.now() + 1500; render(); }
};
$('done').onclick = () => act('answered');
$('bNew').onclick = () => act('new');
$('bBonus').onclick = () => act('bonus');
$('bSet').onclick = () => act('openSettings');
$('wins').onclick = e => {
  const b = e.target.closest('[data-w]'); if (!b) return;
  const n = +b.dataset.n, w = val(b.dataset.w), r = BT.state.you.rounds[n - 1];
  act('winner', { round: n, win: r && r.win === w ? null : w });
};
const val = w => /^\d+$/.test(w) ? +w : w;

// ---------- Réglages ----------
$('closeSet').onclick = () => { if (fixEnd) { fixEnd = false; render(); } else act('closeSettings'); };
$('toBtn').onclick = async () => {
  const id = $('toSel').value, p = BT.state.players.find(x => x.id === id); if (!p) return toast('Aucun autre joueur connecté');
  if (await ask(`Donner le rôle de maître du jeu à ${p.name} ? Tu deviendras un joueur normal.`, 'Transférer')) act('transfer', { to: id });
};
$('send').onclick = async () => { const r = await act('video', { url: $('url').value }); if (!r.error) toast('Vidéo envoyée ✅'); };
const seg = (id, f) => { $(id).onclick = e => { const b = e.target.closest('[data-v]'); if (b) f(b.dataset.v); }; };
seg('segTeams', v => act('settings', { teams: +v }));
seg('segAssign', v => act('settings', { assign: v }));
seg('seekRow', v => act('seek', { delta: +v }));
$('shuffle').onclick = async () => { if (!BT.state.played || await ask('Refaire les équipes au hasard ? La composition actuelle sera remplacée.', 'Relancer')) act('shuffle'); };
$('perTeam').onclick = () => act('settings', { perTeam: !BT.state.settings.perTeam });
for (const [id, k] of [['sAnswer', 'answer'], ['sGood', 'good'], ['sBad', 'bad']])
  $(id).onchange = async () => { const r = await act('settings', { [k]: $(id).value === '' ? '' : Number($(id).value) }); if (r.error) $(id).value = BT.state.settings[k]; };
$('tnames').onchange = async e => { const i = +e.target.dataset.i, r = await act('teamName', { team: i, name: e.target.value }); if (r.error) e.target.value = BT.state.settings.teamNames[i]; };
$('plist').onclick = $('waiting').onclick = async e => {
  const t = e.target.closest('[data-t]'), k = e.target.closest('[data-kick]');
  if (t) { const p = BT.state.players.find(x => x.id === t.dataset.p); const v = +t.dataset.t; act('setTeam', { id: t.dataset.p, team: p && p.team === v ? null : v }); }
  if (k) { const p = BT.state.players.find(x => x.id === k.dataset.kick); if (p && await ask(`Retirer ${p.name} de la partie ?`, 'Retirer')) act('kick', { id: p.id }); }
};
$('fix').onclick = e => { const b = e.target.closest('[data-w]'); if (!b) return; const n = +b.dataset.n, w = val(b.dataset.w), r = BT.state.you.rounds[n - 1]; act('correct', { round: n, win: r.win === w ? null : w }); };
$('recal').onclick = async () => { if (await ask('Oublier la durée calculée ? Il faudra deux appuis sur « Nouveau » pour la retrouver.', 'Remettre à zéro')) act('recalibrate'); };
$('endBtn').onclick = async () => { if (await ask('Terminer la partie et afficher le classement ?', 'Terminer')) act('end'); };
$('wipe').onclick = async () => { if (await ask('Tout effacer ? Tous les joueurs devront se reconnecter.', 'Tout effacer')) act('wipe'); };
$('launch').onclick = async () => { $('launch').disabled = true; await act('launch'); $('launch').disabled = false; };
$('replay').onclick = () => act('replay');
$('fixEnd').onclick = () => { fixEnd = true; render(); scrollTo(0, 0); };

// ---------- Connexion ----------
BT.startPing(pid, $('pingbox'));
BT.connect('player', pid, s => { if (s.you) BT.keepAwake(); if (s.phase !== 'ended' || !s.you || !s.you.master) fixEnd = false; render(); }, {
  verdict: d => { BT.pointToast(d); if (BT.state.you && d.id === BT.state.you.id && navigator.vibrate) navigator.vibrate([60, 40, 60, 40, 200]); },
  buzz: d => { if (BT.state.you && d.id === BT.state.you.id) { BT.beep(990, .3); if (navigator.vibrate) navigator.vibrate([200, 80, 200]); } },
});

// ---------- Affichage ----------
let view = '';
function render() {
  const s = BT.state; if (!s) return;
  const y = s.you, gm = !!y && y.master;
  const v = !y ? 'join' : s.phase === 'ended' ? (gm && fixEnd ? 'set' : 'end') : gm && (s.phase === 'setup' || s.pause === 'settings') ? 'set' : s.phase === 'setup' ? 'lobby' : 'play';
  if (v !== view) { view = v; scrollTo(0, 0); if (answerModal) answerModal(false); for (const k of ['join', 'lobby', 'set', 'end', 'play']) show(k, k === v, k === 'play' ? 'grid' : 'block'); document.body.classList.toggle('fixed', v === 'play'); }
  ({ join: rJoin, lobby: rLobby, play: rPlay, set: rSet, end: rEnd })[v](s, y, gm);
}
function rJoin(s) {
  // Choix du rôle seulement tant que personne n'est maître du jeu
  if (s.master && role === null) role = 'auto';
  if (!s.master && role === 'auto') role = null;
  show('roles', role === null); show('naming', role !== null); show('back', role !== 'auto');
  text($('nameTitle'), role === 'master' ? '🎩 Maître du jeu' : '🎵 Rejoindre la partie');
}
const pills = s => {
  const pill = p => `<span class="pill ${p.connected ? '' : 'off'}">${s.master && s.master.id === p.id ? '🎩 ' : ''}${esc(p.name)}</span>`;
  if (!s.teams.length) return s.players.map(pill).join('');
  const none = s.players.filter(p => p.team == null);
  return s.teams.map(t => `<div class="tgroup" style="border-color:${t.color}"><div class="tt" style="color:${t.color}">${esc(t.name)}</div>${s.players.filter(p => p.team === t.id).map(pill).join('') || '<span class="muted small">vide</span>'}</div>`).join('')
    + (none.length ? `<div class="tgroup" style="border-color:#666"><div class="tt muted">En attente d'une équipe</div>${none.map(pill).join('')}</div>` : '');
};
function rLobby(s, y) {
  text($('lname'), y.name);
  text($('lmsg'), s.master ? '⏳ En attente du lancement…' : 'Il n\'y a pas encore de maître du jeu');
  text($('lsub'), s.master ? `${s.master.name} prépare la partie.` : 'Il en faut un pour lancer la partie. Il joue comme les autres.');
  show('claim', !s.master);
  BT.html($('lplayers'), pills(s));
}
function setBar(id, f) { // f = null : barre neutre, la place reste réservée
  const i = $(id).firstElementChild;
  $(id).classList.toggle('idle', f === null);
  const p = f === null ? 0 : Math.min(1, Math.max(0, f));
  i.style.transform = `scaleX(${p})`;
  i.style.background = `hsl(${Math.round(145 * (1 - p))} 75% 50%)`;
}
function rPlay(s, y, gm) {
  text($('me'), (gm ? '🎩 ' : '') + y.name);
  const t = BT.teamOf(s, y.team);
  BT.html($('tbadge'), t ? `<span class="teambadge" style="background:${t.color}">${esc(t.name)}</span>` : '');
  const a = s.answer, mine = !!a && a.id === y.id, left = BT.answerLeft(s);
  setBar('sbar', s.round && s.round.end !== null ? (BT.videoTime(s) - s.round.start) / (s.round.end - s.round.start) : null);
  setBar('abar', a ? 1 - left / a.total : null);

  // Buzzer : toujours au même endroit, le message est écrit dedans
  const b = $('buzz'), sec = Math.ceil(left / 1000);
  let main = 'BUZZ', sub = '', on = false;
  if (Date.now() < flashUntil) main = flash;
  else if (s.pause === 'away' && !s.master) { main = '⏸'; sub = 'Plus de maître du jeu'; }
  else if (s.pause === 'away') { main = '⏸'; sub = `${s.master.name} a perdu la connexion`; }
  else if (s.pause) { main = '⏸'; sub = s.pause === 'settings' ? 'Pause du maître du jeu' : 'Pause'; }
  else if (y.blocked === 'team') sub = main = 'En attente d\'une équipe';
  else if (a) { main = String(sec); sub = mine ? '🎤 À toi !' : `${a.name} répond…`; }
  else if (y.blocked === 'intro') { main = 'Prêt ?'; sub = gm ? 'Appuie sur « Nouveau » au premier extrait' : 'Le premier extrait arrive'; }
  else if (y.blocked === 'me') { main = '✋'; sub = 'Déjà buzzé'; }
  else if (y.blocked === 'mate') { main = '✋'; sub = 'Ton équipe a déjà buzzé'; }
  else on = s.playing;
  if (sub === main) sub = '';
  b.disabled = !on; b.classList.toggle('mine', mine && !s.pause); b.classList.toggle('long', main.length > 6);
  BT.html(b, `<span>${esc(main)}</span>${sub ? `<small>${esc(sub)}</small>` : ''}`);
  b.style.background = on && t ? `radial-gradient(circle at 35% 30%,#fff8,${t.color} 55%,${t.color})` : '';
  b.style.boxShadow = on && t ? `0 10px 0 #0006,0 16px 36px ${t.color}55` : '';

  // Bas de l'écran : « J'ai répondu », ou le choix du gagnant pour le maître
  const free = gm && !mine && BT.now() >= y.hideUntil, claim = !s.master;
  const r = gm && s.round ? y.rounds[s.round.n - 1] : null;
  const pick = free && r && r.cands.length > 0;
  $('done').style.visibility = pick || (gm && !mine) ? 'hidden' : 'visible';
  $('done').disabled = claim ? false : !(mine && !s.pause);
  text($('done'), claim ? '🎩 Devenir maître du jeu' : '✋ J\'ai répondu');
  $('done').onclick = claim ? $('claim').onclick : () => act('answered');
  $('winbox').style.visibility = pick || (free && !r) || (free && r && !r.cands.length) ? 'visible' : 'hidden';
  if (gm) {
    text($('wintitle'), pick ? (r.win === null ? 'Qui a trouvé ?' : '✅ Noté — touche pour changer') : 'Ceux qui buzzent apparaîtront ici');
    BT.html($('wins'), pick ? winButtons(r, BT.abbr(r.cands.map(c => c.name))) : '');
  }
  show('gmrow', gm, 'grid');
  if (gm) rRow(s, y);
}
const winButtons = (r, names) => r.cands.map((c, i) => `<button data-n="${r.n}" data-w="${c.key}" aria-label="${esc(c.name)}" class="${r.win === c.key ? 'sel' : ''}" ${c.color ? `style="background:${c.color};color:#120f1f"` : ''}>${esc(names[i])}</button>`).join('')
  + `<button data-n="${r.n}" data-w="none" class="none ${r.win === 'none' ? 'sel' : ''}">Personne</button>`;
function rRow(s, y) {
  const r = s.round, bonus = !!r && r.kind === 'bonus', can = s.playing, d = y.duration;
  // Même règle que le serveur, seulement pour annoncer ce que fera le bouton
  const e = r ? BT.videoTime(s) - r.start : 0, fix = r && !bonus && !y.lost && e < (d ? d / 2 : 3);
  $('bNew').disabled = !can || bonus;
  text($('newSub'), bonus ? '—' : !r ? '1er extrait' : y.lost ? 'recaler' : fix ? 'corriger' : 'suivant');
  $('bBonus').disabled = !can; $('bBonus').className = bonus ? 'on' : y.armed ? 'armed' : '';
  $('bBonus').setAttribute('aria-pressed', bonus || y.armed);
  text($('bonusSub'), bonus ? 'terminer' : y.armed ? 'au prochain' : 'non');
  text($('dur').firstElementChild, `${d ? d.toFixed(1).replace('.', ',') : '---'} s`);
  text($('dur').lastElementChild, bonus ? 'bonus' : y.lost ? '⚠️ à recaler' : 'par extrait');
}
function rSet(s, y) {
  const setup = s.phase === 'setup', play = s.phase === 'play', S = s.settings, T = s.teams;
  text($('setTitle'), setup ? '🎩 Prépare la partie' : fixEnd ? '🏆 Corriger' : '⚙️ Réglages');
  show('closeSet', !setup); text($('closeSet'), fixEnd ? '✔ Terminé' : '▶️ Reprendre');
  for (const id of ['cVideo', 'cPlayers', 'cLaunch', 'cWipe']) show(id, setup || (play && id === 'cPlayers'));
  show('cMode', !fixEnd && (setup || T.length > 0)); show('segTeams', setup, 'grid'); show('teamSetup', setup && T.length > 0); show('shuffle', S.assign === 'random');
  show('cRules', !fixEnd); show('cSeek', play); show('cEnd', play); show('cTransfer', !fixEnd);
  // Transfert
  const others = s.players.filter(p => p.connected && p.id !== y.id);
  if (document.activeElement !== $('toSel')) BT.html($('toSel'), others.map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join('') || '<option value="">Aucun autre joueur</option>');
  $('toBtn').disabled = !others.length;
  // Vidéo
  const tv = s.tv.ready ? '<span class="okc">📺 Télé prête</span>' : `<span class="koc">📺 Télé pas prête</span> <span class="muted">— ouvre <b>${esc(location.host)}/ecran</b> dessus et clique « Activer l'écran »</span>`;
  BT.html($('vstate'), `<div>${s.tv.error ? '<span class="koc">🎬 YouTube refuse cette vidéo, choisis-en une autre</span>' : s.video ? '<span class="okc">🎬 Vidéo choisie</span>' : '<span class="koc">🎬 Pas encore de vidéo</span>'}</div><div>${tv}</div>`);
  // Mode et équipes
  for (const b of $('segTeams').children) b.classList.toggle('on', +b.dataset.v === S.teams);
  for (const b of $('segAssign').children) b.classList.toggle('on', b.dataset.v === S.assign);
  if (!$('tnames').contains(document.activeElement)) BT.html($('tnames'), T.map(t => `<input data-i="${t.id}" maxlength="16" value="${esc(t.name)}" aria-label="Nom de l'équipe ${t.id + 1}" style="border-left:6px solid ${t.color}">`).join(''));
  // Joueurs
  text($('pcount'), `Joueurs (${s.players.length})`);
  const row = (p, lock) => `<div class="prow"><span class="hn ${p.connected ? '' : 'off'}">${p.id === y.id ? '🎩 ' : ''}${esc(p.name)}</span>`
    + (T.length ? `<span class="tbtns">${T.map(t => `<button data-p="${p.id}" data-t="${t.id}" ${lock ? 'disabled' : ''} class="${p.team === t.id ? 'sel' : ''}" style="background:${t.color}" aria-label="${esc(p.name)} : équipe ${esc(t.name)}">${esc([...t.name][0])}</button>`).join('')}</span>` : '')
    + (p.id === y.id ? '<span class="kick"></span>' : `<button class="kick" data-kick="${p.id}" aria-label="Retirer ${esc(p.name)}">✕</button>`) + '</div>';
  const wait = play && T.length ? s.players.filter(p => p.team == null) : [];
  BT.html($('plist'), s.players.filter(p => !wait.includes(p)).map(p => row(p, play)).join(''));
  show('cWait', wait.length > 0); BT.html($('waiting'), wait.map(p => row(p)).join(''));
  // Règles
  for (const [id, k] of [['sAnswer', 'answer'], ['sGood', 'good'], ['sBad', 'bad']]) if (document.activeElement !== $(id) && $(id).value !== String(S[k])) $(id).value = S[k];
  show('perTeam', T.length > 0); text($('perTeam'), S.perTeam ? '✅ Un seul buzz par équipe et par extrait' : '⬜ Un seul buzz par équipe et par extrait'); $('perTeam').setAttribute('aria-pressed', S.perTeam);
  // Corrections
  show('cFix', !setup);
  if (!setup) BT.html($('fix'), y.rounds.slice().reverse().map(r => `<div class="fixrow"><div class="small">${r.kind === 'bonus' ? '⭐ Bonus' : 'Extrait'} n° ${r.n}${play && s.round && r.n === s.round.n ? ' (en cours)' : ''} ${!r.cands.length ? '<span class="muted">— aucun buzz</span>' : r.win === null ? '<span class="koc">— pas de choix</span>' : ''}</div>${r.cands.length ? `<div class="wins">${winButtons(r, r.cands.map(c => c.name))}</div>` : ''}</div>`).join('') || '<span class="muted small">Aucun extrait pour l\'instant</span>');
}
function rEnd(s, y, gm) {
  BT.renderReveal($('reveal'), s);
  const total = (s.teamRanking || s.ranking || []).length, over = BT.now() > s.revealStart + (total + 1) * s.revealStep;
  show('endgm', gm && over); show('claimEnd', !s.master);
}
(function loop() { if (BT.state && (view === 'play' || view === 'end')) render(); setTimeout(loop, view === 'play' ? 100 : 250); })();
