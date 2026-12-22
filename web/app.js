'use strict';
/* @shared-core:start */
// Ce bloc est aussi exécuté par le serveur (scripts/build-tips.mjs) : pas d'accès à la page ici.
/* =====================================================================
   Props Live — code commun à l'appli (navigateur / Android) et au
   serveur (GitHub Actions, scripts/build-tips.mjs) : constantes,
   lecture des données ESPN, effectifs. Aucun accès à la page ici.
   ===================================================================== */

const API = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba';
const STATS = [
  { k: 'PTS', label: 'Points', unit: 'pts', def: 19.5, uses: ['PTS'], f: s => s.PTS },
  { k: 'REB', label: 'Rebonds', unit: 'reb', def: 6.5, uses: ['REB'], f: s => s.REB },
  { k: 'AST', label: 'Passes déc.', unit: 'pd', def: 4.5, uses: ['AST'], f: s => s.AST },
  { k: '3PM', label: 'Paniers à 3', unit: 'à 3 pts', def: 1.5, uses: ['3P'], f: s => s.tpm },
  { k: 'PRA', label: 'Pts+Reb+Pd', unit: 'pts+reb+pd', def: 29.5, uses: ['PTS', 'REB', 'AST'], f: s => s.PTS + s.REB + s.AST },
  { k: 'PR', label: 'Pts+Reb', unit: 'pts+reb', def: 24.5, uses: ['PTS', 'REB'], f: s => s.PTS + s.REB },
  { k: 'PA', label: 'Pts+Pd', unit: 'pts+pd', def: 24.5, uses: ['PTS', 'AST'], f: s => s.PTS + s.AST },
  { k: 'RA', label: 'Reb+Pd', unit: 'reb+pd', def: 10.5, uses: ['REB', 'AST'], f: s => s.REB + s.AST },
  { k: 'STL', label: 'Interceptions', unit: 'int', def: 0.5, uses: ['STL'], f: s => s.STL },
  { k: 'BLK', label: 'Contres', unit: 'ctr', def: 0.5, uses: ['BLK'], f: s => s.BLK },
];
const STAT = Object.fromEntries(STATS.map(s => [s.k, s]));
const INJ = { 'Out': 'Absent', 'Day-To-Day': 'Incertain', 'Questionable': 'Incertain', 'Doubtful': 'Douteux', 'Probable': 'Probable', 'Suspension': 'Suspendu' };
const VOID_STATUS = ['STATUS_POSTPONED', 'STATUS_CANCELED', 'STATUS_SUSPENDED', 'STATUS_FORFEIT'];

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = n => String(n).replace('.', ',');

async function getJSON(url, ms = 12000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}

/* ---------------------------------------------------------------- lecture ESPN */
function parseGame(id, comp, status) {
  const st = status || comp.status;
  const teams = comp.competitors.map(c => ({
    id: c.team.id,
    abbr: c.team.abbreviation,
    name: c.team.displayName,
    logo: c.team.logo || c.team.logos?.[0]?.href || '',
    score: c.score != null && c.score !== '' ? Number(c.score) : null,
    home: c.homeAway === 'home',
  })).sort((a, b) => a.home - b.home); // extérieur d'abord : « IND @ CLE »
  return {
    id: String(id), date: comp.date,
    state: st.type.state, sname: st.type.name,
    period: st.period || 0, clock: st.displayClock || '',
    teams,
  };
}

function parseRow(names, arr) {
  const at = k => { const i = names.indexOf(k); return i < 0 ? '' : arr[i]; };
  const n = k => parseInt(at(k), 10) || 0;
  const pair = k => { const [m, a] = String(at(k) || '0-0').split('-'); return [parseInt(m, 10) || 0, parseInt(a, 10) || 0]; };
  const [fgm, fga] = pair('FG'), [tpm, tpa] = pair('3PT'), [ftm, fta] = pair('FT');
  return { MIN: n('MIN'), PTS: n('PTS'), REB: n('REB'), AST: n('AST'), STL: n('STL'), BLK: n('BLK'), TO: n('TO'), PF: n('PF'), fgm, fga, tpm, tpa, ftm, fta };
}

function parseSummary(d) {
  const comp = d.header.competitions[0];
  const game = parseGame(d.header.id, comp, comp.status);
  const players = {};
  for (const t of d.boxscore?.players || []) {
    const s = t.statistics?.[0];
    if (!s) continue;
    const names = s.names || s.labels || [];
    for (const a of s.athletes || []) {
      players[a.athlete.id] = {
        on: !!a.active, dnp: !!a.didNotPlay, ej: !!a.ejected,
        s: a.stats?.length ? parseRow(names, a.stats) : null,
      };
    }
  }
  const injuries = {};
  for (const t of d.injuries || []) for (const i of t.injuries || []) if (i.athlete?.id) injuries[i.athlete.id] = i.status;
  return { game, players, injuries };
}

/* ---------------------------------------------------------------- effectifs (+ blessures) */
const rosters = {};
async function getRoster(teamId) {
  if (rosters[teamId]) return rosters[teamId];
  const d = await getJSON(`${API}/teams/${teamId}/roster`);
  const raw = (d.athletes || []).flatMap(a => (a.items ? a.items : [a]));
  const list = raw.map(a => ({
    id: String(a.id), name: a.displayName, last: a.lastName || a.displayName,
    jersey: a.jersey || '', pos: a.position?.abbreviation || '',
    inj: a.injuries?.[0]?.status || null, teamId: String(teamId),
  })).sort((x, y) => x.last.localeCompare(y.last));
  rosters[teamId] = list;
  return list;
}
/* @shared-core:end */

/* =====================================================================
   Props Live — suivi en direct de paris joueurs NBA
   Données : API publique d'ESPN (site.api.espn.com), lisible depuis le
   navigateur. Les paris sont stockés uniquement sur le téléphone.
   ===================================================================== */

const IMG = 'https://a.espncdn.com/combiner/i?img=';
const KEY = { bets: 'pl.bets.v1', cache: 'pl.cache.v1', settings: 'pl.settings.v1' };



const ICON = {
  plus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
  back: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>',
  refresh: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.35-5.65M20 4v5h-5"/></svg>',
  gear: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z"/><path d="M19.4 13.5a7.6 7.6 0 0 0 0-3l2-1.6-2-3.4-2.4 1a7.5 7.5 0 0 0-2.6-1.5L14 2.5h-4l-.4 2.5A7.5 7.5 0 0 0 7 6.5l-2.4-1-2 3.4 2 1.6a7.6 7.6 0 0 0 0 3l-2 1.6 2 3.4 2.4-1a7.5 7.5 0 0 0 2.6 1.5l.4 2.5h4l.4-2.5a7.5 7.5 0 0 0 2.6-1.5l2.4 1 2-3.4z"/></svg>',
  search: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.2-4.2"/></svg>',
  ball: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3v18M5.6 5.6c3 2.6 3 10.2 0 12.8M18.4 5.6c-3 2.6-3 10.2 0 12.8"/></svg>',
  target: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="4.5"/><circle cx="12" cy="12" r="0.8"/></svg>',
  list: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/></svg>',
  history: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 12a8.5 8.5 0 1 0 2.5-6M3 4v4.5h4.5M12 7.5V12l3 2"/></svg>',
  foot: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8l3.8 2.8-1.45 4.5h-4.7L8.2 10.8zM12 8V3M15.8 10.8l4.8-1.5M14.35 15.3l3 4M9.65 15.3l-3 4M8.2 10.8L3.4 9.3"/></svg>',
  chev: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>',
  ticket: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v2.5a2.5 2.5 0 0 0 0 5V17a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-2.5a2.5 2.5 0 0 0 0-5z"/><path d="M9 9.5h6M9 14.5h4"/></svg>',
};

// Onglets sous l'en-tête : mes paris suivis / conseils du soir / historique des conseils (tips.js)
const tabsHTML = active => `<nav class="tabs">
  <button class="${active === 'board' ? 'on' : ''}" data-act="tab-board">${ICON.list}Mes paris</button>
  <button class="${active === 'tips' ? 'on' : ''}" data-act="tab-tips">${ICON.target}Conseils</button>
  <button class="${active === 'foot' ? 'on' : ''}" data-act="tab-foot">${ICON.foot}Foot</button>
  <button class="${active === 'history' ? 'on' : ''}" data-act="tab-history">${ICON.history}Historique</button>
</nav>`;

// Les onglets Conseils / Historique s'ouvrent « au-dessus » de Mes paris : le bouton retour d'Android y ramène.
function switchTab(name) {
  const cur = state.view.name;
  if (name === cur) return;
  if (name === 'board') { goBack(); return; }
  if (cur === 'board') { navigate({ name }); return; }
  state.view = { name };
  history.replaceState({ v: state.view, depth: history.state?.depth || 1 }, '');
  render();
  window.scrollTo(0, 0);
}

/* ---------------------------------------------------------------- utils */
const $ = (sel, root = document) => root.querySelector(sel);
const norm = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const parseLine = s => {
  const v = parseFloat(String(s).trim().replace(',', '.'));
  return Number.isFinite(v) && v >= 0 && v < 200 ? Math.round(v * 10) / 10 : null;
};
const headshot = (id, w = 120) => `${IMG}/i/headshots/nba/players/full/${id}.png&w=${w}&h=${Math.round(w * 0.727)}&cquality=60`;
const logo = (href, w = 56) => {
  const path = String(href || '').replace(/^https?:\/\/[^/]+/, '');
  return path ? `${IMG}${path}&w=${w}&h=${w}` : '';
};
const startOfDay = d => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

function kickoff(dateStr) {
  const d = new Date(dateStr);
  const time = d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  const dd = Math.round((startOfDay(d) - startOfDay(new Date())) / 864e5);
  const day = dd === 0 ? 'Auj.' : dd === 1 ? 'Demain' : dd === -1 ? 'Hier'
    : d.toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' });
  return { day, time };
}
const shiftDay = (iso, n) => { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const dayLabel = iso => {
  const s = new Date(iso + 'T12:00:00Z').toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
  return s.charAt(0).toUpperCase() + s.slice(1);
};


/* ---------------------------------------------------------------- store */
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
let bets = load(KEY.bets, []);
let cache = Object.assign({ games: {}, players: {}, injuries: {}, seen: {} }, load(KEY.cache, {}));
// Dans l'appli Android, ce pont relie l'interface au widget et aux notifications natives.
const ANDROID = window.PropsAndroid || null;
// Sur Android les alertes sont actives par défaut (l'autorisation est demandée au 1er lancement).
let settings = Object.assign({ interval: 15, notif: !!ANDROID, wake: false }, load(KEY.settings, {}));

const syncAndroid = () => { try { ANDROID?.sync(JSON.stringify(bets), JSON.stringify(cache), JSON.stringify(settings)); } catch { /* ignore */ } };

function persist() {
  const ids = new Set(bets.map(b => b.gameId));
  for (const part of ['games', 'players', 'injuries']) {
    for (const id of Object.keys(cache[part])) if (!ids.has(id)) delete cache[part][id];
  }
  for (const k of Object.keys(cache.seen)) if (!ids.has(k.split(':')[0])) delete cache.seen[k];
  trackBetChanges();
  localStorage.setItem(KEY.bets, JSON.stringify(bets));
  localStorage.setItem(KEY.cache, JSON.stringify(cache));
  syncAndroid();
}
const saveSettings = () => { localStorage.setItem(KEY.settings, JSON.stringify(settings)); syncAndroid(); };

/* ---------------------------------------------------------------- synchro PC ↔ téléphone */
// Les paris et les cotes saisies sont rangés dans un « gist » secret du compte GitHub de
// l'utilisateur, avec sa propre clé d'accès (droit « gist » uniquement), gardée sur l'appareil.
// Fusion : pour un même pari, la version la plus récente gagne ; un pari supprimé le reste partout.
const SYNC_KEY = 'pl.sync.v1';
const GIST_FILE = 'props-live-sync.json';
const GIST_DESC = 'Props Live : synchronisation de mes paris (ne pas supprimer)';
let sync = Object.assign({ token: null, gistId: null, login: null, at: 0, error: null, deleted: {} }, load(SYNC_KEY, {}));
let syncSnap = null; // empreinte de chaque pari au dernier enregistrement
let syncBusy = false, syncPushTimer = null;
const saveSync = () => { try { localStorage.setItem(SYNC_KEY, JSON.stringify(sync)); } catch { /* plein */ } };
const betPrint = b => JSON.stringify([b.gameId, b.athleteId, b.stat, b.side, b.line]);
const betStamp = b => b.updatedAt || b.created || 0;

// Anti-doublon : un même pari (match, joueur, stat, plus/moins, ligne) n'apparaît qu'une fois.
const betKey = b => [b.gameId, b.athleteId, b.stat, b.side, Number(b.line)].map(String).join('|');
const twinOf = (b, exceptId) => bets.find(x => x.id !== exceptId && betKey(x) === betKey(b));
// Retire les doublons déjà là (pari saisi deux fois, ou une fois sur le PC et une fois sur le téléphone).
// On garde le plus ancien : chaque appareil fait le même choix, et la suppression se synchronise.
function dedupeBets() {
  const keep = new Map();
  const oldest = [...bets].sort((a, c) => (a.created || 0) - (c.created || 0) || String(a.id).localeCompare(String(c.id)));
  for (const b of oldest) {
    const first = keep.get(betKey(b));
    if (first) first.n = { ...(b.n || {}), ...(first.n || {}) }; // alertes déjà envoyées : pas de rappel
    else keep.set(betKey(b), b);
  }
  const removed = bets.length - keep.size;
  if (removed) { const kept = new Set(keep.values()); bets = bets.filter(b => kept.has(b)); }
  return removed;
}

// Appelé à chaque enregistrement : date les paris créés ou modifiés, note les suppressions.
function trackBetChanges() {
  const now = Date.now(), next = {};
  let changed = false;
  for (const b of bets) {
    next[b.id] = betPrint(b);
    if (!b.updatedAt) b.updatedAt = b.created || now;
    if (syncSnap && syncSnap[b.id] !== next[b.id]) { b.updatedAt = now; changed = true; }
  }
  if (syncSnap) for (const id of Object.keys(syncSnap)) if (!next[id]) { sync.deleted[id] = now; changed = true; }
  syncSnap = next;
  if (changed && sync.gistId) {
    saveSync();
    clearTimeout(syncPushTimer);
    syncPushTimer = setTimeout(() => syncNow(), 1500);
  }
}

async function gh(path, opts = {}) {
  const r = await fetch(`https://api.github.com${path}`, {
    ...opts,
    headers: { Authorization: `Bearer ${sync.token}`, Accept: 'application/vnd.github+json', ...(opts.body ? { 'Content-Type': 'application/json' } : {}) },
  });
  if (r.status === 401) throw new Error('clé refusée par GitHub (expirée ou supprimée ?)');
  if (r.status === 404) throw new Error('fichier de synchro introuvable');
  if (!r.ok) throw new Error(`GitHub ${r.status}`);
  return r.status === 204 ? null : r.json();
}

function syncPayload() {
  return {
    v: 1, updated: Date.now(),
    bets: bets.map(({ n, ...b }) => b),
    deleted: sync.deleted,
    myOdds: load('pl.myodds.v1', {}),
  };
}

// Fusionne la version distante dans celle de l'appareil ; renvoie true si les paris ont changé ici.
function mergeRemote(remote) {
  for (const [id, t] of Object.entries(remote.deleted || {})) if (!(sync.deleted[id] >= t)) sync.deleted[id] = t;
  const old = Date.now() - 60 * 864e5; // on oublie les suppressions de plus de 60 jours
  for (const [id, t] of Object.entries(sync.deleted)) if (t < old) delete sync.deleted[id];
  const byId = new Map(bets.map(b => [b.id, b]));
  for (const rb of remote.bets || []) {
    const lb = byId.get(rb.id);
    if (!lb || betStamp(rb) > betStamp(lb)) byId.set(rb.id, { ...rb, n: lb?.n || {} });
  }
  const merged = [...byId.values()].filter(b => !(sync.deleted[b.id] >= betStamp(b)));
  const print = list => list.map(b => b.id + betPrint(b) + betStamp(b)).sort().join('|');
  const odds = { ...(remote.myOdds || {}), ...load('pl.myodds.v1', {}) };
  try { localStorage.setItem('pl.myodds.v1', JSON.stringify(odds)); } catch { /* plein */ }
  if (print(merged) === print(bets)) return false;
  bets = merged;
  syncSnap = Object.fromEntries(bets.map(b => [b.id, betPrint(b)]));
  persist();
  if (dedupeBets()) persist(); // le même pari ajouté sur les deux appareils
  return true;
}

// Récupère la version distante, fusionne, puis renvoie la version fusionnée si elle diffère.
async function syncNow() {
  if (!sync.token || !sync.gistId || syncBusy) return;
  syncBusy = true;
  try {
    const g = await gh(`/gists/${sync.gistId}`);
    const f = g.files?.[GIST_FILE];
    let remote = { bets: [], deleted: {}, myOdds: {} };
    if (f) {
      const txt = f.truncated ? await (await fetch(f.raw_url)).text() : f.content;
      try { remote = JSON.parse(txt); } catch { /* fichier abîmé : on le réécrit */ }
    }
    const changedHere = mergeRemote(remote);
    const mine = syncPayload();
    const same = JSON.stringify([remote.bets, remote.deleted, remote.myOdds]) === JSON.stringify([mine.bets, mine.deleted, mine.myOdds]);
    if (!same) await gh(`/gists/${sync.gistId}`, { method: 'PATCH', body: JSON.stringify({ files: { [GIST_FILE]: { content: JSON.stringify(mine) } } }) });
    sync.at = Date.now();
    sync.error = null;
    if (changedHere) {
      if (state.view.name === 'board') renderBoardBody();
      refresh(true).then(schedule);
    }
  } catch (e) {
    sync.error = e.message;
  } finally {
    syncBusy = false;
    saveSync();
    const st = $('#s-sync-status');
    if (st) st.innerHTML = syncStatusText();
  }
}

// Première connexion : vérifie la clé, retrouve (ou crée) le fichier secret, puis synchronise.
async function connectSync(token) {
  sync.token = token.trim();
  const user = await gh('/user');
  let gist = null;
  for (let page = 1; page <= 5 && !gist; page++) {
    const list = await gh(`/gists?per_page=100&page=${page}`);
    gist = list.find(x => x.files?.[GIST_FILE]);
    if (list.length < 100) break;
  }
  if (!gist) {
    gist = await gh('/gists', { method: 'POST', body: JSON.stringify({ description: GIST_DESC, public: false, files: { [GIST_FILE]: { content: JSON.stringify(syncPayload()) } } }) });
  }
  Object.assign(sync, { login: user.login, gistId: gist.id, error: null });
  saveSync();
  await syncNow();
}

function syncStatusText() {
  if (!sync.gistId) return 'Tes paris restent sur cet appareil. Connecte ton compte GitHub pour les retrouver sur le PC et le téléphone.';
  if (sync.error) return `<span class="neg">Synchro en échec : ${esc(sync.error)}</span>`;
  const when = sync.at ? new Date(sync.at).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) : '…';
  return `Connecté au compte <b>${esc(sync.login || 'GitHub')}</b> · dernière synchro ${when}`;
}

// Anti-doublon des alertes : sur Android il est partagé avec le service en arrière-plan.
const claim = key => {
  if (ANDROID) { try { return ANDROID.claim(key); } catch { return false; } }
  if (cache.seen[key]) return false;
  cache.seen[key] = 1;
  return true;
};


/* ---------------------------------------------------------------- bet logic */
function elapsedMin(g) {
  if (g.state !== 'in') return g.state === 'post' ? 48 : 0;
  if (g.sname === 'STATUS_HALFTIME') return 24;
  let rem = 0;
  const c = String(g.clock || '0');
  if (c.includes(':')) { const [m, s] = c.split(':'); rem = (+m || 0) + (+s || 0) / 60; } else rem = (parseFloat(c) || 0) / 60;
  if (g.sname === 'STATUS_END_PERIOD') rem = 0;
  const p = g.period || 1;
  return p <= 4 ? (p - 1) * 12 + (12 - rem) : 48 + (p - 5) * 5 + (5 - rem);
}

function evaluate(b) {
  const g = cache.games[b.gameId];
  const p = cache.players[b.gameId]?.[b.athleteId];
  const value = p?.s ? STAT[b.stat].f(p.s) : 0;
  const L = b.line, over = b.side === 'over';
  const target = Math.floor(L) + 1;   // valeur qu'il faut atteindre pour un « plus de »
  const maxUnder = Math.ceil(L) - 1;  // valeur max autorisée pour un « moins de »
  let status;
  if (!g) status = 'pre';
  else if (VOID_STATUS.includes(g.sname)) status = 'void';
  else {
    const final = g.state === 'post';
    if (final && (!p || p.dnp || !p.s)) status = 'void';
    else if (over) status = value > L ? 'won' : final ? (value === L ? 'push' : 'lost') : null;
    else status = value > L ? 'lost' : final ? (value === L ? 'push' : 'won') : null;
    if (!status) status = g.state === 'in' ? 'live' : 'pre';
  }
  return { value, status, g, p, target, maxUnder };
}

const anyLive = () => bets.some(b => cache.games[b.gameId]?.state === 'in');
const isDone = st => ['won', 'lost', 'push', 'void'].includes(st);

/* ---------------------------------------------------------------- live engine */
const fetchedAt = {};
const prevValues = {};
const flashes = {};
let lastOk = 0, lastErr = false, busy = false, timer = null;

async function refresh(force = false) {
  if (busy) return;
  busy = true;
  try {
    const now = Date.now();
    const ids = [...new Set(bets.map(b => b.gameId))];
    const due = ids.filter(id => {
      const g = cache.games[id];
      if (!g) return true;
      if (g.done) return false;
      if (force) return true;
      const last = fetchedAt[id] || 0;
      if (g.state === 'in') return true;
      if (g.state === 'post') return now - last > 60e3;
      const start = new Date(g.date).getTime();
      return start - now < 3 * 60e3 || now - last > 5 * 60e3; // avant-match : toutes les 5 min, puis en continu
    });
    if (!due.length) { if (!lastOk) lastOk = now; lastErr = false; return; }

    const res = await Promise.allSettled(due.map(id => getJSON(`${API}/summary?event=${id}`)));
    let ok = 0;
    res.forEach((r, i) => {
      if (r.status !== 'fulfilled') return;
      try { applySummary(due[i], parseSummary(r.value)); ok++; fetchedAt[due[i]] = now; } catch (e) { console.warn(e); }
    });
    lastErr = ok === 0;
    if (ok) lastOk = Date.now();
    detectChanges();
    persist();
  } finally {
    busy = false;
    if (state.view.name === 'board') renderBoardBody();
    updateSync();
  }
}

function applySummary(id, { game, players, injuries }) {
  const prev = cache.games[id];
  if (game.state === 'post') {
    game.postSince = prev?.postSince || Date.now();
    const old = Date.now() - new Date(game.date).getTime() > 5 * 3600e3;
    // On continue à interroger 15 min après la fin (corrections de stats), puis on fige.
    if (old || Date.now() - game.postSince > 15 * 60e3) game.done = true;
  }
  cache.games[id] = game;
  const wanted = new Set(bets.filter(b => b.gameId === id).map(b => b.athleteId));
  const keep = cache.players[id] || {};
  const inj = {};
  for (const a of wanted) {
    if (players[a]) keep[a] = players[a];
    if (injuries[a]) inj[a] = injuries[a];
  }
  cache.players[id] = keep;
  cache.injuries[id] = inj;
}

// « 1 point », « 2 rebonds »…
function nearText(left, stat) {
  const words = { PTS: ['point', 'points'], REB: ['rebond', 'rebonds'], AST: ['passe', 'passes'], '3PM': ['panier à 3', 'paniers à 3'], STL: ['interception', 'interceptions'], BLK: ['contre', 'contres'] };
  const w = words[stat];
  return w ? `${left} ${left > 1 ? w[1] : w[0]}` : `${left} (${STAT[stat]?.unit || stat})`;
}
// « Q4 3:12 », « Mi-temps »…
function clockText(g) {
  if (g.sname === 'STATUS_HALFTIME') return 'Mi-temps';
  const per = g.period <= 4 ? `Q${g.period}` : g.period === 5 ? 'Prol.' : `Prol. ${g.period - 4}`;
  return g.sname === 'STATUS_END_PERIOD' ? `Fin ${per}` : `${per} ${g.clock}`;
}

function detectChanges() {
  const now = Date.now();
  const alerted = new Set();
  const scored = [];
  for (const b of bets) {
    const ev = evaluate(b);
    const prev = prevValues[b.id];
    // Pari déjà joué (ligne dépassée avant ce panier) : plus d'alerte, on se concentre sur les autres.
    // Le panier qui fait passer la ligne a déjà son alerte « Pari validé », d'où le seul statut « live » ici.
    if (prev != null && ev.value > prev && !(prev > b.line)) {
      flashes[b.id] = { d: ev.value - prev, until: now + 6000 };
      if (ev.g?.state === 'in' && ev.status === 'live') scored.push({ b, ev, d: ev.value - prev });
    }
    prevValues[b.id] = ev.value;

    const g = ev.g;
    if (!g) continue;
    const fresh = g.state === 'in' || (g.state === 'post' && !g.done && now - (g.postSince || now) < 10 * 60e3);
    const st = STAT[b.stat];
    const line = `${b.side === 'over' ? 'Plus' : 'Moins'} de ${fmt(b.line)} ${st.unit}`;
    // Résultat du pari (clé identique côté Android : Engine.detect)
    if (isDone(ev.status) && fresh && claim(`${b.gameId}:${b.id}:${b.stat}${b.side}${fmt(b.line)}:${ev.status}`)) {
      const t = { won: '✅ Pari validé', lost: '❌ Pari perdu', push: '↩︎ Remboursé', void: '⚪ Pari annulé' }[ev.status];
      notify(`${t} · ${b.name}`, `${ev.value} ${st.unit} — ${line}`, ev.status);
    }
    // « Presque » : il ne manque plus que 1 ou 2 pour valider un « plus de » (clé identique côté Android)
    const left = ev.target - ev.value;
    if (g.state === 'in' && ev.status === 'live' && b.side === 'over' && left >= 1 && left <= 2
        && claim(`${b.gameId}:${b.id}:${b.stat}${fmt(b.line)}:near`)) {
      notify(`🔥 ${b.name} : plus que ${nearText(left, b.stat)} !`, `${ev.value} / ${fmt(b.line)} ${st.unit} · ${clockText(g)}`, 'warn');
    }
    // Alertes fautes (une seule fois par joueur et par match)
    const pf = ev.p?.s?.PF || 0;
    if (g.state === 'in' && !alerted.has(b.athleteId)) {
      const key5 = `${b.gameId}:${b.athleteId}:f5`, key6 = `${b.gameId}:${b.athleteId}:f6`;
      if ((pf >= 6 || ev.p?.ej) && claim(key6)) {
        claim(key5); alerted.add(b.athleteId);
        notify(`🟥 ${b.name} exclu`, `${pf} fautes · ${ev.p?.s?.PTS ?? 0} pts`, 'lost');
      } else if (pf === 5 && claim(key5)) {
        alerted.add(b.athleteId);
        notify(`⚠️ ${b.name} : 5 fautes`, `Risque d'exclusion · ${ev.p?.s?.PTS ?? 0} pts`, 'warn');
      }
    }
  }
  if (scored.length) announceScores(scored);
}

/* ---------------------------------------------------------------- paniers marqués */
// Quand un joueur suivi marque : bandeau en haut de l'écran (si sa carte n'est pas visible)
// et ligne « Derniers paniers » en haut de Mes paris. Toucher l'un ou l'autre amène au pari.
const scoreFeed = []; // { betId, name, d, unit, at }

function announceScores(scored) {
  const seen = new Set();
  for (const { b, ev, d } of scored) {
    if (seen.has(b.athleteId)) continue; // plusieurs paris sur le même joueur : un seul bandeau
    seen.add(b.athleteId);
    const unit = STAT[b.stat].unit;
    scoreFeed.unshift({ betId: b.id, name: b.name, d, unit, at: Date.now() });
    if (betCardVisible(b.id)) continue;
    const el = toast(`<b>🏀 +${d} ${esc(unit)} · ${esc(b.name)}</b><span>${ev.value} / ${fmt(b.line)} ${esc(unit)} · ${esc(clockText(ev.g))} — touche pour voir</span>`, 'score', 4000);
    el.addEventListener('click', () => { el.remove(); goToBet(b.id); });
  }
  scoreFeed.splice(10);
  renderScoreFeed();
}

function betCardVisible(id) {
  if (state.view.name !== 'board' || document.hidden) return false;
  const el = document.querySelector(`.bet[data-id="${CSS.escape(id)}"]`);
  if (!el || el.closest('.game.folded')) return false;
  const r = el.getBoundingClientRect(), top = ($('.tabs')?.getBoundingClientRect().bottom || 110);
  return r.top >= top && r.bottom <= window.innerHeight;
}

// Amène à la carte du pari (depuis n'importe quel onglet) et la fait briller
function goToBet(id) {
  const show = () => {
    const el = document.querySelector(`.bet[data-id="${CSS.escape(id)}"]`);
    if (!el) return;
    const sec = el.closest('.game.folded');
    if (sec) { setFold(sec.dataset.game, false); setTimeout(show, 320); return; } // on ouvre le tiroir d'abord
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.remove('pulse');
    void el.offsetWidth; // relance l'animation
    el.classList.add('pulse');
  };
  if (state.view.name === 'board') show();
  else { goHome(); setTimeout(show, 450); }
}

const agoText = t => { const s = Math.round((Date.now() - t) / 1000); return s < 60 ? `${Math.max(s, 1)} s` : `${Math.floor(s / 60)} min`; };

function renderScoreFeed() {
  const el = $('#score-feed');
  if (!el) return;
  const recent = scoreFeed.filter(e => Date.now() - e.at < 10 * 60e3 && bets.some(b => b.id === e.betId)).slice(0, 4);
  el.innerHTML = recent.length ? `<span class="sf-title">🏀 Derniers paniers</span>${recent.map(e =>
    `<button class="sf-chip" data-act="goto-bet" data-id="${esc(e.betId)}"><b>+${e.d}</b> ${esc(e.name.split(' ').slice(-1)[0])}<small>${agoText(e.at)}</small></button>`).join('')}` : '';
  el.hidden = !recent.length;
}
setInterval(renderScoreFeed, 15000);

function schedule() {
  clearTimeout(timer);
  if (document.hidden && !settings.notif) return; // en arrière-plan sans notifications : pause (économie data/batterie)
  let ms = settings.interval * 1000;
  if (!anyLive()) ms = Math.max(ms, 30000);
  if (document.hidden) ms = Math.max(ms, 30000);
  timer = setTimeout(async () => { await refresh(); schedule(); }, ms);
}

/* ---------------------------------------------------------------- épuration automatique */
// Un pari terminé disparaît de « Mes paris » 4 h avant le premier match de la soirée NBA suivante.
// Une soirée NBA = une date à l'heure de New York (c'est ainsi que la NBA découpe ses journées) :
// les paris d'un match fini restent visibles tant que la même soirée continue.
const CLEAN_BEFORE = 4 * 3600e3;
const nbaDay = t => new Date(t).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
let upcomingCache = { at: 0, starts: [] };

async function upcomingStarts() {
  if (Date.now() - upcomingCache.at < 30 * 60e3) return upcomingCache.starts;
  const first = await getJSON(`${API}/scoreboard`);
  const days = [first];
  if (first.day?.date) {
    for (const n of [1, 2]) {
      days.push(await getJSON(`${API}/scoreboard?dates=${shiftDay(first.day.date, n).replace(/-/g, '')}`).catch(() => ({})));
    }
  }
  const starts = days.flatMap(d => (d.events || []).filter(e => e.status?.type?.state === 'pre').map(e => Date.parse(e.date)))
    .filter(Number.isFinite).sort((a, b) => a - b);
  upcomingCache = { at: Date.now(), starts };
  return starts;
}

async function autoClean() {
  if (settings.autoClean === false || !bets.length) return;
  const finished = bets.filter(b => {
    const ev = evaluate(b);
    return isDone(ev.status) && (ev.g?.state === 'post' || VOID_STATUS.includes(ev.g?.sname));
  });
  if (!finished.length) return;
  let starts;
  try { starts = await upcomingStarts(); } catch { return; } // hors ligne : on réessaiera
  const now = Date.now();
  const gone = new Set(finished.filter(b => {
    const night = nbaDay(new Date(b.date).getTime());
    const nextNight = starts.find(t => nbaDay(t) > night);
    return nextNight && now >= nextNight - CLEAN_BEFORE;
  }).map(b => b.id));
  if (!gone.size) return;
  bets = bets.filter(b => !gone.has(b.id));
  persist();
  if (state.view.name === 'board') renderBoardBody();
  const n = gone.size, s = n > 1 ? 's' : '';
  toast(`<b>Page épurée</b><span>${n} pari${s} terminé${s} retiré${s} avant les matchs de ce soir.</span>`);
}

/* ---------------------------------------------------------------- notifications & co */
function toast(html, kind = '', ms = 4800) {
  const box = $('#toasts');
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.innerHTML = html;
  box.appendChild(el);
  setTimeout(() => el.classList.add('out'), ms);
  setTimeout(() => el.remove(), ms + 500);
  return el;
}

async function notify(title, body, kind) {
  toast(`<b>${esc(title)}</b><span>${esc(body)}</span>`, kind);
  if (ANDROID) { // appli ouverte : le bandeau suffit, le service envoie les notifications quand elle est fermée
    if (settings.notif) try { ANDROID.vibrate(kind); } catch { /* ignore */ }
    return;
  }
  try { navigator.vibrate?.(kind === 'won' ? [80, 60, 80, 60, 180] : [220]); } catch { /* ignore */ }
  if (settings.notif && 'Notification' in window && Notification.permission === 'granted') {
    try {
      const reg = await navigator.serviceWorker?.getRegistration();
      reg?.showNotification(title, { body, icon: 'icons/icon-192.png', badge: 'icons/badge-96.png', tag: title, vibrate: [120, 60, 120] });
    } catch { /* ignore */ }
  }
}

let wakeLock = null;
async function applyWakeLock() {
  if (ANDROID) { try { ANDROID.keepScreenOn(!!settings.wake); } catch { /* ignore */ } return; }
  if (settings.wake && !document.hidden && 'wakeLock' in navigator) {
    if (!wakeLock) { try { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); } catch { /* refusé */ } }
  } else if (wakeLock) { wakeLock.release(); wakeLock = null; }
}

let installEvt = null;
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvt = e; renderInstall(); });
window.addEventListener('appinstalled', () => { installEvt = null; renderInstall(); });

/* ---------------------------------------------------------------- navigation */
const state = { view: { name: 'board' }, day: null, dayGames: null, q: '', sheetOpen: false };
const app = $('#app');

function navigate(view) {
  const depth = (history.state?.depth || 0) + 1;
  history.pushState({ v: view, depth }, '');
  state.view = view;
  render();
  window.scrollTo(0, 0);
}
function goBack() { if ((history.state?.depth || 0) > 0) history.back(); else { state.view = { name: 'board' }; render(); } }
function goHome() { const d = history.state?.depth || 0; if (d > 0) history.go(-d); }

window.addEventListener('popstate', e => {
  const s = e.state || { v: { name: 'board' }, depth: 0 };
  if (s.sheet && !state.sheetOpen) { history.back(); return; }
  if (!s.sheet && state.sheetOpen) hideSheet();
  const changed = JSON.stringify(s.v) !== JSON.stringify(state.view);
  state.view = s.v;
  if (changed) render();
});

function render() {
  const v = state.view.name;
  if (v === 'games') renderGames();
  else if (v === 'players') renderPlayers(state.view.gameId);
  else if (v === 'tips') renderTips();
  else if (v === 'history') renderHistory();
  else if (v === 'foot') renderFoot();
  else renderBoard();
}

/* ---------------------------------------------------------------- board */
function renderBoard() {
  app.innerHTML = `
    <header class="bar">
      <div class="brand">${ICON.ball}<span>Props <em>Live</em></span></div>
      <div class="bar-actions">
        <span id="sync" class="sync"></span>
        <button class="icon-btn" data-act="refresh" aria-label="Actualiser">${ICON.refresh}</button>
        <button class="icon-btn" data-act="settings" aria-label="Réglages">${ICON.gear}</button>
      </div>
    </header>
    ${tabsHTML('board')}
    <div id="install-slot"></div>
    <div id="score-feed" class="score-feed" hidden></div>
    <main id="board" class="board"></main>
    <button class="fab" data-act="add" aria-label="Ajouter un pari">${ICON.plus}<span>Ajouter</span></button>`;
  renderInstall();
  renderScoreFeed();
  renderBoardBody();
  updateSync();
}

// Version de ce code, inscrite par GitHub Actions au moment de la publication (identique à version.json)
const BUILD = '__BUILD__';
// Site web : si une version plus récente est en ligne (page restée ouverte, mémoire du navigateur),
// on recharge. Sur Android, c'est l'appli qui télécharge les nouvelles versions.
async function checkWebUpdate() {
  if (ANDROID || BUILD.startsWith('__')) return;
  try {
    const r = await fetch(`version.json?t=${Date.now()}`, { cache: 'no-store' });
    const { version } = await r.json();
    if (!version || version === BUILD || sessionStorage.getItem('pl.reloadFor') === version) return;
    sessionStorage.setItem('pl.reloadFor', version); // une seule tentative par version
    if (state.view.name !== 'games' && state.view.name !== 'players' && !state.sheetOpen) location.reload();
    else toast(`<b>Nouvelle version disponible</b><span>Elle s'appliquera au prochain chargement.</span><button class="btn small primary" style="margin-top:8px" onclick="location.reload()">Recharger</button>`, 'won');
  } catch { /* hors ligne */ }
}

// Nouvel APK publié sur GitHub ? (l'interface, elle, se met à jour toute seule)
const APK_URL ='https://github.com/dadhino77/props-live/releases/latest/download/props-live.apk';
let apkUpdate = null;
async function checkApkUpdate() {
  if (!ANDROID || typeof ANDROID.appVersion !== 'function') return;
  const c = load('pl.apkcheck', {});
  let tag = c.tag;
  if (!c.at || Date.now() - c.at > 12 * 3600e3) {
    try {
      tag = (await getJSON('https://api.github.com/repos/dadhino77/props-live/releases/latest')).tag_name;
      localStorage.setItem('pl.apkcheck', JSON.stringify({ at: Date.now(), tag }));
    } catch { return; }
  }
  const parts = v => String(v || '').replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0);
  if (tag && isNewer(parts(tag), parts(ANDROID.appVersion()))) { apkUpdate = tag; renderInstall(); }
}
// Version de l'appli Android installée au moins égale à v ? (fonctions natives disponibles)
function nativeAtLeast(v) {
  if (!ANDROID || typeof ANDROID.appVersion !== 'function') return false;
  const parts = x => String(x || '').replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0);
  return !isNewer(parts(v), parts(ANDROID.appVersion()));
}
function isNewer(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  }
  return false;
}

function renderInstall() {
  const slot = $('#install-slot');
  if (!slot) return;
  if (ANDROID && apkUpdate) { // le widget ou les notifications ont changé : nouvel APK à installer
    slot.innerHTML = `<div class="install"><span>Nouvelle version de l'appli (${esc(apkUpdate)}) pour le widget et les alertes</span><a class="btn small primary" href="${APK_URL}">Télécharger</a></div>`;
    return;
  }
  // Juste après une mise à jour de l'APK : certains écrans d'accueil Android retirent alors le widget.
  const appV = ANDROID && typeof ANDROID.appVersion === 'function' ? ANDROID.appVersion() : '';
  const seenV = localStorage.getItem('pl.lastAppVersion');
  if (appV && !seenV) localStorage.setItem('pl.lastAppVersion', appV); // premier lancement : rien à signaler
  else if (appV && seenV !== appV) {
    let canPin = false;
    try { canPin = ANDROID.canPinWidget(); } catch { /* ignore */ }
    slot.innerHTML = `<div class="install"><span>Appli mise à jour (${esc(appV)}). Le widget a disparu de ton écran d'accueil ?</span><span class="install-actions"><button class="btn small ghost" data-act="appv-ok">Non</button>${canPin ? '<button class="btn small primary" data-act="widget-readd">Le remettre</button>' : ''}</span></div>`;
    return;
  }
  if (ANDROID) { // proposer le widget tant qu'il n'est pas posé
    let show = false;
    try { show = bets.length > 0 && !settings.widgetHintOff && ANDROID.canPinWidget() && ANDROID.widgetCount() === 0; } catch { /* ignore */ }
    slot.innerHTML = show ? `<div class="install"><span>Ajoute le widget sur ton écran d'accueil</span><span class="install-actions"><button class="btn small ghost" data-act="widget-off">Plus tard</button><button class="btn small primary" data-act="widget">Ajouter</button></span></div>` : '';
    return;
  }
  // Site ouvert sur un téléphone Android (hors appli) : proposer l'appli, avec widget et alertes écran éteint
  if (/Android/i.test(navigator.userAgent) && !settings.apkHintOff) {
    slot.innerHTML = `<div class="install"><span>Installe l'appli Android : widget et alertes même écran éteint</span><span class="install-actions"><button class="btn small ghost" data-act="apk-off">Plus tard</button><a class="btn small primary" href="${APK_URL}">Télécharger</a></span></div>`;
    return;
  }
  slot.innerHTML = installEvt ? `<div class="install"><span>Installe l'app sur ton écran d'accueil</span><button class="btn small" data-act="install">Installer</button></div>` : '';
}

// Matchs repliés en « tiroir » dans Mes paris (toucher l'en-tête du match), gardés d'une ouverture à l'autre.
const FOLD_KEY = 'pl.fold.v1';
let folds = load(FOLD_KEY, {});
const saveFolds = () => { try { localStorage.setItem(FOLD_KEY, JSON.stringify(folds)); } catch { /* plein */ } };
const PEEK_UNIT = { PTS: 'pts', REB: 'reb', AST: 'pd', '3PM': '3pts', PRA: 'P+R+P', PR: 'P+R', PA: 'P+Pd', RA: 'R+Pd', STL: 'int', BLK: 'ctr' };
const shortName = n => n.split(' ').slice(1).join(' ') || n;

// Aperçu d'une ligne par pari quand le match est replié : « Brown 12/19,5 pts »
function foldPeek(list, evals) {
  return list.map(b => {
    const ev = evals.get(b.id), u = PEEK_UNIT[b.stat] || STAT[b.stat].unit;
    const txt = ev.status === 'pre' && !ev.p?.s
      ? `${b.side === 'over' ? '+' : '−'}${fmt(b.line)} ${u}`
      : `${ev.value}/${fmt(b.line)} ${u}${b.side === 'under' ? ' (moins)' : ''}`;
    return `<span class="peek ${ev.status}">${esc(shortName(b.name))} <b>${txt}</b></span>`;
  }).join('');
}

function setFold(id, folded) {
  if (folded) folds[id] = 1; else delete folds[id];
  saveFolds();
  const sec = document.querySelector(`.game[data-game="${CSS.escape(id)}"]`);
  if (sec) {
    sec.classList.toggle('folded', folded);
    sec.querySelector('[data-act="fold"]')?.setAttribute('aria-expanded', String(!folded));
  }
  updateFoldAll();
}
function updateFoldAll() {
  const btn = $('#fold-all');
  if (!btn) return;
  const secs = [...document.querySelectorAll('.game[data-game]')];
  const allFolded = secs.length && secs.every(s => s.classList.contains('folded'));
  btn.dataset.fold = allFolded ? '0' : '1';
  btn.innerHTML = `${ICON.chev}${allFolded ? 'Tout déplier' : 'Tout replier'}`;
  btn.classList.toggle('up', !allFolded);
}

function renderBoardBody() {
  const el = $('#board');
  if (!el) return;
  $('.fab')?.toggleAttribute('hidden', !bets.length);
  if (!bets.length) {
    el.innerHTML = `
      <div class="empty">
        <div class="empty-ball">${ICON.ball}</div>
        <h2>Aucun pari suivi</h2>
        <p>Ajoute les joueurs sur lesquels tu as parié : leurs stats se mettront à jour en direct pendant le match.</p>
        <button class="btn primary" data-act="add">${ICON.plus} Ajouter un pari</button>
        <button class="btn ghost" data-act="import">${ICON.ticket} Importer un ticket</button>
      </div>`;
    return;
  }
  const evals = new Map(bets.map(b => [b.id, evaluate(b)]));
  const groups = {};
  for (const b of bets) (groups[b.gameId] ||= []).push(b);
  const rank = { in: 0, pre: 1, post: 2 };
  const ids = Object.keys(groups).sort((x, y) => {
    const gx = cache.games[x], gy = cache.games[y];
    const rx = rank[gx?.state] ?? 1, ry = rank[gy?.state] ?? 1;
    if (rx !== ry) return rx - ry;
    const dx = new Date(gx?.date || groups[x][0].date), dy = new Date(gy?.date || groups[y][0].date);
    return rx === 2 ? dy - dx : dx - dy;
  });

  for (const id of Object.keys(folds)) if (!groups[id]) { delete folds[id]; saveFolds(); }

  const count = { live: 0, pre: 0, won: 0, lost: 0 };
  for (const ev of evals.values()) if (ev.status in count) count[ev.status]++;
  const chips = [
    count.live && `<span class="sum live"><i></i>${count.live} en direct</span>`,
    count.pre && `<span class="sum pre"><i></i>${count.pre} à venir</span>`,
    count.won && `<span class="sum won"><i></i>${count.won} validé${count.won > 1 ? 's' : ''}</span>`,
    count.lost && `<span class="sum lost"><i></i>${count.lost} perdu${count.lost > 1 ? 's' : ''}</span>`,
  ].filter(Boolean).join('');

  const foldAll = ids.length > 1 ? `<button class="fold-all" id="fold-all" data-act="fold-all"></button>` : '';
  el.innerHTML = `<div class="summary">${chips}${foldAll}</div>` + ids.map(id => {
    // Paris encore ouverts d'abord, puis validés, remboursés/annulés, perdus
    const order = { live: 0, pre: 0, won: 1, push: 2, void: 2, lost: 3 };
    const list = groups[id].slice().sort((a, b) =>
      order[evals.get(a.id).status] - order[evals.get(b.id).status] || a.name.localeCompare(b.name) || a.created - b.created);
    const g = cache.games[id];
    const folded = !!folds[id];
    return `<section class="game ${g?.state === 'in' ? 'is-live' : ''} ${folded ? 'folded' : ''}" data-game="${esc(id)}">
      <div class="game-toggle" data-act="fold" data-id="${esc(id)}" role="button" aria-expanded="${!folded}">
        ${g ? gameHead(g) : `<div class="game-head"><span class="muted">${esc(list[0].matchup)}</span><span class="gh-chev">${ICON.chev}</span></div>`}
        <div class="fold-peek">${foldPeek(list, evals)}</div>
      </div>
      <div class="bets-wrap"><div class="bets">${list.map(b => betCard(b, evals.get(b.id))).join('')}</div></div>
    </section>`;
  }).join('');
  updateFoldAll();
}

function statusHTML(g) {
  if (VOID_STATUS.includes(g.sname)) return `<span class="gs-final">${g.sname === 'STATUS_POSTPONED' ? 'Reporté' : 'Annulé'}</span>`;
  if (g.state === 'pre') { const k = kickoff(g.date); return `<span class="gs-pre"><b>${k.time}</b><small>${k.day}</small></span>`; }
  if (g.state === 'post') return `<span class="gs-final">${g.period > 4 ? 'Terminé (prol.)' : 'Terminé'}</span>`;
  const per = p => p <= 4 ? `Q${p}` : p === 5 ? 'Prol.' : `Prol. ${p - 4}`;
  let txt;
  if (g.sname === 'STATUS_HALFTIME') txt = 'Mi-temps';
  else if (g.sname === 'STATUS_END_PERIOD') txt = `Fin ${per(g.period)}`;
  else txt = `${per(g.period)} · ${esc(g.clock)}`;
  return `<span class="gs-live"><i class="live-dot"></i>${txt}</span>`;
}

function gameHead(g) {
  const [a, h] = g.teams;
  const score = g.state !== 'pre' && a.score != null;
  const leadA = score && a.score > h.score, leadH = score && h.score > a.score;
  const margin = score ? Math.abs(a.score - h.score) : 0;
  const blowout = g.state === 'in' && g.period >= 3 && margin >= 20 ? `<span class="tag warn">Écart ${margin}</span>` : '';
  return `<div class="game-head">
    <div class="gh-team ${leadA ? 'lead' : ''}"><img src="${logo(a.logo)}" alt="" loading="lazy"><span class="abbr">${esc(a.abbr)}</span>${score ? `<b class="score">${a.score}</b>` : ''}</div>
    <div class="gh-mid">${statusHTML(g)}${blowout}<span class="gh-chev">${ICON.chev}</span></div>
    <div class="gh-team right ${leadH ? 'lead' : ''}">${score ? `<b class="score">${h.score}</b>` : ''}<span class="abbr">${esc(h.abbr)}</span><img src="${logo(h.logo)}" alt="" loading="lazy"></div>
  </div>`;
}

function statCells(b, s) {
  const uses = new Set(STAT[b.stat].uses);
  const cells = [
    ['MIN', 'MIN', s.MIN], ['PTS', 'PTS', s.PTS], ['REB', 'REB', s.REB], ['AST', 'PD', s.AST],
    ['FG', 'TIRS', `${s.fgm}/${s.fga}`], ['3P', '3PT', `${s.tpm}/${s.tpa}`], ['FT', 'LF', `${s.ftm}/${s.fta}`], ['PF', 'FTES', s.PF],
  ];
  if (b.stat === 'STL') cells.splice(6, 1, ['STL', 'INT', s.STL]);
  if (b.stat === 'BLK') cells.splice(6, 1, ['BLK', 'CTR', s.BLK]);
  return `<div class="cells">${cells.map(([k, l, v]) => {
    const cls = [uses.has(k) && 'hl', k === 'PF' && s.PF >= 5 && 'bad', k === 'PF' && s.PF === 4 && 'warn'].filter(Boolean).join(' ');
    return `<div class="cell ${cls}"><small>${l}</small><b>${v}</b></div>`;
  }).join('')}</div>`;
}

function betCard(b, ev) {
  const st = STAT[b.stat];
  const { value, status, g, p, target, maxUnder } = ev;
  const over = b.side === 'over';
  const s = p?.s;
  const inj = cache.injuries[b.gameId]?.[b.athleteId];

  // Barre de progression : remplissage jusqu'à la valeur qui fait basculer le pari
  const goal = over ? target : maxUnder + 1;
  const pct = Math.max(0, Math.min(100, (value / Math.max(goal, 1)) * 100));

  let note = '';
  if (status === 'won') note = over ? `Ligne dépassée (+${fmt(Math.round((value - b.line) * 10) / 10)})` : `Resté sous la ligne`;
  else if (status === 'lost') note = over ? `Il a manqué ${target - value}` : `Ligne dépassée`;
  else if (status === 'push') note = 'Pile sur la ligne';
  else if (status === 'void') note = g && VOID_STATUS.includes(g.sname) ? 'Match reporté' : "N'a pas joué";
  else if (status === 'pre') note = over ? `Objectif : <b>${target}</b> ${st.unit}` : `Max : <b>${maxUnder}</b> ${st.unit}`;
  else if (over) note = `Encore <b>${target - value}</b> ${st.unit}`;
  else note = maxUnder - value === 0 ? `<b>À la limite</b>` : `Marge : <b>${maxUnder - value}</b> ${st.unit}`;

  let proj = '';
  if (status === 'live' && g && g.period <= 4) {
    const el = elapsedMin(g);
    if (el >= 6 && el < 48) proj = `<span class="proj">Rythme ≈ ${Math.round(value * 48 / el)}</span>`;
  }

  const pill = { live: 'En direct', pre: 'À venir', won: 'Validé', lost: 'Perdu', push: 'Remboursé', void: 'Annulé' }[status];
  const onCourt = g?.state === 'in' && p ? (p.on ? '<span class="court on">● En jeu</span>' : '<span class="court">Banc</span>') : '';
  const injTag = inj && g?.state !== 'post' ? `<span class="tag ${inj === 'Out' ? 'bad' : 'warn'}">${esc(INJ[inj] || inj)}</span>` : '';
  const fl = flashes[b.id] && flashes[b.id].until > Date.now() ? flashes[b.id] : null;

  return `<article class="bet st-${status} ${fl ? 'flash' : ''}" data-act="bet" data-id="${esc(b.id)}" tabindex="0">
    <img class="avatar" src="${headshot(b.athleteId)}" alt="" loading="lazy">
    <div class="bet-main">
      <div class="bet-name"><span class="pname">${esc(b.name)}</span><span class="team">${esc(b.teamAbbr)}</span>${onCourt}${injTag}</div>
      <div class="bet-line">${over ? 'Plus de' : 'Moins de'} <b>${fmt(b.line)}</b> ${esc(st.unit)}</div>
    </div>
    <div class="bet-val">
      ${fl ? `<span class="delta">+${fl.d}</span>` : ''}
      <span class="val">${value}</span><span class="of">/ ${fmt(b.line)}</span>
    </div>
    <div class="bet-bar ${over ? 'over' : 'under'}"><i style="width:${pct}%"></i></div>
    <div class="bet-foot"><span class="note">${note}</span>${proj}<span class="pill">${pill}</span></div>
    ${s ? statCells(b, s) : ''}
  </article>`;
}

function updateSync() {
  const el = $('#sync');
  if (!el) return;
  if (!bets.length) { el.textContent = ''; return; }
  const live = anyLive();
  const sec = lastOk ? Math.round((Date.now() - lastOk) / 1000) : null;
  el.className = 'sync' + (lastErr ? ' err' : live ? ' live' : '');
  if (lastErr) el.textContent = navigator.onLine ? 'Connexion…' : 'Hors ligne';
  else if (sec == null) el.textContent = '…';
  else if (sec < 5) el.textContent = live ? 'LIVE' : 'À jour';
  else el.textContent = sec < 60 ? `${sec} s` : `${Math.floor(sec / 60)} min`;
}
setInterval(updateSync, 1000);

/* ---------------------------------------------------------------- add: games list */
async function renderGames() {
  app.innerHTML = `
    <header class="bar">
      <button class="icon-btn" data-act="back" aria-label="Retour">${ICON.back}</button>
      <div class="bar-title">Ajouter un pari</div>
    </header>
    <div class="daynav">
      <button class="icon-btn" data-act="day" data-d="-1" aria-label="Jour précédent">${ICON.back}</button>
      <div><b id="daylabel">…</b><small>Heures affichées à l'heure locale</small></div>
      <button class="icon-btn flip" data-act="day" data-d="1" aria-label="Jour suivant">${ICON.back}</button>
    </div>
    <button class="import-row" data-act="import">${ICON.ticket}<div><b>Importer un ticket</b><small>Capture d'écran Betclic, Winamax… les paris s'ajoutent tout seuls</small></div><i>›</i></button>
    <label class="search">${ICON.search}<input id="q" type="search" placeholder="Chercher un joueur dans tous les matchs" autocomplete="off" enterkeyhint="search"></label>
    <main id="games" class="list"><div class="loading">Chargement des matchs…</div></main>`;
  const q = $('#q');
  q.value = state.q;
  let deb;
  q.addEventListener('input', () => { clearTimeout(deb); deb = setTimeout(() => { state.q = q.value; renderGameList(); }, 200); });
  await loadDay(state.day);
}

async function loadDay(day) {
  const list = $('#games');
  try {
    const d = await getJSON(`${API}/scoreboard${day ? `?dates=${day.replace(/-/g, '')}` : ''}`);
    state.day = d.day?.date || day;
    state.dayGames = (d.events || []).map(e => parseGame(e.id, e.competitions[0], e.status));
  } catch {
    if (list) list.innerHTML = `<div class="loading err">Impossible de charger les matchs. Vérifie ta connexion.<br><button class="btn small" data-act="retry-day">Réessayer</button></div>`;
    return;
  }
  if (state.view.name !== 'games') return;
  const lbl = $('#daylabel');
  if (lbl) lbl.textContent = dayLabel(state.day);
  renderGameList();
}

async function renderGameList() {
  const el = $('#games');
  if (!el || !state.dayGames) return;
  const q = norm(state.q).trim();
  if (q.length >= 2) return renderSearch(el, q);
  if (!state.dayGames.length) { el.innerHTML = `<div class="loading">Aucun match NBA ce jour-là.</div>`; return; }
  el.innerHTML = state.dayGames.map(g => {
    const n = bets.filter(b => b.gameId === g.id).length;
    const score = g.state !== 'pre';
    return `<button class="game-row" data-act="game" data-id="${g.id}">
      <div class="gr-teams">${g.teams.map(t => `
        <div class="gr-team"><img src="${logo(t.logo, 48)}" alt="" loading="lazy"><span>${esc(t.name)}</span>${score ? `<b>${t.score ?? ''}</b>` : ''}</div>`).join('')}
      </div>
      <div class="gr-side">${statusHTML(g)}${n ? `<span class="tag accent">${n} pari${n > 1 ? 's' : ''}</span>` : ''}</div>
    </button>`;
  }).join('');
}


async function renderSearch(el, q) {
  const teams = state.dayGames.flatMap(g => g.teams.map(t => ({ t, g })));
  if (teams.some(({ t }) => !rosters[t.id])) {
    el.innerHTML = `<div class="loading">Chargement des effectifs…</div>`;
    await Promise.allSettled(teams.map(({ t }) => getRoster(t.id)));
    if (norm(state.q).trim() !== q || state.view.name !== 'games') return;
  }
  const hits = [];
  for (const { t, g } of teams) {
    for (const p of rosters[t.id] || []) if (norm(p.name).includes(q)) hits.push({ p, t, g });
  }
  if (!hits.length) { el.innerHTML = `<div class="loading">Aucun joueur trouvé pour « ${esc(state.q)} » ce jour-là.</div>`; return; }
  el.innerHTML = hits.slice(0, 40).map(({ p, t, g }) => playerRow(p, g, `${esc(t.abbr)} · ${esc(g.teams[0].abbr)} @ ${esc(g.teams[1].abbr)}`)).join('');
}

function playerRow(p, g, sub) {
  const n = bets.filter(b => b.gameId === g.id && b.athleteId === p.id).length;
  const inj = p.inj ? `<span class="tag ${p.inj === 'Out' ? 'bad' : 'warn'}">${esc(INJ[p.inj] || p.inj)}</span>` : '';
  return `<button class="player-row" data-act="pick" data-aid="${p.id}" data-tid="${p.teamId}" data-gid="${g.id}">
    <img class="avatar sm" src="${headshot(p.id, 96)}" alt="" loading="lazy">
    <div class="pr-main"><span class="pname">${esc(p.name)}</span><small>${sub}</small></div>
    ${inj}${n ? `<span class="tag accent">${n} pari${n > 1 ? 's' : ''}</span>` : ''}
  </button>`;
}

/* ---------------------------------------------------------------- add: players of a game */
function findGame(id) { return state.dayGames?.find(g => g.id === id) || cache.games[id]; }

async function renderPlayers(gameId) {
  const g = findGame(gameId);
  if (!g) { goBack(); return; }
  const [a, h] = g.teams;
  app.innerHTML = `
    <header class="bar">
      <button class="icon-btn" data-act="back" aria-label="Retour">${ICON.back}</button>
      <div class="bar-title">${esc(a.abbr)} @ ${esc(h.abbr)}</div>
      <button class="btn small ghost" data-act="home">Terminé</button>
    </header>
    <label class="search">${ICON.search}<input id="pq" type="search" placeholder="Filtrer les joueurs" autocomplete="off"></label>
    <main id="players" class="list"><div class="loading">Chargement des effectifs…</div></main>`;
  $('#pq').addEventListener('input', renderPlayerList);
  await Promise.allSettled(g.teams.map(t => getRoster(t.id)));
  renderPlayerList();
}

function renderPlayerList() {
  const el = $('#players');
  if (!el || state.view.name !== 'players') return;
  const g = findGame(state.view.gameId);
  const q = norm($('#pq')?.value || '').trim();
  el.innerHTML = g.teams.map(t => {
    const roster = rosters[t.id];
    if (!roster) return `<div class="loading err">Effectif ${esc(t.abbr)} indisponible.</div>`;
    const list = roster.filter(p => !q || norm(p.name).includes(q));
    if (!list.length) return '';
    return `<h3 class="team-title"><img src="${logo(t.logo, 40)}" alt="">${esc(t.name)}</h3>` +
      list.map(p => playerRow(p, g, [p.jersey && `#${esc(p.jersey)}`, esc(p.pos)].filter(Boolean).join(' · '))).join('');
  }).join('') || `<div class="loading">Aucun joueur.</div>`;
}

/* ---------------------------------------------------------------- sheets */
function showSheet(html) {
  const bd = $('#sheet-backdrop'), sh = $('#sheet');
  sh.innerHTML = `<div class="grip"></div>${html}`;
  bd.hidden = false;
  requestAnimationFrame(() => bd.classList.add('open'));
  if (!state.sheetOpen) history.pushState({ v: state.view, depth: (history.state?.depth || 0) + 1, sheet: true }, '');
  state.sheetOpen = true;
}
function hideSheet() {
  const bd = $('#sheet-backdrop');
  state.sheetOpen = false;
  bd.classList.remove('open');
  setTimeout(() => { if (!state.sheetOpen) bd.hidden = true; }, 220);
}
function closeSheet() { if (history.state?.sheet) history.back(); else hideSheet(); }

$('#sheet-backdrop').addEventListener('click', e => { if (e.target.id === 'sheet-backdrop') closeSheet(); });

// Paliers des bookmakers : les boutons + et − sautent d'un palier à l'autre (on peut toujours taper une autre ligne).
// Points : 9,5 · 14,5 · 19,5 · 24,5 · 29,5 · 34,5 · 39,5… (10, 15, 20… points ou plus).
const RUNGS = { PTS: { first: 9.5, step: 5, quick: 7 } };
function stepLine(stat, cur, dir) {
  const r = RUNGS[stat];
  if (!r) return cur == null ? STAT[stat].def : Math.max(0.5, cur + dir);
  if (cur == null) return r.first;
  if (dir < 0 && cur < r.first) return Math.max(0.5, cur - 1); // ligne tapée sous le 1er palier
  const i = (cur - r.first) / r.step; // position de la ligne actuelle dans les paliers
  const next = dir > 0 ? Math.floor(i + 1e-9) + 1 : Math.ceil(i - 1e-9) - 1;
  return r.first + Math.max(0, next) * r.step;
}

function openBetSheet({ bet, player, game }) {
  const editing = !!bet;
  const d = editing ? { ...bet } : { stat: 'PTS', side: 'over', line: STAT.PTS.def }; // nouveau pari : 19,5 pts présélectionné
  const g = editing ? cache.games[bet.gameId] : game;
  const name = editing ? bet.name : player.name;
  const aid = editing ? bet.athleteId : player.id;
  const teamAbbr = editing ? bet.teamAbbr : g.teams.find(t => t.id === player.teamId)?.abbr;
  const matchup = g ? `${g.teams[0].abbr} @ ${g.teams[1].abbr}` : bet.matchup;
  const k = kickoff(g?.date || bet.date);

  let current = '';
  if (editing) {
    const ev = evaluate(bet);
    if (ev.p?.s) current = statCells(bet, ev.p.s);
  }

  showSheet(`
    <div class="sheet-player">
      <img class="avatar" src="${headshot(aid)}" alt="">
      <div><b>${esc(name)}</b><small>${esc(teamAbbr || '')} · ${esc(matchup)} · ${k.day} ${k.time}</small></div>
    </div>
    ${current}
    <div class="field-label">Statistique</div>
    <div class="chips" id="f-stat">${STATS.map(s => `<button type="button" class="chip ${d.stat === s.k ? 'on' : ''}" data-v="${s.k}">${s.label}</button>`).join('')}</div>
    <div class="field-label">Pari</div>
    <div class="seg" id="f-side">
      <button type="button" class="${d.side === 'over' ? 'on' : ''}" data-v="over">Plus de</button>
      <button type="button" class="${d.side === 'under' ? 'on' : ''}" data-v="under">Moins de</button>
    </div>
    <div class="field-label">Ligne</div>
    <div class="stepper">
      <button type="button" data-step="-1" aria-label="Moins 1">−</button>
      <input id="f-line" inputmode="decimal" autocomplete="off" placeholder="${fmt(STAT[d.stat].def)}" value="${d.line !== '' ? fmt(d.line) : ''}">
      <button type="button" data-step="1" aria-label="Plus 1">+</button>
    </div>
    <div class="rungs" id="f-rungs"></div>
    <div class="preview" id="f-preview"></div>
    <button class="btn primary block" id="f-save">${editing ? 'Enregistrer' : 'Ajouter le pari'}</button>
    ${editing ? `<button class="btn danger block ghost" id="f-del">Supprimer ce pari</button>` : ''}
  `);

  const sh = $('#sheet');
  const lineIn = $('#f-line', sh);
  const sheetTwin = L => (L == null ? null : twinOf({ gameId: g?.id ?? bet.gameId, athleteId: aid, stat: d.stat, side: d.side, line: L }, bet?.id));
  const preview = () => {
    const L = parseLine(lineIn.value);
    const st = STAT[d.stat];
    const twin = sheetTwin(L);
    const r = RUNGS[d.stat];
    $('#f-rungs', sh).innerHTML = !r ? '' : Array.from({ length: r.quick }, (_, j) => r.first + j * r.step)
      .map(v => `<button type="button" class="chip ${L === v ? 'on' : ''}" data-v="${v}">${fmt(v)}</button>`).join('');
    $('#f-preview', sh).innerHTML = L == null ? '' :
      `${esc(name)} · <b>${d.side === 'over' ? 'Plus' : 'Moins'} de ${fmt(L)} ${esc(st.unit)}</b>`
      + (twin ? `<span class="twin">Tu suis déjà ce pari. Change la ligne ou la stat pour en ajouter un autre.</span>` : '');
    $('#f-save', sh).disabled = L == null || !!twin;
    $('#f-save', sh).textContent = twin ? 'Déjà dans Mes paris' : editing ? 'Enregistrer' : 'Ajouter le pari';
  };
  sh.querySelectorAll('#f-stat .chip').forEach(c => c.addEventListener('click', () => {
    // ligne encore sur la valeur proposée : on propose celle de la nouvelle stat
    const proposed = !editing && parseLine(lineIn.value) === STAT[d.stat].def;
    d.stat = c.dataset.v;
    if (proposed) lineIn.value = fmt(STAT[d.stat].def);
    sh.querySelectorAll('#f-stat .chip').forEach(x => x.classList.toggle('on', x === c));
    lineIn.placeholder = fmt(STAT[d.stat].def);
    preview();
  }));
  sh.querySelectorAll('#f-side button').forEach(c => c.addEventListener('click', () => {
    d.side = c.dataset.v;
    sh.querySelectorAll('#f-side button').forEach(x => x.classList.toggle('on', x === c));
    preview();
  }));
  sh.querySelectorAll('[data-step]').forEach(btn => btn.addEventListener('click', () => {
    lineIn.value = fmt(stepLine(d.stat, parseLine(lineIn.value), Number(btn.dataset.step)));
    preview();
  }));
  $('#f-rungs', sh).addEventListener('click', e => {
    const c = e.target.closest('[data-v]');
    if (!c) return;
    lineIn.value = fmt(Number(c.dataset.v));
    preview();
  });
  lineIn.addEventListener('input', preview);
  lineIn.addEventListener('keydown', e => { if (e.key === 'Enter') $('#f-save', sh).click(); });
  preview();

  $('#f-save', sh).addEventListener('click', () => {
    const L = parseLine(lineIn.value);
    if (L == null || sheetTwin(L)) return;
    if (editing) {
      Object.assign(bet, { stat: d.stat, side: d.side, line: L, n: {} });
      persist();
      closeSheet();
      renderBoardBody();
      toast('<b>Pari modifié</b>');
      return;
    }
    const nb = {
      id: uid(), gameId: g.id, date: g.date, matchup,
      athleteId: aid, name, teamId: player.teamId, teamAbbr,
      stat: d.stat, side: d.side, line: L, created: Date.now(), n: {},
    };
    bets.push(nb);
    if (!cache.games[g.id]) cache.games[g.id] = { ...g };
    if (folds[g.id]) { delete folds[g.id]; saveFolds(); } // le nouveau pari doit se voir
    persist();
    closeSheet();
    toast(`<b>Pari ajouté ✓</b><span>${esc(name)} · ${d.side === 'over' ? 'Plus' : 'Moins'} de ${fmt(L)} ${esc(STAT[d.stat].unit)}</span>`, 'won');
    if (state.view.name === 'players') renderPlayerList(); else renderGameList();
    refresh(true).then(schedule);
  });

  if (editing) {
    $('#f-del', sh).addEventListener('click', () => {
      bets = bets.filter(b => b.id !== bet.id);
      persist();
      closeSheet();
      renderBoardBody();
      toast('<b>Pari supprimé</b>');
    });
  }
}

function openSettings() {
  const done = bets.filter(b => isDone(evaluate(b).status)).length;
  let perm = 'Notification' in window ? Notification.permission : 'unsupported';
  let canWidget = false;
  if (ANDROID) {
    try { perm = ANDROID.notifStatus(); canWidget = ANDROID.canPinWidget(); } catch { /* ignore */ }
  }
  const denied = ANDROID ? 'Bloquées : touche pour ouvrir les réglages Android.' : 'Bloquées dans les réglages du navigateur.';
  showSheet(`
    <h3 class="sheet-title">Réglages</h3>
    <div class="setting">
      <div><b>Actualisation en direct</b><small>Plus c'est court, plus ça consomme de data.</small></div>
      <div class="seg small" id="s-int">${[10, 15, 30, 60].map(v => `<button type="button" class="${settings.interval === v ? 'on' : ''}" data-v="${v}">${v} s</button>`).join('')}</div>
    </div>
    <label class="setting row">
      <div><b>Notifications</b><small>${perm === 'denied' ? denied : perm === 'unsupported' ? 'Non disponibles sur ce navigateur.' : 'Pari validé ou perdu, 5 fautes, exclusion.'}</small></div>
      <span class="switch"><input type="checkbox" id="s-notif" ${settings.notif && perm === 'granted' ? 'checked' : ''} ${(perm === 'denied' && !ANDROID) || perm === 'unsupported' ? 'disabled' : ''}><i></i></span>
    </label>
    <label class="setting row">
      <div><b>Garder l'écran allumé</b><small>Tant que l'app est ouverte.</small></div>
      <span class="switch"><input type="checkbox" id="s-wake" ${settings.wake ? 'checked' : ''} ${ANDROID || 'wakeLock' in navigator ? '' : 'disabled'}><i></i></span>
    </label>
    <label class="setting row">
      <div><b>Épurer automatiquement</b><small>Les paris terminés disparaissent 4 h avant le premier match de la soirée suivante.</small></div>
      <span class="switch"><input type="checkbox" id="s-clean" ${settings.autoClean !== false ? 'checked' : ''}><i></i></span>
    </label>
    <div class="setting">
      <div><b>Synchro PC ↔ téléphone</b><small id="s-sync-status">${syncStatusText()}</small></div>
      ${sync.gistId ? `<div class="sync-row">
        <button type="button" class="btn small ghost" id="s-sync-now">Synchroniser maintenant</button>
        <button type="button" class="btn small ghost danger" id="s-sync-off">Déconnecter</button>
      </div>` : `<a class="sync-link" href="https://github.com/settings/tokens/new?scopes=gist&description=Props%20Live%20synchro" target="_blank" rel="noopener">1. Créer ma clé sur GitHub (droit « gist » seulement) ↗</a>
      <div class="sync-row">
        <input type="password" id="s-sync-token" placeholder="2. Colle la clé ici (ghp_…)" autocomplete="off" spellcheck="false">
        <button type="button" class="btn small primary" id="s-sync-go">Connecter</button>
      </div>`}
    </div>
    ${nativeAtLeast('1.4') ? `<label class="setting row">
      <div><b>Conseils du soir à 22 h</b><small>Une notification avec les meilleurs paliers de la soirée.</small></div>
      <span class="switch"><input type="checkbox" id="s-tipsn" ${settings.tipsNotif !== false ? 'checked' : ''}><i></i></span>
    </label>` : ''}
    ${canWidget ? `<button class="btn ghost block" id="s-widget">Ajouter le widget à l'écran d'accueil</button>` : ''}
    <a class="btn ghost block" href="${APK_URL}">📲 ${ANDROID ? "Retélécharger l'appli Android (dernière version)" : "Télécharger l'appli Android (APK)"}</a>
    <p class="fine apk-note">À ouvrir sur le téléphone, puis installer par-dessus : tes paris sont conservés.</p>
    <button class="btn ghost block" id="s-clear" ${done ? '' : 'disabled'}>Retirer les paris terminés${done ? ` (${done})` : ''}</button>
    <button class="btn danger ghost block" id="s-all" ${bets.length ? '' : 'disabled'}>Tout effacer</button>
    <p class="fine">Données : ESPN. Le direct peut avoir quelques secondes de décalage avec la TV. Tes paris restent sur tes appareils (et dans un fichier secret de ton compte GitHub si la synchro est activée).</p>
    ${ANDROID && typeof ANDROID.appVersion === 'function' ? `<p class="fine">Appli ${esc(ANDROID.appVersion())} · interface ${esc(ANDROID.webVersion() || "d'origine")}</p>` : ''}
  `);
  const sh = $('#sheet');
  sh.querySelectorAll('#s-int button').forEach(b => b.addEventListener('click', () => {
    settings.interval = Number(b.dataset.v); saveSettings();
    sh.querySelectorAll('#s-int button').forEach(x => x.classList.toggle('on', x === b));
    schedule();
  }));
  $('#s-widget', sh)?.addEventListener('click', () => { try { ANDROID.pinWidget(); } catch { /* ignore */ } });
  $('#s-tipsn', sh)?.addEventListener('change', e => { settings.tipsNotif = e.target.checked; saveSettings(); });
  $('#s-clean', sh)?.addEventListener('change', e => { settings.autoClean = e.target.checked; saveSettings(); if (e.target.checked) autoClean(); });
  $('#s-sync-go', sh)?.addEventListener('click', async e => {
    const token = $('#s-sync-token', sh).value.trim();
    if (!token) return;
    e.target.disabled = true;
    e.target.textContent = 'Connexion…';
    try {
      await connectSync(token);
      toast(`<b>Synchro activée ✓</b><span>${bets.length} pari${bets.length > 1 ? 's' : ''} sur cet appareil, à jour avec ton compte GitHub.</span>`, 'won');
      openSettings();
      if (state.view.name === 'board') renderBoardBody();
    } catch (err) {
      sync.token = null;
      saveSync();
      $('#s-sync-status', sh).innerHTML = `<span class="neg">Connexion impossible : ${esc(err.message)}</span>`;
      e.target.disabled = false;
      e.target.textContent = 'Connecter';
    }
  });
  $('#s-sync-now', sh)?.addEventListener('click', async () => { await syncNow(); });
  $('#s-sync-off', sh)?.addEventListener('click', () => {
    if (!confirm('Déconnecter la synchro sur cet appareil ? Tes paris restent ici et sur ton compte GitHub.')) return;
    Object.assign(sync, { token: null, gistId: null, login: null, at: 0, error: null });
    saveSync();
    openSettings();
  });
  $('#s-notif', sh).addEventListener('change', async e => {
    if (ANDROID) {
      if (!e.target.checked) { settings.notif = false; saveSettings(); return; }
      if (perm === 'granted') { settings.notif = true; saveSettings(); return; }
      e.target.checked = false; // activé quand Android aura répondu (window.__androidNotif)
      if (perm === 'denied') ANDROID.openNotifSettings(); else ANDROID.requestNotif();
      return;
    }
    if (e.target.checked) {
      const p = await Notification.requestPermission();
      settings.notif = p === 'granted';
      e.target.checked = settings.notif;
      if (settings.notif) notify('Notifications activées', 'Tu seras prévenu quand un pari est validé ou perdu.', 'won');
    } else settings.notif = false;
    saveSettings();
  });
  $('#s-wake', sh).addEventListener('change', e => { settings.wake = e.target.checked; saveSettings(); applyWakeLock(); });
  $('#s-clear', sh).addEventListener('click', () => {
    bets = bets.filter(b => !isDone(evaluate(b).status));
    persist(); closeSheet(); renderBoardBody();
  });
  $('#s-all', sh).addEventListener('click', () => {
    if (!confirm('Supprimer tous les paris suivis ?')) return;
    bets = []; persist(); closeSheet(); renderBoardBody();
  });
}

/* ---------------------------------------------------------------- import d'un ticket (capture d'écran) */
// Betclic, Winamax… : le texte de la capture est lu sur l'appareil par Tesseract.js (chargé à la demande
// depuis jsDelivr, puis gardé en cache) ; l'image ne quitte jamais le téléphone. On repère chaque
// « plus de 14,5 », on retrouve le joueur dans les effectifs NBA et son match, puis on fait valider la liste.
const OCR_LIB = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
const OCR_SRI = 'sha384-GJqSu7vueQ9qN0E9yLPb3Wtpd7OrgK8KmYzC8T1IysG1bcvxvIO4qtYR/D3A991F';
let ocrWorker = null, ocrProgress = null;

function loadScript(src, integrity) {
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = src;
    if (integrity) { s.integrity = integrity; s.crossOrigin = 'anonymous'; }
    s.onload = res;
    s.onerror = () => { s.remove(); rej(new Error('lecteur de texte indisponible (connexion ?)')); };
    document.head.appendChild(s);
  });
}

async function ocrImage(blob) {
  if (!window.Tesseract) await loadScript(OCR_LIB, OCR_SRI);
  if (!ocrWorker) {
    ocrWorker = await Tesseract.createWorker('fra', 1, {
      logger: m => { if (m.status === 'recognizing text') ocrProgress?.(m.progress); },
    });
  }
  const bmp = await createImageBitmap(blob);
  // Capture réduite (envoyée par messagerie…) : on l'agrandit, Tesseract lit mieux un texte de 20 px et plus
  const scale = bmp.width < 900 ? Math.min(3, 1100 / bmp.width) : 1;
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * scale);
  c.height = Math.round(bmp.height * scale);
  const x = c.getContext('2d');
  x.imageSmoothingQuality = 'high';
  x.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close?.();
  const { data } = await ocrWorker.recognize(c);
  return data.lines.map(l => l.text.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

/* ----- lecture du texte : seuils, stat, joueur */
const TICKET_TH = [
  { re: /(?:\+|plus)\s*de\s*(\d{1,3}(?:[.,]\d)?)/i, side: 'over', adj: 0 },
  { re: /(?:moins|-|–)\s*de\s*(\d{1,3}(?:[.,]\d)?)/i, side: 'under', adj: 0 },
  { re: /au\s*moins\s*(\d{1,2})\b/i, side: 'over', adj: -0.5 },
  { re: /\b(\d{1,2})\s*\+\s*(?=points?|pts|rebonds?|passes?|paniers?|tirs?)/i, side: 'over', adj: -0.5 },
  { re: /\b(\d{1,2})\s*(?:points?|pts|rebonds?|passes?(?: d[ée]cisives?)?)\s*ou\s*plus/i, side: 'over', adj: -0.5 },
];

function ticketAnchor(text) {
  let best = null;
  for (const t of TICKET_TH) {
    const m = t.re.exec(text);
    if (m && (!best || m.index < best.m.index)) best = { t, m };
  }
  if (!best) return null;
  const raw = best.m[1];
  let v = parseFloat(raw.replace(',', '.'));
  if (!/[.,]/.test(raw) && v >= 100) v /= 10; // « 295 » : la virgule a sauté à la lecture
  if (!(v > 0 && v < 100)) return null;
  return { at: best.m.index, end: best.m.index + best.m[0].length, side: best.t.side, line: v + best.t.adj };
}

function ticketStat(text) {
  const t = norm(text);
  const pts = /\bpoints?\b|\bpts\b/.test(t), reb = /rebond/.test(t), ast = /passe/.test(t);
  if (/(?:\b3|trois)\s*points|paniers? a 3|tirs? a 3|\b3 ?pts/.test(t)) return '3PM';
  if (pts && reb && ast) return 'PRA';
  if (pts && reb) return 'PR';
  if (pts && ast) return 'PA';
  if (reb && ast) return 'RA';
  if (reb) return 'REB';
  if (ast) return 'AST';
  if (/interception/.test(t)) return 'STL';
  if (/\bcontres?\b/.test(t)) return 'BLK';
  if (pts) return 'PTS';
  return null;
}

// Texte « à plat » pour comparer les noms : sans accents, apostrophes ni points (P.J. → pj)
const flatName = s => ' ' + norm(s).replace(/[’'`.]/g, '').replace(/[^a-z0-9]+/g, ' ').trim() + ' ';
const nameKey = s => flatName(s).replace(/ (jr|sr|ii|iii|iv) $/, ' ');

function lev(a, b) {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

// Cherche un joueur NBA dans un bout de texte : nom complet, puis nom approchant (erreur de lecture), puis nom de famille seul
function findTicketPlayer(text, players, lastOnly) {
  const t = flatName(text);
  let best = null;
  for (const p of players) {
    const i = t.indexOf(p.key);
    if (i >= 0 && (!best || p.key.length > best.p.key.length)) best = { p, at: i };
  }
  if (best) return best;
  const words = t.trim().split(' ');
  let fz = null;
  for (const p of players) {
    const n = p.key.trim().split(' ').length, key = p.key.trim();
    for (let i = 0; i + n <= words.length; i++) {
      const w = words.slice(i, i + n).join(' ');
      if (Math.abs(w.length - key.length) > 3) continue;
      const sim = 1 - lev(w, key) / Math.max(w.length, key.length);
      if (sim >= 0.84 && (!fz || sim > fz.sim)) fz = { p, sim, at: t.indexOf(' ' + w + ' ') };
    }
  }
  if (fz) return fz;
  if (!lastOnly) return null;
  const hits = players.filter(p => p.lastKey.trim().length >= 4 && t.includes(p.lastKey));
  const playing = hits.filter(p => p.game);
  const pool = playing.length ? playing : hits;
  return pool.length === 1 ? { p: pool[0], at: t.indexOf(pool[0].lastKey) } : null;
}

// Lignes lues → paris : { player, side, line, stat, guessed, text }
function parseTicket(lines, players) {
  const anchors = lines.map(ticketAnchor);
  const isAnchor = i => !!anchors[i];
  // Mise en page : marché sous le pari (Betclic) ou marché avant le nom (Winamax)
  let after = 0, total = 0;
  anchors.forEach((a, i) => {
    if (!a) return;
    total++;
    const next = lines[i + 1];
    if (next && !isAnchor(i + 1) && ticketStat(next)) after++;
  });
  const statAfter = total && after / total >= 0.5;

  const legs = [];
  anchors.forEach((a, i) => {
    if (!a) return;
    const line = lines[i];
    const prefix = line.slice(0, a.at);
    const suffix = line.slice(a.end);
    const next = lines[i + 1] && !isAnchor(i + 1) ? lines[i + 1] : '';
    // Fenêtres de recherche du nom : la ligne du seuil, puis on remonte d'une ou deux lignes
    const wins = [prefix];
    if (i > 0 && !isAnchor(i - 1)) wins.push(`${lines[i - 1]} ${prefix}`);
    if (i > 1 && !isAnchor(i - 1) && !isAnchor(i - 2)) wins.push(`${lines[i - 2]} ${lines[i - 1]} ${prefix}`);
    let hit = null, win = prefix;
    for (const lastOnly of [false, true]) {
      for (const w of wins) { hit = findTicketPlayer(w, players, lastOnly); if (hit) { win = w; break; } }
      if (hit) break;
    }
    const before = hit ? flatName(win).slice(0, hit.at) : '';
    const above = wins[wins.length - 1].slice(0, -prefix.length || undefined); // lignes au-dessus (marché avant le nom)
    let stat = statAfter ? ticketStat(`${suffix} ${next}`) || ticketStat(before)
      : ticketStat(before) || ticketStat(above) || ticketStat(`${suffix} ${next}`);
    const guessed = !stat;
    if (!stat) stat = 'PTS';
    legs.push({ player: hit?.p || null, side: a.side, line: a.line, stat, guessed, text: (hit ? win : prefix || line).trim() });
  });
  // Même pari lu deux fois (deux captures qui se chevauchent)
  const seen = new Set();
  return legs.filter(l => {
    const k = `${l.player?.id || l.text}|${l.stat}|${l.side}|${l.line}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/* ----- joueurs et matchs du soir */
async function ticketContext() {
  const first = await getJSON(`${API}/scoreboard`);
  const days = [first];
  if (first.day?.date) days.push(await getJSON(`${API}/scoreboard?dates=${shiftDay(first.day.date, 1).replace(/-/g, '')}`).catch(() => ({})));
  const games = days.map(d => (d.events || []).map(e => parseGame(e.id, e.competitions[0], e.status)));
  // Tous les effectifs : un joueur sans match ce soir est signalé au lieu d'être « introuvable »
  const t = await getJSON(`${API}/teams`).catch(() => ({}));
  let teamIds = (t.sports?.[0]?.leagues?.[0]?.teams || []).map(x => String(x.team.id));
  if (!teamIds.length) teamIds = games.flat().flatMap(g => g.teams.map(x => String(x.id)));
  await Promise.allSettled([...new Set(teamIds)].map(id => getRoster(id)));
  const gameOf = teamId => {
    for (const list of games) {
      const g = list.find(x => x.teams.some(tm => String(tm.id) === teamId) && x.state !== 'post' && !VOID_STATUS.includes(x.sname));
      if (g) return { g };
    }
    const done = games[0].find(x => x.teams.some(tm => String(tm.id) === teamId));
    return done ? { g: done, over: true } : null;
  };
  const players = Object.values(rosters).flat().map(p => {
    const m = gameOf(p.teamId);
    return { ...p, key: nameKey(p.name), lastKey: nameKey(p.last), game: m && !m.over ? m.g : null, over: m?.over ? m.g : null };
  });
  return { players };
}

/* ----- écran d'import */
let importInput = null;

function startImport() {
  if (ANDROID) {
    if (nativeAtLeast('1.6')) { ANDROID.pickImages(); return; }
    showSheet(`<h3 class="sheet-title">Importer un ticket</h3>
      <p class="imp-sub">Pour choisir une capture dans ta galerie, installe la dernière version de l'appli (une fois, tes paris sont gardés). Tu pourras aussi partager une capture directement vers Props Live.</p>
      <a class="btn primary block" href="${APK_URL}">Télécharger la mise à jour</a>`);
    return;
  }
  if (!importInput) {
    importInput = document.createElement('input');
    importInput.type = 'file';
    importInput.accept = 'image/*';
    importInput.multiple = true;
    importInput.hidden = true;
    importInput.addEventListener('change', () => {
      const files = [...importInput.files];
      importInput.value = '';
      if (files.length) importTicket(files);
    });
    document.body.appendChild(importInput);
  }
  importInput.click();
}

// Captures partagées vers l'appli Android (ou choisies dans sa galerie) : servies par l'appli sous /shared/N
window.__importShared = n => {
  const stamp = Date.now();
  importTicket(Array.from({ length: n }, (_, i) => () => fetch(`/shared/${i}?t=${stamp}`).then(r => {
    if (!r.ok) throw new Error('capture illisible');
    return r.blob();
  })));
};

async function importTicket(sources) {
  showSheet(`<h3 class="sheet-title">Import du ticket</h3>
    <div class="imp-wait"><div class="imp-bar"><i id="imp-fill"></i></div><p id="imp-step">Préparation…</p></div>`);
  const step = (txt, frac) => {
    const s = $('#imp-step'), f = $('#imp-fill');
    if (s) s.textContent = txt;
    if (f && frac != null) f.style.width = `${Math.round(frac * 100)}%`;
  };
  try {
    const ctxP = ticketContext(); // effectifs et matchs chargés pendant la lecture
    ctxP.catch(() => {});
    const lines = [];
    for (let k = 0; k < sources.length; k++) {
      const of = sources.length > 1 ? ` ${k + 1}/${sources.length}` : '';
      step(window.Tesseract ? `Lecture de la capture${of}…` : 'Chargement du lecteur de texte (la 1re fois seulement)…', k / sources.length);
      const src = sources[k];
      const blob = typeof src === 'function' ? await src() : src;
      ocrProgress = p => step(`Lecture de la capture${of}… ${Math.round(p * 100)} %`, (k + p) / sources.length);
      lines.push(...await ocrImage(blob));
    }
    ocrProgress = null;
    step('Recherche des joueurs…', 1);
    const { players } = await ctxP;
    renderImport(parseTicket(lines, players));
  } catch (e) {
    ocrProgress = null;
    if (!state.sheetOpen) return;
    $('#sheet').innerHTML = `<div class="grip"></div><h3 class="sheet-title">Import impossible</h3>
      <p class="imp-sub">${esc(e.message || String(e))}. Vérifie ta connexion et réessaie.</p>
      <button class="btn block" id="imp-close">Fermer</button>`;
    $('#imp-close').addEventListener('click', closeSheet);
  }
}

function renderImport(legs) {
  if (!state.sheetOpen) return;
  const rows = legs.map(l => {
    const p = l.player, g = p?.game;
    const nb = g && { gameId: g.id, athleteId: p.id, stat: l.stat, side: l.side, line: l.line };
    const dup = nb && twinOf(nb);
    return { ...l, g, nb, dup, ok: !!g && !dup };
  });
  const okCount = rows.filter(r => r.ok).length;
  const unit = r => PEEK_UNIT[r.stat] || STAT[r.stat].unit;
  const sh = $('#sheet');
  sh.innerHTML = `<div class="grip"></div>
    <h3 class="sheet-title">${rows.length ? `${rows.length} pari${rows.length > 1 ? 's' : ''} trouvé${rows.length > 1 ? 's' : ''}` : 'Aucun pari trouvé'}</h3>
    ${rows.length ? `<p class="imp-sub">Vérifie la liste et décoche ce qui ne va pas. Tu pourras modifier chaque pari ensuite dans Mes paris.</p>`
      : `<p class="imp-sub">Aucune ligne « plus de … » avec un joueur n'a été lue. Vérifie que le ticket est en entier sur la capture (noms des joueurs et seuils), puis réessaie.</p>`}
    <div class="imp-list">${rows.map((r, i) => {
      const p = r.player;
      const why = !p ? 'Joueur non reconnu : ajoute-le à la main'
        : r.dup ? 'Déjà dans Mes paris'
        : !r.g ? (p.over ? 'Son match est déjà terminé' : 'Pas de match ce soir ni demain')
        : `${esc(r.g.teams.find(t => String(t.id) === p.teamId)?.abbr || '')} · ${esc(r.g.teams[0].abbr)} @ ${esc(r.g.teams[1].abbr)} · ${kickoff(r.g.date).day} ${kickoff(r.g.date).time}`;
      return `<label class="imp-row ${r.ok ? '' : 'off'}">
        <input type="checkbox" data-i="${i}" ${r.ok ? 'checked' : 'disabled'}>
        ${p ? `<img class="avatar sm" src="${headshot(p.id, 96)}" alt="" loading="lazy">` : '<span class="avatar sm imp-q">?</span>'}
        <div class="imp-main"><b>${p ? esc(p.name) : `« ${esc(r.text.slice(-40))} »`}</b><small>${why}${r.guessed && p ? ' · <span class="warn">stat à vérifier</span>' : ''}</small></div>
        <div class="imp-bet"><b>${r.side === 'over' ? '+' : '−'}${fmt(r.line)}</b><small>${esc(unit(r))}</small></div>
      </label>`;
    }).join('')}</div>
    ${okCount ? `<button class="btn primary block" id="imp-add"></button>` : `<button class="btn block" id="imp-add-none">Fermer</button>`}
    <button class="btn ghost block" id="imp-again">Importer une autre capture</button>`;
  const addBtn = $('#imp-add', sh);
  const count = () => {
    const n = sh.querySelectorAll('.imp-row input:checked').length;
    if (addBtn) { addBtn.disabled = !n; addBtn.textContent = n ? `Ajouter ${n} pari${n > 1 ? 's' : ''}` : 'Aucun pari coché'; }
  };
  sh.querySelectorAll('.imp-row input').forEach(c => c.addEventListener('change', count));
  count();
  $('#imp-again', sh).addEventListener('click', startImport);
  $('#imp-add-none', sh)?.addEventListener('click', closeSheet);
  addBtn?.addEventListener('click', () => {
    let added = 0;
    for (const c of sh.querySelectorAll('.imp-row input:checked')) {
      const r = rows[Number(c.dataset.i)];
      if (!r?.ok || twinOf(r.nb)) continue;
      const g = r.g, p = r.player;
      bets.push({
        id: uid(), gameId: g.id, date: g.date, matchup: `${g.teams[0].abbr} @ ${g.teams[1].abbr}`,
        athleteId: p.id, name: p.name, teamId: p.teamId, teamAbbr: g.teams.find(t => String(t.id) === p.teamId)?.abbr || '',
        stat: r.stat, side: r.side, line: r.line, created: Date.now() + added, n: {},
      });
      if (!cache.games[g.id]) cache.games[g.id] = { ...g };
      if (folds[g.id]) { delete folds[g.id]; saveFolds(); }
      added++;
    }
    persist();
    closeSheet();
    toast(`<b>${added} pari${added > 1 ? 's' : ''} importé${added > 1 ? 's' : ''} ✓</b><span>Depuis ta capture de ticket</span>`, 'won');
    setTimeout(() => { if (state.view.name !== 'board') goHome(); else renderBoardBody(); }, 260);
    refresh(true).then(schedule);
  });
}

/* ---------------------------------------------------------------- events */
app.addEventListener('click', async e => {
  const t = e.target.closest('[data-act]');
  if (!t) return;
  const act = t.dataset.act;
  if (act === 'add') { state.q = ''; navigate({ name: 'games' }); }
  else if (act === 'import') startImport();
  else if (act === 'fold') setFold(t.dataset.id, !folds[t.dataset.id]);
  else if (act === 'fold-all') {
    const fold = t.dataset.fold === '1';
    document.querySelectorAll('.game[data-game]').forEach(s => setFold(s.dataset.game, fold));
  }
  else if (act === 'back') goBack();
  else if (act === 'home') goHome();
  else if (act === 'refresh') {
    t.classList.add('spin');
    await refresh(true);
    setTimeout(() => t.classList.remove('spin'), 400);
    schedule();
  }
  else if (act === 'settings') openSettings();
  else if (act.startsWith('tab-')) switchTab(act.slice(4));
  else if (act === 'history-refresh') { tipsState.log = null; renderHistory(); }
  else if (act === 'goto-bet') goToBet(t.dataset.id);
  else if (act === 'tips-refresh') loadTips(true);
  else if (act.startsWith('foot-')) onFootAct(act, t);
  else if (act === 'follow') followPick(Number(t.dataset.i), t.dataset.src || 'picks');
  else if (act === 'install' && installEvt) { installEvt.prompt(); installEvt = null; renderInstall(); }
  else if (act === 'widget') { try { ANDROID.pinWidget(); } catch { /* ignore */ } }
  else if (act === 'widget-off') { settings.widgetHintOff = true; saveSettings(); renderInstall(); }
  else if (act === 'apk-off') { settings.apkHintOff = true; saveSettings(); renderInstall(); }
  else if (act === 'appv-ok' || act === 'widget-readd') {
    try { localStorage.setItem('pl.lastAppVersion', ANDROID.appVersion()); } catch { /* ignore */ }
    if (act === 'widget-readd') { try { ANDROID.pinWidget(); } catch { /* ignore */ } }
    renderInstall();
  }
  else if (act === 'day') {
    state.day = shiftDay(state.day, Number(t.dataset.d));
    $('#daylabel').textContent = dayLabel(state.day);
    $('#games').innerHTML = '<div class="loading">Chargement des matchs…</div>';
    loadDay(state.day);
  }
  else if (act === 'retry-day') loadDay(state.day);
  else if (act === 'game') navigate({ name: 'players', gameId: t.dataset.id });
  else if (act === 'pick') {
    const g = findGame(t.dataset.gid);
    const p = rosters[t.dataset.tid]?.find(x => x.id === t.dataset.aid);
    if (g && p) openBetSheet({ player: p, game: g });
  }
  else if (act === 'bet') {
    const b = bets.find(x => x.id === t.dataset.id);
    if (b) openBetSheet({ bet: b });
  }
});

document.addEventListener('visibilitychange', () => {
  applyWakeLock();
  if (!document.hidden) { refresh().then(schedule).then(autoClean); syncNow(); checkWebUpdate(); }
  else schedule();
});
// Synchro PC ↔ téléphone : au démarrage puis toutes les 2 minutes tant que l'appli est ouverte
setInterval(() => { if (!document.hidden) { syncNow(); checkWebUpdate(); autoClean(); } }, 120e3);
window.addEventListener('online', () => refresh(true).then(schedule));

/* ---------------------------------------------------------------- boot */
history.replaceState({ v: { name: 'board' }, depth: 0 }, '');
trackBetChanges(); // photo des paris, pour que la synchro voie les doublons retirés ci-dessous
if (dedupeBets()) persist();
for (const b of bets) prevValues[b.id] = evaluate(b).value;
render();
refresh(true).then(schedule).then(autoClean);
applyWakeLock();
syncNow();
checkWebUpdate();
if (ANDROID) {
  // Retour au premier plan : données fraîches + bandeau widget à jour
  window.__androidResume = () => { renderInstall(); refresh().then(schedule).then(autoClean); syncNow(); };
  // Nouvelle version de l'interface téléchargée par l'appli : on recharge si on n'est pas en pleine saisie
  window.__androidUpdated = () => {
    if (state.view.name === 'board' && !state.sheetOpen) { location.reload(); return; }
    toast(`<b>Mise à jour prête</b><span>Nouvelle version de l'appli téléchargée.</span><button class="btn small primary" style="margin-top:8px" onclick="location.reload()">Appliquer</button>`, 'won');
  };
  checkApkUpdate();
  // Notification « Conseils du soir » touchée : ouvrir directement l'onglet Conseils
  window.__openTips = () => { if (state.view.name !== 'tips') navigate({ name: 'tips' }); };
  // Réponse à la demande d'autorisation des notifications
  window.__androidNotif = ok => {
    settings.notif = !!ok; saveSettings();
    const sw = $('#s-notif'); if (sw) sw.checked = !!ok;
    if (ok) toast('<b>Notifications activées</b><span>Tu seras prévenu même appli fermée.</span>', 'won');
  };
  syncAndroid();
} else if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
