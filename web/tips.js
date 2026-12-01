'use strict';
/* =====================================================================
   Conseils du soir : projection de chaque joueur et paliers à jouer.
   Sources ESPN (accès libre) : matchs du jour, effectifs + blessures,
   historique match par match, classement (défense), total/écart du
   match et paliers DraftKings (cotes de référence, marché US).
   Chargé après app.js : utilise ses fonctions (getJSON, esc, fmt…).
   ===================================================================== */

const CORE = 'https://sports.core.api.espn.com/v2/sports/basketball/leagues/nba';
const WEBAPI = 'https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba';
const TIPS_KEY = 'pl.tips.v1';
const TIPS_TTL = 90 * 60e3; // l'analyse est refaite au bout d'1 h 30 (les cotes bougent)

// Marchés DraftKings « paliers » → stat suivie dans l'appli
const MARKETS = {
  'Points Milestones': { stat: 'PTS', label: 'points', short: 'pts', cv: 0.32, team: 0.9 },
  'Rebounds Milestones': { stat: 'REB', label: 'rebonds', short: 'reb', cv: 0.40, team: 0.3 },
  'Assists Milestones': { stat: 'AST', label: 'passes déc.', short: 'pd', cv: 0.45, team: 0.6 },
  'Points + Assists + Rebounds Milestones': { stat: 'PRA', label: 'pts+reb+pd', short: 'pts+reb+pd', cv: 0.27, team: 0.75 },
  '3-Point Field Goals Milestones': { stat: '3PM', label: 'paniers à 3 pts', short: 'à 3 pts', cv: 0.60, team: 0.8 },
};
const STAT_MARKET = Object.fromEntries(Object.values(MARKETS).map(m => [m.stat, m]));

// Défense par poste, recalculée chaque nuit par GitHub (scripts/build-dvp.mjs)
const DVP_URL = 'https://dadhino77.github.io/props-live/data/dvp.json';
const POS_LABEL = { G: 'les arrières', F: 'les ailiers', C: 'les pivots' };
const normPos = p => {
  const c = String(p || '').toUpperCase();
  return c.includes('C') && !c.includes('G') ? 'C' : c.includes('G') ? 'G' : c.includes('F') ? 'F' : null;
};

const tipsState = { data: null, loading: false, progress: [0, 0], error: null };

/* ------------------------------------------------------------------ outils */
async function pool(items, n, fn, onStep) {
  const out = new Array(items.length);
  let next = 0, done = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      try { out[i] = await fn(items[i]); } catch { out[i] = null; }
      onStep?.(++done, items.length);
    }
  }));
  return out;
}
const pct = p => `${Math.round(p * 100)} %`;
const odd = o => o.toFixed(2).replace('.', ',');
const num1 = v => fmt(Math.round(v * 10) / 10);

/* ------------------------------------------------------------------ sources */
async function loadStandings() {
  const d = await getJSON('https://site.api.espn.com/apis/v2/sports/basketball/nba/standings');
  const teams = {};
  for (const conf of d.children || []) {
    for (const e of conf.standings?.entries || []) {
      const st = Object.fromEntries((e.stats || []).map(x => [x.name, Number.isFinite(x.value) ? x.value : parseFloat(x.displayValue)]));
      teams[e.team.id] = { abbr: e.team.abbreviation, pf: st.avgPointsFor, pa: st.avgPointsAgainst };
    }
  }
  const list = Object.values(teams).filter(t => t.pa > 0);
  list.slice().sort((a, b) => a.pa - b.pa).forEach((t, i) => { t.defRank = i + 1; });
  const leaguePA = list.reduce((s, t) => s + t.pa, 0) / (list.length || 1);
  return { teams, leaguePA };
}

async function loadScorers() {
  const d = await getJSON(`${WEBAPI}/statistics/byathlete?region=us&lang=en&contentorigin=espn&isqualified=false&page=1&limit=300&sort=offensive.avgPoints%3Adesc`);
  const off = (d.categories || []).find(c => c.name === 'offensive');
  const iPts = off ? off.names.indexOf('avgPoints') : 0;
  const map = {};
  for (const a of d.athletes || []) {
    const c = (a.categories || []).find(x => x.name === 'offensive');
    map[a.athlete.id] = { ppg: parseFloat((c?.totals || c?.values || [])[iPts]) || 0, teamId: String(a.athlete.teamId || '') };
  }
  return map;
}

async function loadProps(gid) {
  const base = `${CORE}/events/${gid}/competitions/${gid}/odds/100/propBets?lang=en&region=us&limit=1000`;
  const first = await getJSON(base);
  let items = first.items || [];
  for (let p = 2; p <= Math.min(first.pageCount || 1, 3); p++) items = items.concat((await getJSON(`${base}&page=${p}`)).items || []);
  // Un même marché peut contenir plusieurs échelles (match entier, 1er quart-temps…) à la suite :
  // on les sépare quand le palier redescend, et on garde celle du match entier (la plus haute).
  const raw = {};
  for (const x of items) {
    const m = MARKETS[x.type?.name];
    if (!m) continue;
    const aid = (x.athlete?.$ref || '').match(/athletes\/(\d+)/)?.[1];
    const k = x.current?.target?.value;
    const o = parseFloat(x.odds?.decimal?.value);
    if (!aid || !(k > 0) || !(o > 1)) continue;
    // Cote d'ouverture (seulement si le palier n'a pas changé depuis) → mouvement du marché
    const oOpen = x.open?.target?.value === k ? parseFloat(x.odds?.decimal?.open) || null : null;
    ((raw[aid] ||= {})[m.stat] ||= []).push({ k, o, oOpen });
  }
  const out = {};
  for (const [aid, stats] of Object.entries(raw)) {
    for (const [stat, list] of Object.entries(stats)) {
      const ladders = [];
      for (const e of list) {
        const cur = ladders[ladders.length - 1];
        if (!cur || e.k <= cur[cur.length - 1].k) ladders.push([e]); else cur.push(e);
      }
      // palier « médian » de chaque échelle (cote la plus proche de 2,0) : celles du match entier
      // sont les plus hautes ; un quart-temps ou une mi-temps est nettement plus bas.
      const mid = l => l.reduce((b, e) => (Math.abs(e.o - 2) < Math.abs(b.o - 2) ? e : b)).k;
      const top = Math.max(...ladders.map(mid));
      const byK = new Map();
      for (const l of ladders) if (mid(l) >= 0.7 * top) for (const e of l) if (!byK.has(e.k)) byK.set(e.k, e);
      (out[aid] ||= {})[stat] = [...byK.values()].sort((a, b) => a.k - b.k);
    }
  }
  return out;
}

async function loadGameContext(g) {
  const d = await getJSON(`${API}/summary?event=${g.id}`);
  const pc = (d.pickcenter || [])[0];
  if (!pc || !(pc.overUnder > 0)) return { total: null };
  const homeFav = !!pc.homeTeamOdds?.favorite;
  const spread = Math.abs(Number(pc.spread) || 0);
  const homeLine = homeFav ? -spread : spread; // handicap de l'équipe à domicile
  const home = g.teams.find(t => t.home), away = g.teams.find(t => !t.home);
  return {
    total: pc.overUnder, spread, favorite: homeFav ? home.abbr : away.abbr,
    implied: { [home.id]: pc.overUnder / 2 - homeLine / 2, [away.id]: pc.overUnder / 2 + homeLine / 2 },
  };
}

async function loadGameLog(aid) {
  const d = await getJSON(`${WEBAPI}/athletes/${aid}/gamelog`);
  const N = d.names || [];
  const ix = k => N.indexOf(k);
  const seen = new Set();
  const rows = [];
  for (const st of d.seasonTypes || []) {
    if (!/regular season/i.test(st.displayName || '')) continue;
    for (const cat of st.categories || []) {
      for (const ev of cat.events || []) {
        if (seen.has(ev.eventId)) continue;
        seen.add(ev.eventId);
        const meta = d.events?.[ev.eventId] || {};
        const s = ev.stats || [];
        const n = k => parseFloat(s[ix(k)]) || 0;
        const tp = String(s[ix('threePointFieldGoalsMade-threePointFieldGoalsAttempted')] || '0-0').split('-');
        const r = { date: meta.gameDate, opp: meta.opponent?.abbreviation, min: n('minutes'), PTS: n('points'), REB: n('totalRebounds'), AST: n('assists'), '3PM': parseInt(tp[0], 10) || 0 };
        r.PRA = r.PTS + r.REB + r.AST;
        if (r.date) rows.push(r);
      }
    }
  }
  return rows.sort((a, b) => new Date(b.date) - new Date(a.date));
}

/* ------------------------------------------------------------------ modèle */
// Probabilité d'atteindre au moins k : loi binomiale négative (forte variabilité des stats NBA), Poisson sinon.
function pAtLeast(k, mu, v) {
  if (!(mu > 0)) return 0;
  let cdf = 0;
  if (v <= mu * 1.001) {
    let p = Math.exp(-mu);
    for (let i = 0; i < k; i++) { cdf += p; p *= mu / (i + 1); }
  } else {
    const r = (mu * mu) / (v - mu), q = r / (r + mu);
    let p = Math.pow(q, r);
    for (let i = 0; i < k; i++) { cdf += p; p *= ((i + r) / (i + 1)) * (1 - q); }
  }
  return Math.min(1, Math.max(0, 1 - cdf));
}

// Projection d'une stat : rythme par minute (matchs récents plus lourds) × minutes attendues, puis contexte.
function project(log, stat, factor) {
  const games = log.filter(g => g.min >= 10).slice(0, 20);
  if (games.length < 5) return null;
  let sw = 0, sS = 0, sM = 0;
  games.forEach((g, i) => { const w = 0.88 ** i; sw += w; sS += w * g[stat]; sM += w * g.min; });
  let mw = 0, mm = 0;
  games.slice(0, 10).forEach((g, i) => { const w = 0.85 ** i; mw += w; mm += w * g.min; });
  const expMin = mm / mw;
  const base = (sS / sM) * expMin;
  const mean = sS / sw;
  let v = 0;
  games.forEach((g, i) => { v += (0.88 ** i) * (g[stat] - mean) ** 2; });
  v /= sw;
  const mu = base * factor;
  const scale = mean > 0 ? mu / mean : 1;
  const n = games.length, prior = (STAT_MARKET[stat].cv * mu) ** 2;
  const variance = (n * v * scale * scale + 8 * prior) / (n + 8) + (0.07 * mu) ** 2;
  return { mu, variance, expMin, n };
}

/* ------------------------------------------------------------------ analyse */
async function buildTips(onStep) {
  const sb = await getJSON(`${API}/scoreboard`);
  const day = sb.day?.date;
  const games = (sb.events || []).map(e => parseGame(e.id, e.competitions[0], e.status)).filter(g => g.state === 'pre');
  if (!games.length) return { day, at: Date.now(), games: 0, players: 0, picks: [] };

  const [stand, scorers, dvp] = await Promise.all([
    loadStandings(), loadScorers().catch(() => ({})),
    getJSON(DVP_URL).catch(() => getJSON('data/dvp.json')).catch(() => null),
  ]);
  const perGame = await pool(games, 4, async g => {
    const [ctx, props] = await Promise.all([loadGameContext(g).catch(() => ({ total: null })), loadProps(g.id).catch(() => ({}))]);
    await Promise.allSettled(g.teams.map(t => getRoster(t.id)));
    return { g, ctx, props };
  });

  // Joueurs proposés par le bookmaker ce soir
  const cands = [];
  for (const pg of perGame) {
    if (!pg) continue;
    for (const aid of Object.keys(pg.props)) {
      const team = pg.g.teams.find(t => state.rosters[t.id]?.some(p => p.id === aid));
      if (!team) continue;
      const player = state.rosters[team.id].find(p => p.id === aid);
      if (player.inj === 'Out' || player.inj === 'Doubtful') continue;
      cands.push({ aid, player, team, opp: pg.g.teams.find(t => t.id !== team.id), g: pg.g, ctx: pg.ctx, markets: pg.props[aid] });
    }
  }
  const logs = await pool(cands, 6, c => loadGameLog(c.aid), onStep);

  const now = Date.now();
  const entries = [];
  cands.forEach((c, i) => {
    const log = logs[i];
    if (!log || log.length < 5) return;

    // --- contexte du match
    const tStats = stand.teams[c.team.id], oStats = stand.teams[c.opp.id];
    let teamF = 1;
    if (c.ctx.total && tStats?.pf) teamF = c.ctx.implied[c.team.id] / tStats.pf;
    else if (oStats?.pa) teamF = 1 + 0.5 * (oStats.pa / stand.leaguePA - 1);
    let blow = 1;
    if (c.ctx.spread >= 9) blow = 1 - Math.min(0.06, (c.ctx.spread - 9) * 0.007);
    const last = log[0] && new Date(log[0].date);
    const b2b = last && (new Date(c.g.date) - last) < 30 * 3600e3;
    // Coéquipiers absents → plus de ballons pour les meilleurs scoreurs
    const roster = state.rosters[c.team.id] || [];
    const outMates = roster.filter(p => p.id !== c.aid && p.inj === 'Out' && (scorers[p.id]?.ppg || 0) >= 12);
    const outPts = outMates.reduce((s, p) => s + scorers[p.id].ppg, 0);
    const teamTop = roster.map(p => scorers[p.id]?.ppg || 0).sort((a, b) => b - a);
    const myPpg = scorers[c.aid]?.ppg || 0;
    const isTop = myPpg > 0 && myPpg >= (teamTop[2] || 0);
    const usage = outPts > 0 ? 1 + Math.min(0.10, 0.003 * outPts) * (isTop ? 1 : 0.5) : 1;
    // Défense par poste de l'adversaire (arrières / ailiers / pivots)
    const pos = normPos(c.player.pos);
    const dTeam = pos && dvp?.teams?.[c.opp.id]?.[pos], dLg = pos && dvp?.league?.[pos];

    for (const [stat, ladders] of Object.entries(c.markets)) {
      const m = STAT_MARKET[stat];
      const statUsage = stat === 'REB' ? 1 + (usage - 1) * 0.4 : usage;
      let dvpF = 1, dvpInfo = null;
      if (dTeam && dLg?.[stat] > 0) {
        const ratio = dTeam[stat] / dLg[stat];
        // Pour les points, la défense globale est déjà dans le total du match : on ne garde
        // que ce qui est propre au poste. Rebonds et passes : l'écart au poste compte en entier.
        const sumT = ['G', 'F', 'C'].reduce((s, p) => s + (dvp.teams[c.opp.id][p]?.[stat] || 0), 0);
        const sumL = ['G', 'F', 'C'].reduce((s, p) => s + (dvp.league[p]?.[stat] || 0), 0);
        const rel = stat === 'REB' || stat === 'AST' || !(sumT > 0 && sumL > 0) ? ratio : ratio / (sumT / sumL);
        dvpF = Math.min(1.08, Math.max(0.92, 1 + 0.5 * (rel - 1)));
        dvpInfo = { pos, allowed: dTeam[stat], rank: dTeam.rank?.[stat], n: dvp.teamsCount || 30 };
      }
      const factor = (1 + m.team * (teamF - 1)) * blow * (b2b ? 0.97 : 1) * statUsage * dvpF;
      const pr = project(log, stat, factor);
      if (!pr || pr.expMin < 20) continue;
      const last20 = log.slice(0, 20);
      const h2h = log.filter(g => g.opp && g.opp === c.opp.abbr).map(g => g[stat]);
      for (const { k, o, oOpen } of ladders) {
        if (o < 1.25 || o > 4) continue;
        const hits = last20.filter(g => g[stat] >= k).length;
        // Modèle (75 %) + taux de réussite réel sur les 20 derniers matchs (25 %, lissé)
        const pRaw = 0.75 * pAtLeast(k, pr.mu, pr.variance) + 0.25 * (hits + 1) / (last20.length + 2);
        entries.push({
          aid: c.aid, name: c.player.name, inj: c.player.inj, teamId: c.team.id, teamAbbr: c.team.abbr,
          oppAbbr: c.opp.abbr, home: c.team.home, game: c.g, stat, k, o, oOpen, h2h, pRaw, pMarket: 0.95 / o,
          mu: pr.mu, sd: Math.sqrt(pr.variance), expMin: pr.expMin, hits, of: last20.length,
          l5: avg(log.slice(0, 5), stat), season: avg(log, stat), ppg: myPpg,
          ctx: { teamF, blow, b2b, dvp: dvpInfo, outMates: outMates.map(p => ({ name: p.name, ppg: scorers[p.id].ppg })), oppRank: oStats?.defRank, oppPA: oStats?.pa, total: c.ctx.total, spread: c.ctx.spread, implied: c.ctx.implied?.[c.team.id], teamPF: tStats?.pf },
        });
      }
    }
  });

  // Calibration sur le marché : pour chaque stat, on mesure l'écart habituel entre le modèle
  // et DraftKings sur tous les paliers de la soirée, et on le retire. Il ne reste que les
  // paliers où le modèle voit PLUS que d'habitude (et pas un biais général d'optimisme).
  const logit = p => Math.log(p / (1 - p));
  const sig = x => 1 / (1 + Math.exp(-x));
  const clamp = p => Math.min(0.99, Math.max(0.01, p));
  const bias = {};
  for (const stat of Object.keys(STAT_MARKET)) {
    const diffs = entries.filter(e => e.stat === stat).map(e => logit(clamp(e.pRaw)) - logit(clamp(e.pMarket))).sort((a, b) => a - b);
    bias[stat] = diffs.length >= 8 ? diffs[Math.floor(diffs.length / 2)] : 0;
  }
  for (const e of entries) {
    e.pModel = sig(logit(clamp(e.pRaw)) - bias[e.stat]);
    e.p = 0.55 * e.pModel + 0.45 * e.pMarket; // on ne croit pas aveuglément le modèle
    e.ev = e.p * e.o - 1;
  }
  const picks = entries.filter(e =>
    e.o >= 1.3 && e.o <= 3.2
    && Math.abs(e.pModel - e.pMarket) <= 0.2 // gros écart = donnée faussée ou info qu'on n'a pas (blessure…)
    && (e.hits + 1) / (e.of + 2) >= e.p - 0.12 // le passé récent doit confirmer
    && !(e.oOpen && e.o / e.oOpen >= 1.12) // la cote a monté depuis l'ouverture : les parieurs avertis jouent contre
    && e.p >= 0.5 && e.ev >= 0.03);

  // Repères stars : pour chaque gros scoreur, le palier de points à ~65 % de chances
  const starBest = {};
  for (const e of entries) {
    if (e.stat !== 'PTS' || e.ppg < 18 || e.o < 1.2 || e.o > 2.6) continue;
    const gap = Math.abs(e.p - 0.65);
    if (!starBest[e.aid] || gap < starBest[e.aid].gap) starBest[e.aid] = { ...e, gap };
  }
  const stars = Object.values(starBest).sort((a, b) => b.ppg - a.ppg).slice(0, 12)
    .map(({ aid, name, teamAbbr, oppAbbr, home, game, teamId, k, o, p, ev, mu, ppg }) => ({ aid, name, teamAbbr, oppAbbr, home, game, teamId, stat: 'PTS', k, o, p, ev, mu, ppg }));

  // Un seul pari par joueur (le plus rentable), 3 max par match, top 10
  const best = {};
  for (const p of picks) if (!best[p.aid] || score(p) > score(best[p.aid])) best[p.aid] = p;
  const perMatch = {};
  const top = Object.values(best).sort((a, b) => score(b) - score(a)).filter(p => {
    perMatch[p.game.id] = (perMatch[p.game.id] || 0) + 1;
    return perMatch[p.game.id] <= 3;
  }).slice(0, 10);
  top.forEach(p => { p.reasons = explain(p); });
  return { day, at: now, games: games.length, players: cands.length, considered: entries.length, bias, picks: top, stars };
}

const avg = (rows, stat) => rows.length ? rows.reduce((s, r) => s + r[stat], 0) / rows.length : 0;
// Classement : la valeur d'abord, mais une bonne probabilité compte (les gros coups sont moins fiables)
const score = p => p.ev * p.p;

function explain(p) {
  const m = STAT_MARKET[p.stat], c = p.ctx, out = [];
  out.push(['ok', `A atteint ${p.k}+ ${m.short} dans <b>${p.hits} de ses ${p.of}</b> derniers matchs`]);
  const form = p.season > 0 ? p.l5 / p.season - 1 : 0;
  if (form >= 0.1) out.push(['ok', `En forme : ${num1(p.l5)} ${m.short} sur ses 5 derniers (moyenne ${num1(p.season)})`]);
  else if (form <= -0.1) out.push(['warn', `Moins bien récemment : ${num1(p.l5)} ${m.short} sur ses 5 derniers (moyenne ${num1(p.season)})`]);
  // Défense par poste : rang 1 = l'équipe qui concède le moins à ce poste
  const d = c.dvp;
  if (d?.rank) {
    const vs = `${POS_LABEL[d.pos]} (${num1(d.allowed)} ${m.short} concédés par match à ce poste)`;
    if (d.rank >= d.n - 6) out.push(['ok', `${esc(p.oppAbbr)} : ${d.rank}e défense sur ${d.n} contre ${vs}`]);
    else if (d.rank <= 7) out.push(['warn', `${esc(p.oppAbbr)} : ${d.rank === 1 ? 'meilleure' : `${d.rank}e meilleure`} défense contre ${vs}`]);
  }
  if (c.oppRank >= 21) out.push(['ok', `${esc(p.oppAbbr)} : ${c.oppRank}e défense de la ligue (${num1(c.oppPA)} pts encaissés)`]);
  else if (c.oppRank && c.oppRank <= 8) out.push(['warn', `${esc(p.oppAbbr)} : ${c.oppRank}e meilleure défense (${num1(c.oppPA)} pts encaissés)`]);
  if (c.implied && c.teamPF) {
    const d = c.implied - c.teamPF;
    if (d >= 3) out.push(['ok', `${esc(p.teamAbbr)} attendu à ${Math.round(c.implied)} pts ce soir (moyenne ${num1(c.teamPF)})`]);
    else if (d <= -3) out.push(['warn', `${esc(p.teamAbbr)} attendu à seulement ${Math.round(c.implied)} pts (moyenne ${num1(c.teamPF)})`]);
  }
  for (const o of c.outMates.slice(0, 2)) out.push(['ok', `Absence de ${esc(o.name)} (${num1(o.ppg)} pts/match) : plus de ballons`]);
  if (c.spread >= 11) out.push(['warn', `Écart prévu de ${num1(c.spread)} pts : risque de sortie anticipée`]);
  if (c.b2b) out.push(['warn', '2e match en 2 soirs : fatigue possible']);
  if (p.inj) out.push(['warn', `Statut ${esc(INJ[p.inj] || p.inj)} : vérifie qu'il joue avant de parier`]);
  // Mouvement de cote depuis l'ouverture : quand elle baisse, les parieurs avertis jouent ce palier
  if (p.oOpen && Math.abs(p.oOpen - p.o) / p.oOpen >= 0.07) {
    if (p.o < p.oOpen) out.push(['ok', `Cote en baisse chez DraftKings (${odd(p.oOpen)} → ${odd(p.o)}) : l'argent va dans ce sens`]);
    else out.push(['warn', `Cote en hausse chez DraftKings (${odd(p.oOpen)} → ${odd(p.o)}) : le marché doute`]);
  }
  if (p.h2h?.length) {
    const v = p.h2h.slice(0, 4);
    out.push(['info', `Contre ${esc(p.oppAbbr)} cette saison : ${v.length > 1 ? `${v.slice(0, -1).join(', ')} et ${v[v.length - 1]}` : v[0]} ${m.short}`]);
  }
  out.push(['info', `Projection ${num1(p.mu)} ${m.short} (± ${num1(p.sd)}) en ${Math.round(p.expMin)} min`]);
  return out;
}

/* ------------------------------------------------------------------ bilan des conseils */
// Chaque conseil affiché est enregistré une fois (le premier du soir pour un joueur), avec sa cote
// et sa probabilité du moment, puis vérifié sur la feuille de match. Rien n'est réécrit après coup.
const LOG_KEY = 'pl.tipslog.v1';
const tipsLog = () => load(LOG_KEY, {});
const saveTipsLog = log => { try { localStorage.setItem(LOG_KEY, JSON.stringify(log)); } catch { /* plein */ } };

function recordPicks(data) {
  const log = tipsLog();
  let changed = false;
  for (const p of data.picks || []) {
    const key = `${data.day}:${p.aid}`;
    if (log[key]) continue;
    log[key] = {
      day: data.day, at: data.at, aid: p.aid, name: p.name, teamAbbr: p.teamAbbr, oppAbbr: p.oppAbbr, home: p.home,
      gameId: p.game.id, date: p.game.date, stat: p.stat, k: p.k, o: p.o, p: p.p, result: null, value: null,
    };
    changed = true;
  }
  if (changed) saveTipsLog(log);
}

// Vérifie les conseils dont le match devrait être fini (feuille de match ESPN).
async function settleTips() {
  const log = tipsLog();
  const pending = Object.values(log).filter(e => !e.result && Date.now() - new Date(e.date).getTime() > 2.5 * 3600e3);
  if (!pending.length) return false;
  let changed = false;
  await pool([...new Set(pending.map(e => e.gameId))], 3, async id => {
    const { game, players } = parseSummary(await getJSON(`${API}/summary?event=${id}`));
    const voidGame = VOID_STATUS.includes(game.sname);
    if (game.state !== 'post' && !voidGame) return;
    for (const e of pending.filter(x => x.gameId === id)) {
      const pl = players[e.aid];
      if (voidGame || !pl || pl.dnp || !pl.s) e.result = 'void';
      else { e.value = STAT[e.stat].f(pl.s); e.result = e.value >= e.k ? 'won' : 'lost'; }
      changed = true;
    }
  });
  if (changed) saveTipsLog(log);
  return changed;
}

function tipsRecord() {
  const all = Object.values(tipsLog());
  const settled = all.filter(e => e.result === 'won' || e.result === 'lost');
  const won = settled.filter(e => e.result === 'won').length;
  const profit = settled.reduce((s, e) => s + (e.result === 'won' ? e.o - 1 : -1), 0);
  return {
    all, settled: settled.length, won, lost: settled.length - won,
    void: all.filter(e => e.result === 'void').length, pending: all.filter(e => !e.result).length,
    hit: settled.length ? won / settled.length : 0,
    expected: settled.length ? settled.reduce((s, e) => s + e.p, 0) / settled.length : 0,
    profit, roi: settled.length ? profit / settled.length : 0,
    since: all.map(e => e.day).sort()[0],
  };
}

const REC_SHORT = { PTS: 'pts', REB: 'reb', AST: 'pd', PRA: 'P+R+P', '3PM': '3pts' };
const shortDay = iso => new Date(iso + 'T12:00:00Z').toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const euros = v => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(2).replace('.', ',')} €`;

function recordSection() {
  const r = tipsRecord();
  if (!r.all.length) {
    return `<section class="record empty-record"><b>Bilan des conseils</b>
      <p>Il se remplira au fil des soirs : chaque conseil affiché est enregistré avec sa cote, puis vérifié après le match.</p></section>`;
  }
  const days = {};
  for (const e of r.all) (days[e.day] ||= []).push(e);
  const icon = { won: '✓', lost: '✗', void: '–' };
  const rows = Object.keys(days).sort().reverse().map(day => {
    const list = days[day].sort((a, b) => (a.result ? 1 : 0) - (b.result ? 1 : 0) || a.name.localeCompare(b.name));
    const dayProfit = list.reduce((s, e) => s + (e.result === 'won' ? e.o - 1 : e.result === 'lost' ? -1 : 0), 0);
    const done = list.some(e => e.result === 'won' || e.result === 'lost');
    return `<div class="rec-day"><div class="rec-day-head"><b>Nuit du ${shortDay(day)}</b>${done ? `<span class="${dayProfit >= 0 ? 'pos' : 'neg'}">${euros(dayProfit)}</span>` : ''}</div>
      ${list.map(e => `<div class="rec-row ${e.result || 'pending'}">
        <span class="rec-ico">${e.result ? icon[e.result] : '⏳'}</span>
        <span class="rec-name">${esc(e.name)}</span>
        <span class="rec-bet">${e.k}+ ${REC_SHORT[e.stat] || e.stat} @ ${odd(e.o)}</span>
        <span class="rec-res">${e.result === 'void' ? 'annulé' : e.result ? `${e.value}` : 'en attente'}</span>
      </div>`).join('')}</div>`;
  }).join('');
  const verdict = r.settled < 30
    ? `Encore trop tôt pour juger : il faut au moins une centaine de conseils pour séparer la méthode de la chance.`
    : r.hit >= r.expected - 0.03 ? `La réussite colle aux probabilités annoncées : le modèle est bien calibré.`
    : `La réussite est en dessous des probabilités annoncées : le modèle est trop optimiste, prudence.`;
  return `<section class="record">
    <div class="rec-top"><b>Bilan des conseils</b><small>depuis le ${shortDay(r.since)}</small></div>
    ${r.settled ? `<div class="rec-kpis">
      <div><small>Réussite</small><b>${pct(r.hit)}</b><span>attendu ${pct(r.expected)}</span></div>
      <div><small>Résultat</small><b class="${r.profit >= 0 ? 'pos' : 'neg'}">${euros(r.profit)}</b><span>1 € par conseil</span></div>
      <div><small>Rentabilité</small><b class="${r.roi >= 0 ? 'pos' : 'neg'}">${r.roi >= 0 ? '+' : ''}${Math.round(r.roi * 100)} %</b><span>${r.won} ✓ · ${r.lost} ✗${r.void ? ` · ${r.void} annulé${r.void > 1 ? 's' : ''}` : ''}</span></div>
    </div><p class="rec-verdict">${verdict}</p>` : `<p class="rec-verdict">${r.pending} conseil${r.pending > 1 ? 's' : ''} en attente du résultat des matchs.</p>`}
    <details class="rec-detail"><summary>Voir le détail</summary>${rows}</details>
    <p class="fine">Calculé aux cotes DraftKings du moment du conseil. Avec des cotes françaises plus basses, le résultat serait moins bon.</p>
  </section>`;
}

/* ------------------------------------------------------------------ affichage */
async function loadTips(force) {
  const cached = load(TIPS_KEY, null);
  if (!force && cached && Date.now() - cached.at < TIPS_TTL) { tipsState.data = cached; recordPicks(cached); renderTipsBody(); return; }
  if (tipsState.loading) return;
  tipsState.loading = true;
  tipsState.error = null;
  tipsState.progress = [0, 0];
  renderTipsBody();
  try {
    const data = await buildTips((done, total) => { tipsState.progress = [done, total]; renderTipsProgress(); });
    tipsState.data = data;
    try { localStorage.setItem(TIPS_KEY, JSON.stringify(data)); } catch { /* stockage plein : tant pis */ }
    recordPicks(data);
  } catch (e) {
    tipsState.error = 'Analyse impossible pour le moment. Vérifie ta connexion.';
    tipsState.data = cached;
  }
  tipsState.loading = false;
  renderTipsBody();
}

function renderTips() {
  app.innerHTML = `
    <header class="bar">
      <div class="brand">${ICON.ball}<span>Props <em>Live</em></span></div>
      <div class="bar-actions">
        <button class="icon-btn" data-act="tips-refresh" aria-label="Relancer l'analyse">${ICON.refresh}</button>
        <button class="icon-btn" data-act="settings" aria-label="Réglages">${ICON.gear}</button>
      </div>
    </header>
    ${tabsHTML('tips')}
    <main id="tips" class="tips"></main>`;
  loadTips(false);
  // Vérifie en arrière-plan les conseils des soirs précédents, puis met le bilan à jour
  settleTips().then(changed => { if (changed && !tipsState.loading) renderTipsBody(); }).catch(() => {});
}

function renderTipsProgress() {
  const el = $('#tips-progress');
  if (!el) return;
  const [d, t] = tipsState.progress;
  el.querySelector('i').style.width = t ? `${Math.round((d / t) * 100)}%` : '8%';
  el.querySelector('span').textContent = t ? `Analyse des joueurs… ${d}/${t}` : 'Récupération des matchs et des cotes…';
}

function renderTipsBody() {
  const el = $('#tips');
  if (!el) return;
  const d = tipsState.data;
  if (tipsState.loading) {
    el.innerHTML = `<div class="tips-loading" id="tips-progress"><div class="tips-bar"><i></i></div><span></span>
      <p>J'épluche l'historique de chaque joueur, la défense adverse, le total du match, les blessures et les cotes. Compte 20 à 40 secondes.</p></div>`;
    renderTipsProgress();
    return;
  }
  if (!d) { el.innerHTML = `<div class="loading err">${esc(tipsState.error || 'Aucune analyse.')}</div>`; return; }

  const when = new Date(d.at).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  const head = `<div class="tips-head">
      <div><b>${d.picks.length ? `${d.picks.length} paliers conseillés` : 'Aucun palier conseillé'}</b>
      <small>${d.players} joueurs · ${(d.considered || 0).toLocaleString('fr-FR')} paliers étudiés · ${d.games} match${d.games > 1 ? 's' : ''} · ${when}</small></div>
      ${tipsState.error ? `<span class="tag warn">Hors ligne</span>` : ''}
    </div>`;
  const body = d.picks.length ? d.picks.map((p, i) => pickCard(p, i)).join('')
    : `<div class="empty small"><p>${d.games ? "Ce soir, aucun palier n'offre assez de valeur par rapport aux cotes. C'est aussi ça, parier en expert : ne pas jouer quand il n'y a rien à prendre." : "Pas de match à venir aujourd'hui. Reviens avant le prochain soir de NBA."}</p></div>`;
  el.innerHTML = head + body + starsSection(d.stars || []) + recordSection() + tipsFooter();
}

// Repères pour les paris habituels sur les stars : pas forcément de la value, mais la cote juste.
function starsSection(stars) {
  if (!stars.length) return '';
  return `<section class="stars-box">
    <h3>Repères stars · points</h3>
    <p>Le palier qui a environ 2 chances sur 3 de passer. Joue-le seulement si ta cote est au moins égale à la cote mini.</p>
    ${stars.map((s, i) => {
      const k = kickoff(s.game.date);
      const followed = bets.some(b => b.gameId === s.game.id && b.athleteId === s.aid && b.stat === 'PTS' && b.line === s.k - 0.5 && b.side === 'over');
      return `<div class="star-row">
        <img class="avatar sm" src="${headshot(s.aid, 96)}" alt="" loading="lazy">
        <div class="star-who"><b>${esc(s.name)}</b><small>${esc(s.teamAbbr)} ${s.home ? 'vs' : '@'} ${esc(s.oppAbbr)} · ${k.time}</small></div>
        <div class="star-bet"><b>${s.k}+ pts</b><small>${pct(s.p)} · mini <strong>${odd(1 / s.p)}</strong></small></div>
        <button class="icon-btn star-add" data-act="follow" data-src="stars" data-i="${i}" ${followed ? 'disabled' : ''} aria-label="Suivre ce pari">${followed ? '✓' : ICON.plus}</button>
      </div>`;
    }).join('')}
  </section>`;
}

function pickCard(p, i) {
  const m = STAT_MARKET[p.stat];
  const k = kickoff(p.game.date);
  const mini = 1 / p.p;
  const stars = p.p >= 0.65 && p.ev >= 0.06 ? 3 : p.p >= 0.55 && p.ev >= 0.04 ? 2 : 1;
  const followed = bets.some(b => b.gameId === p.game.id && b.athleteId === p.aid && b.stat === p.stat && b.line === p.k - 0.5 && b.side === 'over');
  return `<article class="pick">
    <div class="pick-top">
      <span class="pick-rank">${i + 1}</span>
      <img class="avatar" src="${headshot(p.aid)}" alt="" loading="lazy">
      <div class="pick-who">
        <b>${esc(p.name)}</b>
        <small>${esc(p.teamAbbr)} ${p.home ? 'vs' : '@'} ${esc(p.oppAbbr)} · ${k.day} ${k.time}</small>
      </div>
      <div class="pick-proba"><b>${pct(p.p)}</b><small>chances</small></div>
    </div>
    <div class="pick-bet">
      <div class="pick-palier"><b>${p.k}+ ${esc(m.label)}</b><span class="stars" aria-label="Confiance ${stars} sur 3">${'★'.repeat(stars)}<i>${'★'.repeat(3 - stars)}</i></span></div>
      <div class="pick-odds">
        <div><small>Cote mini</small><b>${odd(mini)}</b></div>
        <div><small>DraftKings</small><b>${odd(p.o)}</b></div>
        <div><small>Value</small><b class="pos">+${Math.round(p.ev * 100)} %</b></div>
      </div>
    </div>
    <ul class="pick-why">${p.reasons.map(([t, txt]) => `<li class="${t}">${txt}</li>`).join('')}</ul>
    <button class="btn ${followed ? 'ghost' : 'primary'} block small" data-act="follow" data-i="${i}" ${followed ? 'disabled' : ''}>${followed ? '✓ Dans mes paris' : `${ICON.plus} Suivre : plus de ${fmt(p.k - 0.5)} ${esc(m.short)}`}</button>
  </article>`;
}

function tipsFooter() {
  return `<details class="tips-method">
      <summary>Comment sont choisis ces paliers ?</summary>
      <p>Pour chaque joueur proposé par le bookmaker : son rythme par minute sur ses 20 derniers matchs (les plus récents comptent plus) × les minutes qu'il joue en ce moment. On ajuste avec les points attendus pour son équipe ce soir (total et écart du match), la défense adverse, sa défense contre le poste du joueur (arrières, ailiers ou pivots, recalculée chaque nuit sur toutes les feuilles de match de la saison), les absences de coéquipiers, le risque de match plié et la fatigue (2 matchs en 2 soirs). Le mouvement de la cote depuis l'ouverture et les matchs déjà joués contre cet adversaire sont affichés en plus.</p>
      <p>On en tire la probabilité de chaque palier, mélangée à celle du marché (les bookmakers sont bons : ça évite les fausses bonnes affaires). La <b>value</b> compare cette probabilité à la cote DraftKings. On garde le meilleur palier par joueur, 3 maximum par match.</p>
    </details>
    <div class="tips-warn">
      <p><b>Cote mini</b> = la cote en dessous de laquelle le pari ne vaut pas le coup. Les cotes françaises sont souvent plus basses que DraftKings : <b>ne joue que si ta cote est au moins égale à la cote mini.</b></p>
      <p>Ce sont des probabilités, pas des certitudes : même un pari à 70 % est perdu 3 fois sur 10. Mise petit (1 à 2 % de ta cagnotte par pari) et évite les combinés, qui multiplient la marge du bookmaker.</p>
      <p class="fine">Jouer comporte des risques : endettement, dépendance… Appelle le 09 74 75 13 13 (appel non surtaxé).</p>
    </div>`;
}

function followPick(i, src = 'picks') {
  const p = tipsState.data?.[src]?.[i];
  if (!p) return;
  const keepScroll = window.scrollY;
  const g = p.game;
  bets.push({
    id: uid(), gameId: g.id, date: g.date, matchup: `${g.teams[0].abbr} @ ${g.teams[1].abbr}`,
    athleteId: p.aid, name: p.name, teamId: p.teamId, teamAbbr: p.teamAbbr,
    stat: p.stat, side: 'over', line: p.k - 0.5, created: Date.now(), n: {},
  });
  if (!cache.games[g.id]) cache.games[g.id] = { ...g };
  persist();
  toast(`<b>Ajouté à Mes paris ✓</b><span>${esc(p.name)} · plus de ${fmt(p.k - 0.5)} ${esc(STAT_MARKET[p.stat].short)}</span>`, 'won');
  renderTipsBody();
  window.scrollTo(0, keepScroll);
  refresh(true).then(schedule);
}
