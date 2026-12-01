// Défense par poste (« DvP ») : ce que chaque équipe concède par match aux arrières (G),
// ailiers (F) et pivots (C), calculé sur toutes les feuilles de match de la saison régulière.
// Lancé chaque nuit par GitHub Actions (.github/workflows/pages.yml) ; résultat : web/data/dvp.json
// Usage : node scripts/build-dvp.mjs [fichier de sortie]
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const API = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba';
const OUT = process.argv[2] || 'web/data/dvp.json';
const STATS = ['PTS', 'REB', 'AST', '3PM'];
const POS = ['G', 'F', 'C'];

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function get(url, tries = 4) {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url, { headers: { Accept: 'application/json' } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } catch (e) {
      if (i >= tries - 1) throw e;
      await sleep(1500 * (i + 1));
    }
  }
}
async function pool(items, n, fn) {
  const out = [];
  let next = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (next < items.length) { const i = next++; try { out[i] = await fn(items[i]); } catch (e) { out[i] = null; console.warn('échec', items[i], e.message); } }
  }));
  return out;
}
const normPos = p => { const c = String(p || '').toUpperCase(); return c.includes('C') && !c.includes('G') ? 'C' : c.includes('G') ? 'G' : c.includes('F') ? 'F' : null; };

// 1. Jours de match de la saison passés
const sb = await get(`${API}/scoreboard`);
const league = sb.leagues[0];
const today = new Date().toISOString().slice(0, 10);
const days = (league.calendar || []).map(d => d.slice(0, 10)).filter(d => d < today);

// 2. Matchs terminés de saison régulière
const boards = await pool(days, 6, d => get(`${API}/scoreboard?dates=${d.replace(/-/g, '')}`));
const gameIds = [];
for (const b of boards) for (const e of b?.events || []) {
  if (e.season?.type === 2 && e.status?.type?.completed) gameIds.push(e.id);
}
console.log(`${days.length} jours, ${gameIds.length} matchs terminés`);

// 3. Ce que chaque défense concède, par poste
const acc = {}; // teamId -> { abbr, games, G: {PTS..}, F, C }
const blank = () => Object.fromEntries(STATS.map(s => [s, 0]));
const summaries = await pool(gameIds, 8, id => get(`${API}/summary?event=${id}`));
for (const d of summaries) {
  const teams = d?.boxscore?.players;
  if (!teams || teams.length !== 2) continue;
  for (let t = 0; t < 2; t++) {
    const attack = teams[t], defense = teams[1 - t];
    const defId = String(defense.team.id);
    const box = acc[defId] ||= { abbr: defense.team.abbreviation, games: 0, G: blank(), F: blank(), C: blank() };
    box.games++;
    const st = attack.statistics?.[0];
    if (!st) continue;
    const N = st.names || st.labels || [];
    const at = (a, k) => a.stats[N.indexOf(k)];
    for (const a of st.athletes || []) {
      if (!a.stats?.length) continue;
      const pos = normPos(a.athlete?.position?.abbreviation);
      if (!pos) continue;
      box[pos].PTS += +at(a, 'PTS') || 0;
      box[pos].REB += +at(a, 'REB') || 0;
      box[pos].AST += +at(a, 'AST') || 0;
      box[pos]['3PM'] += parseInt(String(at(a, '3PT') || '0').split('-')[0], 10) || 0;
    }
  }
}

// 4. Moyennes par match, moyenne de la ligue et rang (1 = celle qui concède le moins)
const teams = {};
for (const [id, b] of Object.entries(acc)) {
  if (!b.games) continue;
  teams[id] = { abbr: b.abbr, games: b.games };
  for (const p of POS) {
    teams[id][p] = Object.fromEntries(STATS.map(s => [s, +(b[p][s] / b.games).toFixed(2)]));
    teams[id][p].PRA = +(teams[id][p].PTS + teams[id][p].REB + teams[id][p].AST).toFixed(2);
  }
}
const ids = Object.keys(teams);
const leagueAvg = {};
for (const p of POS) {
  leagueAvg[p] = {};
  for (const s of [...STATS, 'PRA']) {
    leagueAvg[p][s] = +(ids.reduce((sum, id) => sum + teams[id][p][s], 0) / ids.length).toFixed(2);
    ids.slice().sort((a, b) => teams[a][p][s] - teams[b][p][s]).forEach((id, i) => { (teams[id][p].rank ||= {})[s] = i + 1; });
  }
}

const out = { updated: new Date().toISOString(), season: league.season?.displayName, games: gameIds.length, teamsCount: ids.length, league: leagueAvg, teams };
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(out));
console.log(`OK : ${ids.length} équipes, écrit dans ${OUT}`);
