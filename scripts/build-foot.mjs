// Onglet Foot, calculé par GitHub Actions :
//  1. repart de l'historique du dépôt (foot-history.json) + des résultats déjà publiés (data/foot-results.json),
//  2. ajoute les résultats récents et les matchs à venir (ESPN, peu d'appels et espacés),
//  3. rejoue tout l'historique dans le moteur (foot-model.mjs) et prévoit les matchs des 10 prochains jours,
//  4. fige chaque matin le top 10 des paliers du jour, puis le note une fois les matchs joués (data/foot-log.json),
//  5. écrit web/data/foot.json, foot-results.json et foot-log.json.
// Si ESPN refuse, si la dernière analyse est récente ou en cas d'erreur, on republie la précédente telle quelle.
// Si les données déjà publiées sont illisibles, on s'arrête en erreur : mieux vaut ne rien publier que perdre le bilan.
// Usage : node scripts/build-foot.mjs [--force]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { COMPS, LEAGUES, UEFA, engine, usable, predict, predictGoals, scores, chance, top10, settle, seasonOf, over } from './foot-model.mjs';

const PAGES = 'https://dadhino77.github.io/props-live/';
const OUT = 'web/data';
const API = 'https://site.api.espn.com/apis/site/v2/sports/soccer';
const CUPS = ['fra.coupe_de_france', 'eng.fa', 'eng.league_cup', 'ger.dfb_pokal', 'esp.copa_del_rey', 'ita.coppa_italia']; // pour le repos seulement
const MODEL = 3;                 // à augmenter quand le calcul change, pour forcer une nouvelle analyse
const MIN_AGE = 2.5 * 3600e3;    // pas plus d'une analyse toutes les 2 h 30
const AHEAD = 10 * 864e5;
const PAUSE = 500;               // une demande à la fois, avec une pause
const ODDS_AHEAD = 48 * 3600e3, ODDS_MAX = 30;
const DONE = ['STATUS_FULL_TIME', 'STATUS_FINAL', 'STATUS_FINAL_AET', 'STATUS_FINAL_PEN'];
const now = Date.now();
const NAMES = {
  'fra.1': 'Ligue 1', 'eng.1': 'Premier League', 'esp.1': 'Liga', 'ita.1': 'Serie A', 'ger.1': 'Bundesliga',
  'ned.1': 'Eredivisie', 'por.1': 'Liga Portugal', 'bel.1': 'Pro League (Belgique)',
  'uefa.champions': 'Ligue des champions', 'uefa.europa': 'Ligue Europa', 'uefa.europa.conf': 'Ligue Conférence',
};
// Grands chocs et derbys (repère affiché ; sans effet sur le calcul)
const DERBIES = new Set(`160-176 167-176 167-178 166-175 174-2502 160-6851 165-169 273-6997 160-167
360-382 360-364 364-368 359-367 359-363 363-367 357-360 361-366 331-384 364-382 359-360 367-371
83-86 86-1068 243-244 83-88 89-93 83-1068
103-110 104-112 111-239 110-111 103-111
124-132 124-133 122-268
139-142 139-148 142-148 142-151
437-1929 1929-2250 437-2250 2994-5309
441-570 441-559 570-3610 570-3611`.split(/\s+/));

const sleep = ms => new Promise(r => setTimeout(r, ms));
const read = f => JSON.parse(readFileSync(new URL(f, import.meta.url), 'utf8'));
async function published(path) {
  for (let k = 0; k < 4; k++) {
    if (k) await sleep(2000 * k);
    try {
      const r = await fetch(`${PAGES}${path}?t=${now}`, { signal: AbortSignal.timeout(15000) });
      if (r.status === 404) return null; // jamais publié
      if (r.ok) return await r.json();
    } catch { /* on réessaie */ }
  }
  throw new Error(`${path} illisible sur le site publié`);
}
function publish(foot, results, log) {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(`${OUT}/foot.json`, JSON.stringify(foot));
  writeFileSync(`${OUT}/foot-results.json`, JSON.stringify(results));
  writeFileSync(`${OUT}/foot-log.json`, JSON.stringify(log || { days: {} }));
}

/* ---------------------------------------------------------------- ESPN */
let calls = 0, refused = false, misses = 0;
async function espn(path) {
  if (refused) return null;
  if (calls++) await sleep(PAUSE);
  try {
    const r = await fetch(`${API}/${path}`, { signal: AbortSignal.timeout(15000) });
    if (r.status === 403 || r.status === 429) { refused = true; console.log(`ESPN refuse (${r.status}) : on arrête les demandes`); return null; }
    if (r.ok) { const d = await r.json(); misses = 0; return d; }
  } catch { /* réponse trop lente ou illisible */ }
  if (++misses >= 4) { refused = true; console.log('ESPN ne répond plus : on arrête les demandes'); }
  return null;
}
const american = v => { const n = typeof v === 'string' ? parseFloat(v.replace(/^EVEN$/i, '100')) : v; return !Number.isFinite(n) || Math.abs(n) < 100 ? null : n > 0 ? 1 + n / 100 : 1 + 100 / -n; };
// Total de buts proposé à une autre ligne (2, 3, 3,5…) : on le ramène à l'équivalent « plus de 2,5 »
function at25(line, over, under) {
  if (!(over > 1 && under > 1 && line >= 0.5)) return [null, null];
  if (Math.abs(line - 2.5) < 0.01) return [over, under];
  const goal = 1 / over / (1 / over + 1 / under);
  const cdf = (m, k) => { let s = 0, t = Math.exp(-m); for (let i = 0; i <= k; i++) { s += t; t *= m / (i + 1); } return s; };
  const p = (m, l) => { const up = 1 - cdf(m, Math.floor(l)), down = cdf(m, Math.ceil(l) - 1); return up / (up + down); };
  let lo = 0.3, hi = 8;
  for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if (p(mid, line) < goal) lo = mid; else hi = mid; }
  const q = p(lo, 2.5);
  return [1 / q, 1 / (1 - q)];
}
function readOdds(o) {
  if (!o) return null;
  const [over25, under25] = at25(o.overUnder, american(o.overOdds ?? o.total?.over?.close?.odds), american(o.underOdds ?? o.total?.under?.close?.odds));
  const q = {
    h: american(o.homeTeamOdds?.moneyLine ?? o.moneyline?.home?.close?.odds), a: american(o.awayTeamOdds?.moneyLine ?? o.moneyline?.away?.close?.odds),
    d: american(o.drawOdds?.moneyLine ?? o.moneyline?.draw?.close?.odds), over: over25, under: under25,
  };
  return Object.values(q).every(v => v > 1) ? Object.fromEntries(Object.entries(q).map(([k, v]) => [k, +v.toFixed(3)])) : null;
}
function readEvent(e, c) {
  const k = e.competitions?.[0]; if (!k) return null;
  const h = k.competitors.find(t => t.homeAway === 'home'), a = k.competitors.find(t => t.homeAway === 'away');
  if (!h || !a) return null;
  const st = (t, n) => { const v = (t.statistics || []).find(s => s.name === n); return v == null ? null : Number(v.displayValue); };
  const status = (k.status || e.status).type;
  return {
    id: e.id, t: Date.parse(e.date), c, h: +h.team.id, a: +a.team.id, n: k.neutralSite ? 1 : 0, state: status.state, sname: status.name,
    tbd: k.timeValid === false, names: { [h.team.id]: h.team.displayName, [a.team.id]: a.team.displayName }, short: { [h.team.id]: h.team.shortDisplayName, [a.team.id]: a.team.shortDisplayName },
    g: [+h.score, +a.score], sh: [st(h, 'totalShots'), st(a, 'totalShots')], so: [st(h, 'shotsOnTarget'), st(a, 'shotsOnTarget')], odds: readOdds(k.odds?.[0]),
  };
}
const ym = t => { const d = new Date(t); return d.getUTCFullYear() * 100 + d.getUTCMonth() + 1; };
function months(from, to) { const out = []; const d = new Date(from); d.setUTCDate(1); for (; ym(d) <= ym(to); d.setUTCMonth(d.getUTCMonth() + 1)) out.push(ym(d)); return out; }

/* ---------------------------------------------------------------- départ */
const seed = read('./foot-history.json'), params = read('./foot-params.json');
const [oldFoot, oldRes, oldLog] = await Promise.all(['foot', 'foot-results', 'foot-log'].map(f => published(`data/${f}.json`)));
if (oldFoot && oldRes && oldFoot.model === MODEL && now - oldFoot.at < MIN_AGE && !process.argv.includes('--force')) {
  publish(oldFoot, oldRes, oldLog);
  console.log(`Foot : analyse de ${new Date(oldFoot.at).toISOString()} encore fraîche, republiée`);
  process.exit(0);
}
try { await main(); } catch (e) {
  if (!oldFoot || !oldRes) throw e;
  publish(oldFoot, oldRes, oldLog);
  console.log('Foot : erreur, analyse précédente republiée', e);
}

async function main() {
const names = { ...seed.teams, ...(oldRes?.teams || {}) }, short = { ...(oldRes?.short || {}) };
const keyOf = g => `${g.h}-${g.a}-${Math.round(g.t / 864e5 / 3)}`; // même affiche à quelques jours près = même match
const games = new Map();
const put = g => games.set(keyOf(g), g);
for (const [m, c, h, a, n, gh, ga, ...s] of seed.rows) put({ t: m * 6e4, c: COMPS[c], h, a, n, g: [gh, ga], ...(s.length ? { sh: s.slice(0, 2), so: s.slice(2) } : {}) });
const seedEnd = seed.rows.at(-1)[0] * 6e4;
const results = oldRes?.rows || {}; // clé -> résultat ajouté depuis l'historique du dépôt
for (const g of Object.values(results)) put(g);

/* ---------------------------------------------------------------- résultats récents et calendrier */
const from = Math.min(now, Math.max(seedEnd, oldRes?.upTo || 0)) - 2 * 864e5; // on revérifie 2 jours : ESPN corrige parfois ses stats
const span = months(from, now + AHEAD), upcoming = [], calendar = [];
// Dernière prévision faite avant chaque coup d'envoi, gardée jusqu'au résultat (même si une analyse tombe pendant le match)
const pending = { ...(oldRes?.pending || {}) };
const keep = (at, m) => { if (at < m.t) pending[keyOf(m)] = { t: m.t, sh: m.sh, so: m.so, g: m.g }; };
for (const m of oldFoot?.matches || []) keep(oldFoot.at, m);
let ok = 0;
for (const c of [...COMPS, ...CUPS]) for (const m of span) {
  const d = await espn(`${c}/scoreboard?dates=${m}&limit=200`);
  if (!d) continue;
  ok++;
  for (const e of d.events || []) {
    const g = readEvent(e, c); if (!g) continue;
    Object.assign(names, g.names); Object.assign(short, g.short);
    if (g.state === 'post' && !DONE.includes(g.sname)) continue; // reporté, annulé
    calendar.push(g);
    if (CUPS.includes(c)) continue;
    if (g.state === 'post' && g.t > from) {
      const r = { t: g.t, c, h: g.h, a: g.a, n: g.n, g: g.g, ...(usable(g) ? { sh: g.sh, so: g.so } : {}), ...(/AET|PEN/.test(g.sname) ? { x: 1 } : {}) }; // x : prolongation
      const p = pending[keyOf(g)], before = results[keyOf(g)]?.p;
      if (before) r.p = before; else if (p) r.p = { sh: p.sh, so: p.so, g: p.g };
      results[keyOf(g)] = r; put(r);
    } else if (g.state === 'pre' && g.t > now - 3600e3 && g.t < now + AHEAD) upcoming.push(g);
  }
}
if (refused || !ok) {
  if (oldFoot && oldRes) { publish(oldFoot, oldRes, oldLog); console.log('Foot : analyse précédente republiée'); return; }
  throw new Error('ESPN indisponible et aucune analyse précédente');
}

/* ---------------------------------------------------------------- moteur + repères */
const list = [...games.values()].map(g => ({ ...g, y: seasonOf(g.t) })).sort((x, y) => x.t - y.t);
const eng = engine(), tables = {}, last = {}, h2h = {}, types = {};
const pair = (a, b) => [a, b].sort((x, y) => x - y).join('-');
const zone = (rank, n) => rank < n * 0.2 ? 0 : rank < n * 0.5 ? 1 : rank < n * 0.8 ? 2 : 3;
const order = t => Object.entries(t).sort((a, b) => b[1].p - a[1].p || b[1].gd - a[1].gd || b[1].gf - a[1].gf).map(x => +x[0]);
for (const g of list) {
  const league = LEAGUES.includes(g.c), tab = league ? tables[g.c + g.y] ??= {} : null;
  if (usable(g)) {
    (h2h[pair(g.h, g.a)] ??= []).push(g);
    for (const [i, id] of [[0, g.h], [1, g.a]]) { const l = last[id] ??= []; l.push({ t: g.t, f: [g.sh[i], g.so[i], g.g[i]], a: [g.sh[1 - i], g.so[1 - i], g.g[1 - i]] }); if (l.length > 5) l.shift(); }
    // Affiches du même type : ce que donnent vraiment « haut contre bas de tableau », etc. (au moins 8 journées jouées)
    if (league && g.y >= 2023 && Math.min(tab[g.h]?.n || 0, tab[g.a]?.n || 0) >= 8) {
      const o = order(tab), rh = o.indexOf(g.h), ra = o.indexOf(g.a), top = rh < ra ? 0 : 1;
      const x = types[[zone(rh, o.length), zone(ra, o.length)].sort().join('')] ??= { n: 0, sh: [0, 0], so: [0, 0], g: [0, 0] };
      x.n++; for (const s of ['sh', 'so', 'g']) { x[s][0] += g[s][top]; x[s][1] += g[s][1 - top]; }
    }
  }
  if (league) for (const [i, id] of [[0, g.h], [1, g.a]]) { const r = tab[id] ??= { p: 0, n: 0, gd: 0, gf: 0 }, d = g.g[i] - g.g[1 - i]; r.n++; r.gd += d; r.gf += g.g[i]; r.p += d > 0 ? 3 : d === 0 ? 1 : 0; }
  eng.update(g);
}
for (const x of Object.values(types)) for (const s of ['sh', 'so', 'g']) x[s] = x[s].map(v => +(v / x.n).toFixed(1));

/* ---------------------------------------------------------------- cotes des matchs proches (pas toujours dans le calendrier) */
upcoming.sort((a, b) => a.t - b.t);
let asked = 0;
for (const g of upcoming) {
  if (g.odds || g.t > now + ODDS_AHEAD || asked >= ODDS_MAX || refused) continue;
  asked++;
  const d = await espn(`${g.c}/summary?event=${g.id}`);
  g.odds = readOdds((d?.pickcenter || d?.odds || []).find(o => readOdds(o)));
}

/* ---------------------------------------------------------------- prévisions */
const dates = {}; // tous les matchs connus de chaque équipe, coupes comprises
for (const g of [...list.filter(g => g.t > now - 60 * 864e5), ...calendar]) for (const id of [g.h, g.a]) (dates[id] ??= new Set()).add(Math.round(g.t / 36e5));
const matches = [];
for (const g of upcoming) {
  if (Math.min(eng.played(g.h), eng.played(g.a)) < 5) continue; // pas assez de matchs pour noter l'équipe
  const y = seasonOf(g.t), p = predict(eng, { ...g, y }, params, g.odds), goals = predictGoals(eng, { ...g, y }, params, g.odds), tab = tables[g.c + y], o = tab ? order(tab) : [];
  const rank = [g.h, g.a].map(id => o.indexOf(id) + 1), pts = [g.h, g.a].map(id => tab?.[id]?.p ?? null);
  const rest = [], load = [];
  for (const id of [g.h, g.a]) { const prev = [...(dates[id] || [])].map(x => x * 36e5).filter(t => t < g.t - 12 * 3600e3); rest.push(prev.length ? Math.round((g.t - Math.max(...prev)) / 864e5) : null); load.push(prev.filter(t => g.t - t < 15 * 864e5).length); }
  const five = id => { const l = last[id] || []; return l.length ? { n: l.length, f: [0, 1, 2].map(j => +(l.reduce((s, x) => s + x.f[j], 0) / l.length).toFixed(1)), a: [0, 1, 2].map(j => +(l.reduce((s, x) => s + x.a[j], 0) / l.length).toFixed(1)) } : null; };
  const duels = (h2h[pair(g.h, g.a)] || []).slice(-6), avg = (s, id) => +(duels.reduce((v, x) => v + x[s][x.h === id ? 0 : 1], 0) / duels.length).toFixed(1);
  let type = null;
  if (rank[0] && rank[1] && Math.min(tab[g.h].n, tab[g.a].n) >= 8) { const z = rank.map(r => zone(r - 1, o.length)), x = types[[...z].sort().join('')]; if (x?.n >= 100) type = { z, n: x.n, sh: x.sh, so: x.so, g: x.g }; }
  matches.push({
    id: g.id, t: g.t, tbd: g.tbd || undefined, c: g.c, h: g.h, a: g.a, odds: p.odds, sh: p.sh.map(v => +v.toFixed(2)), so: p.so.map(v => +v.toFixed(2)), g: goals.map(v => +v.toFixed(3)),
    rank: rank[0] && rank[1] ? rank : null, pts: rank[0] && rank[1] ? pts : null, teams: o.length || null, rest, load, last: [five(g.h), five(g.a)],
    h2h: duels.length ? { n: duels.length, sh: [avg('sh', g.h), avg('sh', g.a)], so: [avg('so', g.h), avg('so', g.a)], g: [avg('g', g.h), avg('g', g.a)] } : null, type, big: DERBIES.has(pair(g.h, g.a)) || undefined,
  });
}

/* ---------------------------------------------------------------- vérification en continu : annoncé / réel depuis le lancement */
const LINES = { sh: [7.5, 9.5, 11.5, 13.5, 15.5, 17.5], so: [1.5, 2.5, 3.5, 4.5, 5.5, 6.5] };
const live = { matches: 0, n: 0, said: 0, won: 0 };
for (const g of Object.values(results)) {
  if (!g.p || !usable(g)) continue;
  live.matches++;
  const check = (p, w) => { if (p < 0.5) { p = 1 - p; w = !w; } if (p >= 0.7 && p < 0.9) { live.n++; live.said += p; live.won += w; } };
  for (const s of ['sh', 'so']) for (const i of [0, 1]) for (const line of LINES[s]) check(over(line, g.p[s][i], params[s].r), g[s][i] > line);
  if (g.p.g) { const grid = scores(...g.p.g, params.g.rho); for (const line of [1.5, 2.5, 3.5, 4.5]) check(chance(grid, (i, j) => i + j > line), g.g[0] + g.g[1] > line); }
}
if (live.n) { live.said = +(live.said / live.n).toFixed(3); live.won = +(live.won / live.n).toFixed(3); }

/* ---------------------------------------------------------------- top 10 du jour et bilan */
const log = structuredClone(oldLog || { days: {} }), byDay = {};
const paris = t => new Date(t).toLocaleString('sv-SE', { timeZone: 'Europe/Paris' }), dayOf = t => paris(t).slice(0, 10);
const today = dayOf(now), morning = Number(paris(now).slice(11, 13)) >= 7;
for (const m of matches) (byDay[dayOf(m.t)] ??= []).push(m);
// Une liste déjà affichée ne bouge plus dès que son premier match a commencé
for (const [day, d] of Object.entries(log.days)) if (!d.frozen) {
  if (Math.min(...d.picks.map(x => x.t)) <= now) d.frozen = true;
  else if (!byDay[day]) delete log.days[day]; // matchs déplacés à un autre jour
}
for (const [day, ms] of Object.entries(byDay)) {
  if (log.days[day]?.frozen) continue;
  const picks = top10(ms.filter(m => m.t > now), params).map(x => ({ k: keyOf(x.m), id: x.m.id, t: x.m.t, c: x.m.c, h: short[x.m.h] || names[x.m.h], a: short[x.m.a] || names[x.m.a], s: x.s, w: x.w, l: x.l, d: x.d, p: +x.p.toFixed(3) }));
  if (picks.length) log.days[day] = { at: now, frozen: day === today && morning, picks };
}
let won = 0, lost = 0;
for (const d of Object.values(log.days)) if (d.frozen) for (const x of d.picks) {
  const r = results[x.k], s = r && !r.x ? settle(x, r) : null;
  delete x.r; delete x.v;
  if (s) { x.r = s.won ? 'won' : 'lost'; x.v = s.v; if (s.won) won++; else lost++; }
  else if (r?.x || now > x.t + (r ? 2 : 4) * 864e5) x.r = 'void'; // prolongation, statistique jamais publiée ou match reporté
}
const top = Object.fromEntries(Object.entries(log.days).filter(([day]) => day >= today).sort());

const shown = new Set(matches.flatMap(m => [m.h, m.a]));
const foot = {
  model: MODEL, at: now, comps: Object.fromEntries([...LEAGUES, ...UEFA].map(c => [c, NAMES[c]])),
  teams: Object.fromEntries([...shown].map(id => [id, { n: names[id], s: short[id] || names[id] }])),
  r: { sh: [params.sh.r, params.sh.rTotal], so: [params.so.r, params.so.rTotal] }, rho: params.g.rho, test: params.test, live, top, matches,
};
for (const m of matches) keep(now, m);
for (const [k, p] of Object.entries(pending)) if (results[k]?.p || p.t < now - 4 * 864e5) delete pending[k]; // résultat enregistré, ou match reporté
const upTo = Math.max(...list.filter(g => g.t <= now).map(g => g.t));
publish(foot, { upTo, teams: Object.fromEntries(Object.entries(names).filter(([id]) => !seed.teams[id])), short, rows: results, pending }, log);
console.log(`Foot : ${calls} appels, ${Object.keys(results).length} résultats ajoutés, ${matches.length} matchs à venir (${matches.filter(m => m.odds).length} avec cotes), vérifiés depuis le lancement : ${live.matches}`);
console.log(`Top 10 : ${Object.values(log.days).filter(d => d.frozen).length} jour(s) au bilan, ${won} ✓ / ${lost} ✗`);
}
