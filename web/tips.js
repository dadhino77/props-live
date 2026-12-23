'use strict';
/* @shared-engine:start */
// Ce bloc est aussi exécuté par le serveur (scripts/build-tips.mjs) : pas d'accès à la page ici.
/* =====================================================================
   Moteur des conseils du soir (sans affichage) : projection de chaque
   joueur, probabilité des paliers, sélection, explications, bilan.
   Utilisé par l'appli (tips.js) ET par le serveur (scripts/build-tips.mjs,
   lancé par GitHub Actions). Dépend de core.js.
   Sources ESPN : matchs du jour, effectifs + blessures, historique match
   par match, classement, total/écart et paliers DraftKings (marché US).
   =====================================================================*/
const CORE = 'https://sports.core.api.espn.com/v2/sports/basketball/leagues/nba';
const WEBAPI = 'https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba';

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
        const r = { date: meta.gameDate, opp: meta.opponent?.abbreviation, home: meta.atVs !== '@', min: n('minutes'), PTS: n('points'), REB: n('totalRebounds'), AST: n('assists'), '3PM': parseInt(tp[0], 10) || 0 };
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
// opts.dvp : défense par poste déjà chargée (serveur) ; opts.log : bilan officiel (auto-correction)
async function buildTips(onStep, opts = {}) {
  const sb = await getJSON(`${API}/scoreboard`);
  const day = sb.day?.date;
  const games = (sb.events || []).map(e => parseGame(e.id, e.competitions[0], e.status)).filter(g => g.state === 'pre');
  if (!games.length) return { day, at: Date.now(), games: 0, players: 0, picks: [], stars: [] };

  const [stand, scorers, dvp] = await Promise.all([
    loadStandings(), loadScorers().catch(() => ({})),
    opts.dvp !== undefined ? opts.dvp : getJSON(DVP_URL).catch(() => getJSON('data/dvp.json')).catch(() => null),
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
      const team = pg.g.teams.find(t => rosters[t.id]?.some(p => p.id === aid));
      if (!team) continue;
      const player = rosters[team.id].find(p => p.id === aid);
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
    // Fatigue : 3e match en 4 soirs
    const tonight = new Date(c.g.date).getTime();
    const daysAgo = r => (tonight - new Date(r.date).getTime()) / 864e5;
    const threeInFour = !b2b && log.filter(r => daysAgo(r) < 3.6).length >= 2;
    // Retour de blessure : longue absence avant ce soir, ou juste avant un de ses 2 derniers matchs
    const gapBefore = j => (log[j + 1] ? (new Date(log[j].date) - new Date(log[j + 1].date)) / 864e5 : 0);
    let comeback = null;
    if (log[0] && daysAgo(log[0]) >= 8) comeback = { days: Math.round(daysAgo(log[0])), since: 0 };
    else for (let j = 0; j < 2; j++) if (gapBefore(j) >= 8) { comeback = { days: Math.round(gapBefore(j)), since: j + 1 }; break; }
    const fatigue = (b2b ? 0.97 : threeInFour ? 0.98 : 1) * (comeback ? (comeback.since === 0 ? 0.9 : 0.95) : 1);
    // Coéquipiers absents → plus de ballons pour les meilleurs scoreurs
    const roster = rosters[c.team.id] || [];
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
      // Domicile / extérieur : écart du joueur selon le côté (fortement lissé, ±4 % max)
      let haF = 1, ha = null;
      const played = log.filter(r => r.min >= 10), side = played.filter(r => r.home === c.team.home);
      if (side.length >= 4 && played.length - side.length >= 4 && avg(played, stat) > 0) {
        const ratio = avg(side, stat) / avg(played, stat);
        haF = Math.min(1.04, Math.max(0.96, 1 + 0.3 * (ratio - 1)));
        if (Math.abs(ratio - 1) >= 0.12) ha = { home: c.team.home, side: avg(side, stat), other: avg(played.filter(r => r.home !== c.team.home), stat), better: ratio > 1 };
      }
      const factor = (1 + m.team * (teamF - 1)) * blow * fatigue * statUsage * dvpF * haF;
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
          ctx: { teamF, blow, b2b, threeInFour, comeback, ha, dvp: dvpInfo, outMates: outMates.map(p => ({ name: p.name, ppg: scorers[p.id].ppg })), oppRank: oStats?.defRank, oppPA: oStats?.pa, total: c.ctx.total, spread: c.ctx.spread, implied: c.ctx.implied?.[c.team.id], teamPF: tStats?.pf },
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
  // Auto-correction : après 100 conseils vérifiés, on recale les probabilités sur la réussite réelle
  const sc = selfCorrection(opts.log);
  for (const e of entries) {
    e.pModel = sig(logit(clamp(e.pRaw)) - bias[e.stat]);
    e.p = 0.55 * e.pModel + 0.45 * e.pMarket; // on ne croit pas aveuglément le modèle
    if (sc.active) e.p = sig(logit(clamp(e.p)) + sc.shift);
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
  return { day, at: now, games: games.length, players: cands.length, considered: entries.length, bias, selfCorrection: sc, picks: top, stars };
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
  else if (c.threeInFour) out.push(['warn', '3e match en 4 soirs : fatigue possible']);
  if (c.comeback) out.push(['warn', c.comeback.since === 0
    ? `Revient ce soir après ${c.comeback.days} jours d'absence : minutes probablement limitées`
    : `Revient de ${c.comeback.days} jours d'absence (${c.comeback.since === 1 ? '1er' : '2e'} match depuis) : temps de jeu à surveiller`]);
  if (c.ha) {
    const here = c.ha.home ? 'à domicile' : "à l'extérieur", there = c.ha.home ? "à l'extérieur" : 'à domicile';
    out.push([c.ha.better ? 'ok' : 'warn', `${c.ha.better ? 'Meilleur' : 'Moins bon'} ${here} : ${num1(c.ha.side)} ${m.short} (${num1(c.ha.other)} ${there})`]);
  }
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

/* ------------------------------------------------------------------ bilan (fonctions pures) */
// Le bilan est un objet { "<jour>:<joueur>": conseil }. Il est tenu par le serveur (data/tipslog.json) :
// chaque conseil publié est enregistré une fois, avec sa cote et sa probabilité du moment.
function recordPicks(log, data) {
  let added = 0;
  for (const p of data.picks || []) {
    const key = `${data.day}:${p.aid}`;
    if (log[key]) continue;
    log[key] = {
      day: data.day, at: data.at, aid: p.aid, name: p.name, teamAbbr: p.teamAbbr, oppAbbr: p.oppAbbr, home: p.home,
      gameId: p.game.id, date: p.game.date, stat: p.stat, k: p.k, o: p.o, p: p.p, result: null, value: null,
    };
    added++;
  }
  return added;
}

// Vérifie les conseils sur la feuille de match ESPN, avec la stat du conseil (points, rebonds,
// passes, paniers à 3 ou pts+reb+pd). Les résultats sont revérifiés pendant 48 h, car ESPN corrige
// parfois une stat après le match ; la ligne complète du joueur est gardée pour l'affichage.
const RECHECK = 48 * 3600e3;
async function settleLog(log) {
  const now = Date.now();
  const due = Object.values(log).filter(e => e.result
    ? e.result !== 'void' && (!e.box || now - (e.settledAt || 0) < RECHECK)
    : now - new Date(e.date).getTime() > 2.5 * 3600e3);
  let changed = 0;
  await pool([...new Set(due.map(e => e.gameId))], 4, async id => {
    const { game, players } = parseSummary(await getJSON(`${API}/summary?event=${id}`));
    const voidGame = VOID_STATUS.includes(game.sname);
    if (game.state !== 'post' && !voidGame) return;
    for (const e of due.filter(x => x.gameId === id)) {
      const pl = players[e.aid];
      if (voidGame || !pl || pl.dnp || !pl.s) {
        if (!e.result) { e.result = 'void'; e.settledAt = now; changed++; }
        continue;
      }
      const value = STAT[e.stat].f(pl.s);
      const result = value >= e.k ? 'won' : 'lost';
      const box = { PTS: pl.s.PTS, REB: pl.s.REB, AST: pl.s.AST, '3PM': pl.s.tpm };
      if (e.value !== value || e.result !== result || JSON.stringify(e.box) !== JSON.stringify(box)) changed++;
      Object.assign(e, { value, result, box, settledAt: e.settledAt || now });
    }
  });
  return changed;
}

// Clé des cotes saisies par l'utilisateur (vérificateur de cote) : soir + joueur + palier
const oddsKey = (day, aid, stat, k) => `${day}:${aid}:${stat}${k}`;

// Chiffres du bilan ; myOdds = cotes saisies par l'utilisateur ({ oddsKey: cote })
function recordStats(log, myOdds = {}) {
  const all = Object.entries(log || {}).map(([key, e]) => ({ key, ...e }));
  const settled = all.filter(e => e.result === 'won' || e.result === 'lost');
  const won = settled.filter(e => e.result === 'won').length;
  const gain = (e, o) => (e.result === 'won' ? o - 1 : -1);
  const profit = settled.reduce((s, e) => s + gain(e, e.o), 0);
  const mineOdds = e => myOdds[oddsKey(e.day, e.aid, e.stat, e.k)];
  const mine = settled.filter(e => mineOdds(e) > 1);
  const myProfit = mine.reduce((s, e) => s + gain(e, mineOdds(e)), 0);
  return {
    all, settled: settled.length, won, lost: settled.length - won,
    void: all.filter(e => e.result === 'void').length, pending: all.filter(e => !e.result).length,
    hit: settled.length ? won / settled.length : 0,
    expected: settled.length ? settled.reduce((s, e) => s + e.p, 0) / settled.length : 0,
    profit, roi: settled.length ? profit / settled.length : 0,
    mine: mine.length, myProfit, myRoi: mine.length ? myProfit / mine.length : 0,
    since: all.map(e => e.day).sort()[0],
  };
}

// Auto-correction : à partir de 100 conseils vérifiés, écart entre réussite réelle et annoncée (échelle logit)
const SELF_CORRECTION_MIN = 100;
function selfCorrection(log) {
  const settled = Object.values(log || {}).filter(e => e.result === 'won' || e.result === 'lost');
  const n = settled.length;
  if (n < SELF_CORRECTION_MIN) return { active: false, n, shift: 0 };
  const lg = p => Math.log(p / (1 - p));
  const cl = p => Math.min(0.95, Math.max(0.05, p));
  const actual = settled.filter(e => e.result === 'won').length / n;
  const expected = settled.reduce((s, e) => s + e.p, 0) / n;
  const shift = Math.max(-0.5, Math.min(0.5, lg(cl(actual)) - lg(cl(expected))));
  return { active: true, n, shift, actual, expected };
}
/* @shared-engine:end */

/* =====================================================================
   Onglet Conseils (affichage) : conseils calculés par le serveur (GitHub,
   plusieurs fois par jour), analyse sur le téléphone en secours ou à la
   demande, vérificateur de cote, bilan officiel.
   Chargé après core.js, app.js et tips-engine.js.
   ===================================================================== */

const SERVER_DATA = 'https://dadhino77.github.io/props-live/data/';
const TIPS_KEY = 'pl.tips.v2';      // dernière analyse affichée (hors ligne)
const LOG_KEY = 'pl.officiallog.v1'; // copie du bilan officiel (hors ligne)
const MYODDS_KEY = 'pl.myodds.v1';   // cotes saisies dans le vérificateur
const tipsState = { data: null, log: null, loading: false, progress: [0, 0], error: null };

const myOdds = () => load(MYODDS_KEY, {});
const parseOdds = s => {
  const v = parseFloat(String(s || '').trim().replace(',', '.'));
  return v > 1 && v < 100 ? v : null;
};

/* ------------------------------------------------------------------ données */
// Conseils du serveur encore valables : au moins un match à venir, ou analyse de moins de 12 h sans match
function serverTipsUsable(d) {
  if (!d || !(d.at > 0)) return false;
  const soon = [...(d.picks || []), ...(d.stars || [])].some(p => new Date(p.game.date).getTime() > Date.now() - 30 * 60e3);
  return soon || (d.games === 0 && Date.now() - d.at < 12 * 3600e3);
}

async function loadLog() {
  try {
    tipsState.log = await getJSON(`${SERVER_DATA}tipslog.json?t=${Date.now()}`);
    try { localStorage.setItem(LOG_KEY, JSON.stringify(tipsState.log)); } catch { /* plein */ }
  } catch {
    tipsState.log = load(LOG_KEY, {});
  }
}

// force = analyse sur le téléphone avec les cotes du moment (bouton Actualiser)
async function loadTips(force) {
  if (tipsState.loading) return;
  tipsState.error = null;
  if (!force) {
    const server = await getJSON(`${SERVER_DATA}tips.json?t=${Date.now()}`).catch(() => null);
    if (serverTipsUsable(server)) {
      tipsState.data = server;
      try { localStorage.setItem(TIPS_KEY, JSON.stringify(server)); } catch { /* plein */ }
      renderTipsBody();
      return;
    }
    const cached = load(TIPS_KEY, null);
    if (serverTipsUsable(cached) && !navigator.onLine) { tipsState.data = cached; renderTipsBody(); return; }
  }
  tipsState.loading = true;
  tipsState.progress = [0, 0];
  renderTipsBody();
  try {
    const data = await buildTips((done, total) => { tipsState.progress = [done, total]; renderTipsProgress(); }, { log: tipsState.log || {} });
    tipsState.data = { ...data, source: 'local' };
    try { localStorage.setItem(TIPS_KEY, JSON.stringify(tipsState.data)); } catch { /* plein */ }
  } catch {
    tipsState.error = 'Analyse impossible pour le moment. Vérifie ta connexion.';
    tipsState.data = tipsState.data || load(TIPS_KEY, null);
  }
  tipsState.loading = false;
  renderTipsBody();
}

/* ------------------------------------------------------------------ vérificateur de cote */
function checkKey(src, p) {
  return oddsKey(tipsState.data?.day, p.aid, p.stat || 'PTS', p.k);
}

function verdictHTML(p, value) {
  const o = parseOdds(value);
  if (!o) return '<span class="v-hint">Entre la cote de ton bookmaker</span>';
  const mini = 1 / p.p, ev = p.p * o - 1;
  return o >= mini
    ? `<span class="v-ok">✅ Joue : value ${ev >= 0.005 ? '+' : ''}${Math.round(ev * 100)} % à ta cote</span>`
    : `<span class="v-ko">❌ Passe : il faut au moins ${odd(mini)}</span>`;
}

function checkHTML(src, i, p) {
  const saved = myOdds()[checkKey(src, p)];
  return `<div class="odds-check">
    <label>Ta cote <input inputmode="decimal" autocomplete="off" enterkeyhint="done" placeholder="${odd(Math.max(1.01, 1 / p.p))}" data-check="${src}:${i}" value="${saved ? fmt(saved) : ''}"></label>
    <span class="verdict" id="v-${src}-${i}">${verdictHTML(p, saved)}</span>
  </div>`;
}

function onCheckInput(e) {
  const input = e.target.closest('[data-check]');
  if (!input) return;
  const [src, i] = input.dataset.check.split(':');
  const p = tipsState.data?.[src]?.[Number(i)];
  if (!p) return;
  const all = myOdds(), key = checkKey(src, p), o = parseOdds(input.value);
  if (o) all[key] = o; else delete all[key];
  try { localStorage.setItem(MYODDS_KEY, JSON.stringify(all)); } catch { /* plein */ }
  const v = $(`#v-${src}-${i}`);
  if (v) v.innerHTML = verdictHTML(p, input.value);
}

/* ------------------------------------------------------------------ bilan officiel */
const REC_SHORT = { PTS: 'pts', REB: 'reb', AST: 'pd', PRA: 'P+R+P', '3PM': '3pts' };
const shortDay = iso => new Date(iso + 'T12:00:00Z').toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const euros = v => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(2).replace('.', ',')} €`;

// Petit résumé dans l'onglet Conseils, qui mène à l'onglet Historique
function recordMini() {
  const r = recordStats(tipsState.log || {}, myOdds());
  const txt = !r.all.length ? 'Le serveur enregistre ses conseils et les vérifie après les matchs.'
    : r.settled ? `Depuis le ${shortDay(r.since)} : <span class="pos">${r.won} ✓</span> · <span class="neg">${r.lost} ✗</span> (${pct(r.hit)}) · <b class="${r.profit >= 0 ? 'pos' : 'neg'}">${euros(r.profit)}</b>`
    : `${r.pending} conseil${r.pending > 1 ? 's' : ''} en attente du résultat des matchs`;
  return `<button class="record-mini" data-act="tab-history">
    <span>${ICON.history}</span><div><b>Historique des conseils</b><small>${txt}</small></div><i>›</i>
  </button>`;
}

/* ------------------------------------------------------------------ onglet Historique */
// Si le serveur est en retard, l'appli vérifie elle-même les conseils en attente (affichage seulement :
// le bilan officiel reste celui du serveur, qui confirmera au passage suivant).
async function settlePendingLocally() {
  const log = tipsState.log || {};
  const late = Object.values(log).some(e => !e.result && Date.now() - new Date(e.date).getTime() > 3 * 3600e3);
  if (!late) return 0;
  const copy = JSON.parse(JSON.stringify(log));
  const n = await settleLog(copy).catch(() => 0);
  if (n) { tipsState.log = copy; tipsState.localSettled = n; }
  return n;
}

const histSeg = () => `<div class="seg small">${[['nba', 'NBA'], ['foot', 'Foot']].map(([v, t]) => `<button class="${footMe.hist === v ? 'on' : ''}" data-act="foot-hist" data-v="${v}">${t}</button>`).join('')}</div>`;

function renderHistory() {
  app.innerHTML = `
    <header class="bar">
      <div class="brand">${ICON.ball}<span>Props <em>Live</em></span></div>
      <div class="bar-actions">
        <button class="icon-btn" data-act="history-refresh" aria-label="Actualiser l'historique">${ICON.refresh}</button>
        <button class="icon-btn" data-act="settings" aria-label="Réglages">${ICON.gear}</button>
      </div>
    </header>
    ${tabsHTML('history')}
    <div class="hist-tabs">${histSeg()}</div>
    <main id="history" class="tips"></main>`;
  if (footMe.hist === 'foot') { renderFootHistory(); loadFootLog(); return; }
  if (tipsState.log) renderHistoryBody();
  else $('#history').innerHTML = `<div class="loading">Chargement de l'historique…</div>`;
  tipsState.localSettled = 0;
  loadLog()
    .then(() => { if (state.view.name === 'history') renderHistoryBody(); return settlePendingLocally(); })
    .then(n => { if (n && state.view.name === 'history') renderHistoryBody(); });
}

// Ligne de stats du joueur sous son nom, la ou les stats comptées pour le conseil en gras
function boxLine(e) {
  if (!e.box || !e.result || e.result === 'void') return '';
  const counted = { PTS: ['PTS'], REB: ['REB'], AST: ['AST'], '3PM': ['3PM'], PRA: ['PTS', 'REB', 'AST'] }[e.stat] || [e.stat];
  const parts = [['PTS', 'pts'], ['REB', 'reb'], ['AST', 'pd'], ['3PM', 'tirs à 3']]
    .map(([k, u]) => (counted.includes(k) ? `<b>${e.box[k]} ${u}</b>` : `${e.box[k]} ${u}`));
  return `<small class="rec-box">${parts.join(' · ')}</small>`;
}

function renderHistoryBody() {
  const el = $('#history');
  if (!el || footMe.hist === 'foot') return;
  const r = recordStats(tipsState.log || {}, myOdds());
  const sc = selfCorrection(tipsState.log || {});
  if (!r.all.length) {
    el.innerHTML = `<div class="empty small"><h2>Pas encore d'historique</h2><p>Chaque soir, le serveur enregistre ses conseils avec leur cote, puis les vérifie après les matchs. Ils apparaîtront ici nuit par nuit.</p></div>`;
    return;
  }
  const verdict = r.settled < 30
    ? 'Encore trop tôt pour juger : il faut au moins une centaine de conseils pour séparer la méthode de la chance.'
    : r.hit >= r.expected - 0.03 ? 'La réussite colle aux probabilités annoncées : le modèle est bien calibré.'
    : 'La réussite est en dessous des probabilités annoncées : le modèle est trop optimiste, prudence.';
  const auto = sc.active
    ? `Auto-correction active : probabilités recalées sur la réussite réelle (${pct(sc.actual)} contre ${pct(sc.expected)} annoncés).`
    : `Auto-correction : s'activera à ${SELF_CORRECTION_MIN} conseils vérifiés (${sc.n} pour l'instant).`;

  const top = `<section class="record">
    <div class="rec-top"><b>Bilan global</b><small>depuis le ${shortDay(r.since)}</small></div>
    ${r.settled ? `<div class="rec-kpis">
      <div><small>Validés</small><b class="pos">${r.won}</b><span>sur ${r.settled} vérifiés</span></div>
      <div><small>Réussite</small><b>${pct(r.hit)}</b><span>attendu ${pct(r.expected)}</span></div>
      <div><small>Résultat</small><b class="${r.profit >= 0 ? 'pos' : 'neg'}">${euros(r.profit)}</b><span>1 € par conseil</span></div>
    </div>
    ${r.mine ? `<p class="rec-mine">À tes cotes (${r.mine} conseil${r.mine > 1 ? 's' : ''}) : <b class="${r.myProfit >= 0 ? 'pos' : 'neg'}">${euros(r.myProfit)}</b>, rentabilité ${r.myRoi >= 0 ? '+' : ''}${Math.round(r.myRoi * 100)} %</p>` : ''}
    <p class="rec-verdict">${verdict}</p>` : ''}
    <p class="rec-verdict">${auto}</p>
    ${tipsState.localSettled ? `<p class="rec-verdict">${tipsState.localSettled} résultat${tipsState.localSettled > 1 ? 's' : ''} vérifié${tipsState.localSettled > 1 ? 's' : ''} par ton téléphone en attendant le serveur.</p>` : ''}
  </section>`;

  const days = {};
  for (const e of r.all) (days[e.day] ||= []).push(e);
  const icon = { won: '✓', lost: '✗', void: '–' };
  const rank = e => (!e.result ? 0 : e.result === 'won' ? 1 : e.result === 'lost' ? 2 : 3);
  const nights = Object.keys(days).sort().reverse().map((day, idx) => {
    const list = days[day].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
    const won = list.filter(e => e.result === 'won').length, lost = list.filter(e => e.result === 'lost').length;
    const voids = list.filter(e => e.result === 'void').length, pending = list.filter(e => !e.result).length;
    const profit = list.reduce((s, e) => s + (e.result === 'won' ? e.o - 1 : e.result === 'lost' ? -1 : 0), 0);
    const done = won + lost;
    const expected = done ? list.filter(e => e.result === 'won' || e.result === 'lost').reduce((s, e) => s + e.p, 0) / done : 0;
    return `<details class="hist-day" ${idx < 2 ? 'open' : ''}>
      <summary>
        <div class="hist-when"><b>Nuit du ${shortDay(day)}</b><small>${list.length} conseil${list.length > 1 ? 's' : ''}${done ? ` · réussite ${pct(won / done)} (attendu ${pct(expected)})` : ''}</small></div>
        <div class="hist-score">
          ${done ? `<span class="pos">${won} ✓</span><span class="neg">${lost} ✗</span>` : ''}${voids ? `<span class="muted">${voids} –</span>` : ''}${pending ? `<span class="muted">⏳ ${pending}</span>` : ''}
          ${done ? `<b class="${profit >= 0 ? 'pos' : 'neg'}">${euros(profit)}</b>` : ''}
        </div>
      </summary>
      ${done ? `<div class="hist-bar"><i class="w" style="flex:${won}"></i><i class="l" style="flex:${lost}"></i></div>` : ''}
      ${list.map(e => `<div class="rec-row ${e.result || 'pending'}">
        <span class="rec-ico">${e.result ? icon[e.result] : '⏳'}</span>
        <span class="rec-name">${esc(e.name)}</span>
        <span class="rec-bet">${e.k}+ ${REC_SHORT[e.stat] || e.stat} @ ${odd(e.o)}</span>
        <span class="rec-res">${e.result === 'void' ? 'annulé' : e.result ? `${e.value} ${REC_SHORT[e.stat] || ''}` : 'en attente'}</span>${boxLine(e)}
      </div>`).join('')}
    </details>`;
  }).join('');

  el.innerHTML = top + simSection() + `<h3 class="hist-title">Nuit par nuit</h3>` + nights
    + `<p class="fine hist-note">Bilan ci-dessus calculé aux cotes DraftKings du moment du conseil, pour 1 € misé par conseil. Avec des cotes françaises plus basses, le résultat serait moins bon : entre tes cotes dans le vérificateur de l'onglet Conseils pour suivre ton vrai résultat.</p>`;
  bindSimChart();
}

/* ------------------------------------------------------------------ simulation « 10 € par conseil » */
const SIM_STAKE = 10;
const SIM_DEFAULT_RATIO = 0.92; // hypothèse : cotes françaises 8 % sous DraftKings tant qu'on n'a pas mieux
let simPoints = [];

// Écart entre ton bookmaker et DraftKings, mesuré sur les cotes saisies dans le vérificateur (médiane)
function frenchRatio() {
  const mo = myOdds(), ratios = [], seen = new Set();
  const add = (day, p) => {
    const key = oddsKey(day, p.aid, p.stat || 'PTS', p.k);
    if (seen.has(key)) return;
    seen.add(key);
    if (mo[key] > 1 && p.o > 1) ratios.push(mo[key] / p.o);
  };
  for (const e of Object.values(tipsState.log || {})) add(e.day, e);
  const d = tipsState.data || load(TIPS_KEY, null);
  if (d?.day) for (const p of [...(d.picks || []), ...(d.stars || [])]) add(d.day, p);
  if (ratios.length < 3) return { ratio: SIM_DEFAULT_RATIO, n: ratios.length, measured: false };
  ratios.sort((a, b) => a - b);
  return { ratio: Math.min(1.1, Math.max(0.7, ratios[Math.floor(ratios.length / 2)])), n: ratios.length, measured: true };
}

// Gain cumulé nuit après nuit, 10 € sur chaque conseil vérifié (un annulé est remboursé)
function simSeries(ratio) {
  const days = {};
  for (const e of Object.values(tipsState.log || {})) if (e.result) (days[e.day] ||= []).push(e);
  const pts = [{ label: 'Départ', dk: 0, fr: 0, count: 0, staked: 0 }];
  let dk = 0, fr = 0, staked = 0;
  for (const day of Object.keys(days).sort()) {
    let gDk = 0, gFr = 0, count = 0;
    for (const e of days[day]) {
      if (e.result === 'void') continue;
      count++;
      gDk += e.result === 'won' ? SIM_STAKE * (e.o - 1) : -SIM_STAKE;
      gFr += e.result === 'won' ? SIM_STAKE * (Math.max(1.01, e.o * ratio) - 1) : -SIM_STAKE;
    }
    dk += gDk; fr += gFr; staked += count * SIM_STAKE;
    pts.push({ label: shortDay(day), dk, fr, gDk, gFr, count, staked });
  }
  return { pts, dk, fr, staked };
}

const niceStep = raw => {
  const p = 10 ** Math.floor(Math.log10(raw));
  const f = raw / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
};
const eurosInt = v => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(Math.round(v))} €`;

function simChart(pts) {
  const W = 340, H = 190, L = 46, R = 14, T = 14, B = 26;
  const vals = pts.flatMap(p => [p.dk, p.fr]);
  let lo = Math.min(0, ...vals), hi = Math.max(0, ...vals);
  if (hi - lo < 40) { const pad = (40 - (hi - lo)) / 2; hi += pad; lo -= pad; }
  const step = niceStep((hi - lo) / 4);
  lo = Math.floor(lo / step) * step; hi = Math.ceil(hi / step) * step;
  const x = i => L + (pts.length === 1 ? (W - L - R) / 2 : (i * (W - L - R)) / (pts.length - 1));
  const y = v => T + ((hi - v) / (hi - lo)) * (H - T - B);
  const ticks = [];
  for (let v = lo; v <= hi + 1e-9; v += step) ticks.push(v);
  const every = Math.max(1, Math.ceil(pts.length / 5));
  const line = key => pts.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p[key]).toFixed(1)}`).join('');
  const last = pts.length - 1;
  return `<svg class="sim-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Gain cumulé nuit après nuit, 10 € par conseil">
    ${ticks.map(v => `<line class="${Math.abs(v) < 1e-9 ? 'g0' : 'g'}" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text class="ty" x="${L - 6}" y="${y(v) + 4}">${eurosInt(v)}</text>`).join('')}
    ${pts.map((p, i) => (i % every === 0 || i === last) ? `<text class="tx" x="${x(i)}" y="${H - 7}">${esc(p.label)}</text>` : '').join('')}
    <line id="sim-cross" class="cross" x1="0" x2="0" y1="${T}" y2="${H - B}" style="display:none"/>
    <path class="s-fr" d="${line('fr')}"/><path class="s-dk" d="${line('dk')}"/>
    ${pts.map((p, i) => `<circle class="m-fr" cx="${x(i)}" cy="${y(p.fr)}" r="4"/><circle class="m-dk" cx="${x(i)}" cy="${y(p.dk)}" r="4"/>`).join('')}
    ${pts.map((p, i) => `<rect class="hit" data-i="${i}" x="${x(i) - (W - L - R) / Math.max(1, last) / 2}" y="${T}" width="${(W - L - R) / Math.max(1, last)}" height="${H - T - B}"/>`).join('')}
  </svg>`;
}

function simSection() {
  const fr = frenchRatio();
  const s = simSeries(fr.ratio);
  simPoints = s.pts;
  if (s.pts.length < 2) {
    return `<section class="sim"><div class="rec-top"><b>Si tu misais 10 € par conseil</b></div>
      <p class="rec-verdict">Le graphique apparaîtra après la première nuit vérifiée.</p></section>`;
  }
  const roi = v => (s.staked ? `${v >= 0 ? '+' : ''}${Math.round((v / s.staked) * 100)} %` : '–');
  const frNote = fr.measured
    ? `d'après tes ${fr.n} cotes saisies (${Math.round((fr.ratio - 1) * 100)} % vs DraftKings)`
    : `hypothèse ${Math.round((fr.ratio - 1) * 100)} % vs DraftKings`;
  const nights = s.pts.length - 1;
  return `<section class="sim">
    <div class="rec-top"><b>Si tu misais 10 € par conseil</b><small>${nights} nuit${nights > 1 ? 's' : ''} · ${s.staked / SIM_STAKE} conseils</small></div>
    <div class="rec-kpis">
      <div><small>Misé</small><b>${s.staked} €</b><span>10 € × ${s.staked / SIM_STAKE}</span></div>
      <div><small><i class="dot dk"></i>DraftKings</small><b class="${s.dk >= 0 ? 'pos' : 'neg'}">${euros(s.dk)}</b><span>rentabilité ${roi(s.dk)}</span></div>
      <div><small><i class="dot fr"></i>Bookmaker FR</small><b class="${s.fr >= 0 ? 'pos' : 'neg'}">${euros(s.fr)}</b><span>estimé · ${roi(s.fr)}</span></div>
    </div>
    <div class="sim-legend"><span><i class="dot dk"></i>Cotes DraftKings</span><span><i class="dot fr"></i>Cotes françaises estimées</span></div>
    <div class="sim-chart">${simChart(s.pts)}<div class="sim-tip" id="sim-tip" hidden></div></div>
    <p class="fine sim-note">Gain net cumulé, nuit après nuit, en misant 10 € sur chacun des conseils officiels (un pari annulé est remboursé). Cotes françaises : ${frNote}.${fr.measured ? '' : ' Saisis au moins 3 cotes de ton bookmaker dans le vérificateur pour remplacer cette hypothèse par ton vrai écart.'}</p>
  </section>`;
}

// Survol / toucher : ligne verticale + détail de la nuit
function bindSimChart() {
  const svg = $('#history .sim-svg'), tip = $('#sim-tip'), cross = $('#sim-cross');
  if (!svg || !tip) return;
  const show = i => {
    const p = simPoints[i];
    if (!p) return;
    const hit = svg.querySelector(`.hit[data-i="${i}"]`);
    const cx = Number(hit.getAttribute('x')) + Number(hit.getAttribute('width')) / 2;
    cross.setAttribute('x1', cx); cross.setAttribute('x2', cx); cross.style.display = '';
    tip.innerHTML = i === 0 ? '<b>Départ</b><span>0 €</span>'
      : `<b>Nuit du ${esc(p.label)}</b><span>${p.count} conseil${p.count > 1 ? 's' : ''} · ${p.staked} € misés au total</span>
        <span><i class="dot dk"></i>DraftKings : ${euros(p.gDk)} la nuit · cumul ${euros(p.dk)}</span>
        <span><i class="dot fr"></i>FR estimé : ${euros(p.gFr)} la nuit · cumul ${euros(p.fr)}</span>`;
    tip.hidden = false;
    const pct = (cx / 340) * 100;
    tip.style.left = `${Math.min(Math.max(pct, 22), 78)}%`;
  };
  svg.querySelectorAll('.hit').forEach(h => {
    h.addEventListener('pointerenter', () => show(Number(h.dataset.i)));
    h.addEventListener('click', () => show(Number(h.dataset.i)));
  });
  svg.addEventListener('pointerleave', () => { tip.hidden = true; cross.style.display = 'none'; });
}

/* ------------------------------------------------------------------ affichage */
function renderTips() {
  app.innerHTML = `
    <header class="bar">
      <div class="brand">${ICON.ball}<span>Props <em>Live</em></span></div>
      <div class="bar-actions">
        <button class="icon-btn" data-act="tips-refresh" aria-label="Relancer l'analyse avec les cotes du moment">${ICON.refresh}</button>
        <button class="icon-btn" data-act="settings" aria-label="Réglages">${ICON.gear}</button>
      </div>
    </header>
    ${tabsHTML('tips')}
    <main id="tips" class="tips"></main>`;
  $('#tips').addEventListener('input', onCheckInput);
  if (tipsState.data) renderTipsBody();
  loadLog().then(() => { if (!tipsState.loading) renderTipsBody(); });
  loadTips(false);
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
      <p>Analyse sur ton téléphone avec les cotes du moment : historique de chaque joueur, défense adverse, total du match, blessures. Compte 20 à 40 secondes.</p></div>`;
    renderTipsProgress();
    return;
  }
  if (!d) { el.innerHTML = `<div class="loading">${esc(tipsState.error || 'Chargement des conseils…')}</div>`; return; }

  const when = new Date(d.at).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  const src = d.source === 'server' ? `Analyse du serveur de ${when}` : `Analyse sur ton téléphone à ${when} (hors bilan officiel)`;
  const head = `<div class="tips-head">
      <div><b>${d.picks.length ? `${d.picks.length} paliers conseillés` : 'Aucun palier conseillé'}</b>
      <small>${src} · ${d.players} joueurs · ${(d.considered || 0).toLocaleString('fr-FR')} paliers · ${d.games} match${d.games > 1 ? 's' : ''}</small></div>
      ${tipsState.error ? '<span class="tag warn">Hors ligne</span>' : ''}
    </div>`;
  const body = d.picks.length ? d.picks.map((p, i) => pickCard(p, i)).join('')
    : `<div class="empty small"><p>${d.games ? "Ce soir, aucun palier n'offre assez de valeur par rapport aux cotes. C'est aussi ça, parier en expert : ne pas jouer quand il n'y a rien à prendre." : "Pas de match à venir pour l'instant. Les conseils du soir sont publiés vers 19 h 30."}</p></div>`;
  el.innerHTML = head + recordMini() + body + starsSection(d.stars || []) + tipsFooter();
}

// Repères pour les paris habituels sur les stars : pas forcément de la value, mais la cote juste.
function starsSection(stars) {
  if (!stars.length) return '';
  return `<section class="stars-box">
    <h3>Repères stars · points</h3>
    <p>Le palier qui a environ 2 chances sur 3 de passer. Entre la cote de ton bookmaker pour savoir s'il faut le jouer.</p>
    ${stars.map((s, i) => {
      const k = kickoff(s.game.date);
      const followed = bets.some(b => b.gameId === s.game.id && b.athleteId === s.aid && b.stat === 'PTS' && b.line === s.k - 0.5 && b.side === 'over');
      return `<div class="star-item"><div class="star-row">
        <img class="avatar sm" src="${headshot(s.aid, 96)}" alt="" loading="lazy">
        <div class="star-who"><b>${esc(s.name)}</b><small>${esc(s.teamAbbr)} ${s.home ? 'vs' : '@'} ${esc(s.oppAbbr)} · ${k.time}</small></div>
        <div class="star-bet"><b>${s.k}+ pts</b><small>${pct(s.p)} · mini <strong>${odd(1 / s.p)}</strong></small></div>
        <button class="icon-btn star-add" data-act="follow" data-src="stars" data-i="${i}" ${followed ? 'disabled' : ''} aria-label="Suivre ce pari">${followed ? '✓' : ICON.plus}</button>
      </div>${checkHTML('stars', i, s)}</div>`;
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
      ${checkHTML('picks', i, p)}
    </div>
    <ul class="pick-why">${(p.reasons || []).map(([t, txt]) => `<li class="${t}">${txt}</li>`).join('')}</ul>
    <button class="btn ${followed ? 'ghost' : 'primary'} block small" data-act="follow" data-i="${i}" ${followed ? 'disabled' : ''}>${followed ? '✓ Dans mes paris' : `${ICON.plus} Suivre : plus de ${fmt(p.k - 0.5)} ${esc(m.short)}`}</button>
  </article>`;
}

function tipsFooter() {
  return `<details class="tips-method">
      <summary>Comment sont choisis ces paliers ?</summary>
      <p>Pour chaque joueur proposé par le bookmaker : son rythme par minute sur ses 20 derniers matchs (les plus récents comptent plus) × les minutes qu'il joue en ce moment. On ajuste avec les points attendus pour son équipe ce soir (total et écart du match), la défense adverse, sa défense contre le poste du joueur (arrières, ailiers ou pivots, recalculée chaque nuit sur toutes les feuilles de match de la saison), les absences de coéquipiers, le risque de match plié, la fatigue (2 matchs en 2 soirs, 3 en 4 soirs), un retour de blessure et l'écart domicile / extérieur du joueur.</p>
      <p>On en tire la probabilité de chaque palier, mélangée à celle du marché (les bookmakers sont bons : ça évite les fausses bonnes affaires). La <b>value</b> compare cette probabilité à la cote DraftKings. On garde le meilleur palier par joueur, 3 maximum par match, et on écarte les paliers dont la cote monte depuis l'ouverture. Après 100 conseils vérifiés, les probabilités sont recalées sur la réussite réelle.</p>
      <p>Le serveur publie les conseils vers 19 h 30 et 22 h 30 ; c'est cette liste qui compte pour le bilan. Le bouton Actualiser refait l'analyse sur ton téléphone avec les cotes du moment.</p>
    </details>
    <div class="tips-warn">
      <p><b>Cote mini</b> = la cote en dessous de laquelle le pari ne vaut pas le coup. Les cotes françaises sont souvent plus basses que DraftKings : <b>entre ta cote dans le vérificateur, et ne joue que s'il dit « Joue ».</b></p>
      <p>Ce sont des probabilités, pas des certitudes : même un pari à 70 % est perdu 3 fois sur 10. Mise petit (1 à 2 % de ta cagnotte par pari) et évite les combinés, qui multiplient la marge du bookmaker.</p>
      <p class="fine">Jouer comporte des risques : endettement, dépendance… Appelle le 09 74 75 13 13 (appel non surtaxé).</p>
    </div>`;
}

function followPick(i, src = 'picks') {
  const p = tipsState.data?.[src]?.[i];
  if (!p) return;
  const keepScroll = window.scrollY;
  const g = p.game;
  const nb = {
    id: uid(), gameId: g.id, date: g.date, matchup: `${g.teams[0].abbr} @ ${g.teams[1].abbr}`,
    athleteId: p.aid, name: p.name, teamId: p.teamId, teamAbbr: p.teamAbbr,
    stat: p.stat, side: 'over', line: p.k - 0.5, created: Date.now(), n: {},
  };
  if (twinOf(nb)) { toast('<b>Déjà dans Mes paris</b>'); renderTipsBody(); window.scrollTo(0, keepScroll); return; }
  bets.push(nb);
  if (!cache.games[g.id]) cache.games[g.id] = { ...g };
  if (folds[g.id]) { delete folds[g.id]; saveFolds(); } // match replié dans Mes paris : on le rouvre
  persist();
  toast(`<b>Ajouté à Mes paris ✓</b><span>${esc(p.name)} · plus de ${fmt(p.k - 0.5)} ${esc(STAT_MARKET[p.stat].short)}</span>`, 'won');
  renderTipsBody();
  window.scrollTo(0, keepScroll);
  refresh(true).then(schedule);
}

/* ------------------------------------------------------------------ onglet Foot : buts, tirs et tirs cadrés par équipe */
// Le serveur publie les buts et les tirs attendus de chaque équipe (scripts/build-foot.mjs). L'appli en tire la probabilité de chaque palier.
const FOOT_KEY = 'pl.foot.v1';       // dernière analyse affichée (hors ligne)
const FOOT_ME_KEY = 'pl.footme.v1';  // choix de l'utilisateur : stat affichée, absents, cotes saisies
const FOOT_ABSENT = 0.92;            // joueur clé absent : réglage à la main, non mesuré sur les saisons passées
const FOOT_MARGIN = 1.05;            // sécurité de 5 % sur la cote mini
const FOOT_LABEL = { g: 'buts', so: 'tirs cadrés', sh: 'tirs' };
const FOOT_GOALS = [[0.5, 1.5, 2.5, 3.5], [0.5, 1.5, 2.5, 3.5], [1.5, 2.5, 3.5, 4.5], [0.5]]; // paliers de buts : domicile, extérieur, total, les deux équipes marquent
const FOOT_PAGE = 10;                // nombre de lignes affichées d'un coup dans « Plus probables »
const FOOT_LOG_KEY = 'pl.footlog.v1'; // copie du bilan foot (hors ligne)
const footMe = { top: true, hist: 'nba', stat: 'so', view: 'top', min: 1.2, out: {}, odds: {}, ...load(FOOT_ME_KEY, {}) };
const footState = { data: null, error: null, loading: false, open: {}, sel: {}, day: null, comp: 'all', shown: FOOT_PAGE, log: null, logError: null, histDays: 10 };
const saveFootMe = () => { try { localStorage.setItem(FOOT_ME_KEY, JSON.stringify(footMe)); } catch { /* plein */ } };

function lgam(x) {
  const c = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.001208650973866179, -5.395239384953e-6];
  let y = x, s = 1.000000000190015;
  for (const v of c) s += v / ++y;
  return (x + 0.5) * Math.log(x + 5.5) - (x + 5.5) + Math.log(2.5066282746310005 * s / x);
}
// Probabilité de dépasser la ligne quand on attend m tirs (loi binomiale négative, dispersion r)
function footOver(line, m, r) {
  let s = 0;
  for (let y = 0; y <= Math.floor(line); y++) s += Math.exp(lgam(y + r) - lgam(r) - lgam(y + 1) + r * Math.log(r / (r + m)) + y * Math.log(m / (r + m)));
  return Math.min(1, Math.max(0, 1 - s));
}

// Tirs attendus : [domicile, extérieur, total], absents cochés compris
function footMeans(m, stat) {
  const out = footMe.out[m.id] || [];
  const v = m[stat].map((x, i) => (out[i] ? x * FOOT_ABSENT : x));
  return [...v, v[0] + v[1]];
}
// Buts : probabilité de chaque score (Poisson, correction de Dixon-Coles sur les petits scores), puis on additionne
function footGoalsOver(line, a, b, who, rho) {
  const p = m => { const v = [Math.exp(-m)]; for (let k = 1; k <= 12; k++) v.push(v[k - 1] * m / k); return v; };
  const A = p(a), B = p(b);
  let all = 0, up = 0;
  for (let i = 0; i <= 12; i++) for (let j = 0; j <= 12; j++) {
    const fix = i > 1 || j > 1 ? 1 : !i && !j ? 1 - a * b * rho : !i ? 1 + a * rho : !j ? 1 + b * rho : 1 - rho;
    const v = A[i] * B[j] * fix;
    all += v;
    if ([i, j, i + j, Math.min(i, j)][who] > line) up += v;
  }
  return up / all;
}
const footProba = (m, stat, who, line, side) => {
  const v = footMeans(m, stat);
  const p = stat === 'g' ? footGoalsOver(line, v[0], v[1], who, footState.data.rho) : footOver(line, v[who], footState.data.r[stat][who === 2 ? 1 : 0]);
  return side === 'under' ? 1 - p : p;
};
// Nom du pari : « Plus de 1,5 buts · Lens », « Les deux équipes marquent : non »
function footName(stat, { who, line, side }, home, away) {
  if (who === 3) return `Les deux équipes marquent : ${side === 'over' ? 'oui' : 'non'}`;
  return `${side === 'over' ? 'Plus' : 'Moins'} de ${fmt(line)} ${FOOT_LABEL[stat]}${who === 2 ? '' : ` · ${esc(who ? away : home)}`}`;
}
// Paliers utiles : ceux qui ont entre 10 et 92 % de chances, 6 au maximum, centrés sur l'attendu
function footLines(m, stat, who) {
  if (stat === 'g') return FOOT_GOALS[who];
  const mean = footMeans(m, stat)[who], step = stat === 'sh' && who === 2 ? 2 : 1, mid = Math.floor(mean) + 0.5, all = [];
  for (let l = mid - 5 * step; l <= mid + 5 * step; l += step) if (l > 0) { const p = footProba(m, stat, who, l, 'over'); if (p >= 0.1 && p <= 0.92) all.push(l); }
  while (all.length > 6) { if (mean - all[0] > all[all.length - 1] - mean) all.shift(); else all.pop(); }
  return all;
}

async function loadFoot() {
  if (footState.loading) return;
  footState.loading = true;
  footState.error = null;
  try {
    footState.data = await getJSON(`${SERVER_DATA}foot.json?t=${Date.now()}`);
    try { localStorage.setItem(FOOT_KEY, JSON.stringify(footState.data)); } catch { /* plein */ }
    // On oublie les absents et les cotes des matchs passés
    const ids = new Set(footState.data.matches.map(m => m.id));
    for (const box of [footMe.out, footMe.odds]) for (const k of Object.keys(box)) if (!ids.has(k.split(':')[0])) delete box[k];
    saveFootMe();
  } catch {
    footState.data = footState.data || load(FOOT_KEY, null);
    footState.error = footState.data ? 'Hors ligne' : "L'analyse foot n'est pas encore disponible. Réessaie dans quelques minutes.";
  }
  footState.loading = false;
  if (state.view.name === 'foot') renderFootBody();
}

function renderFoot() {
  app.innerHTML = `
    <header class="bar">
      <div class="brand">${ICON.ball}<span>Props <em>Live</em></span></div>
      <div class="bar-actions">
        <button class="icon-btn" data-act="foot-refresh" aria-label="Actualiser">${ICON.refresh}</button>
        <button class="icon-btn" data-act="settings" aria-label="Réglages">${ICON.gear}</button>
      </div>
    </header>
    ${tabsHTML('foot')}
    <main id="foot" class="tips"></main>`;
  $('#foot').addEventListener('input', onFootOdds);
  renderFootBody();
  loadFoot();
}

function renderFootBody() {
  const el = $('#foot');
  if (!el) return;
  const d = footState.data;
  if (!d) { el.innerHTML = `<div class="loading">${esc(footState.error || 'Chargement des matchs…')}</div>`; return; }
  const coming = d.matches.filter(m => m.t > Date.now() - 10 * 60e3 && m[footMe.stat]); // un match commencé n'a plus d'intérêt avant-match
  // Filtres : un jour (le prochain par défaut) et un championnat, pour ne jamais avoir 70 matchs d'un coup
  const dayOf = m => kickoff(m.t).day, days = [...new Set(coming.map(dayOf))];
  if (footState.day !== 'all' && !days.includes(footState.day)) footState.day = days[0] || 'all';
  const inDay = coming.filter(m => footState.day === 'all' || dayOf(m) === footState.day), comps = [...new Set(inDay.map(m => m.c))];
  if (!comps.includes(footState.comp)) footState.comp = 'all';
  const list = inDay.filter(m => footState.comp === 'all' || m.c === footState.comp);
  const chip = (act, v, on, txt) => `<button class="chip ${on ? 'on' : ''}" data-act="${act}" data-v="${esc(v)}" aria-pressed="${on}">${esc(txt)}</button>`;
  const when = new Date(d.at), at = `${kickoff(d.at).day} ${when.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}`;
  let html = `<div class="tips-head"><div><b>Buts et tirs par équipe</b><small>Analyse du serveur : ${at} · ${coming.length} match${coming.length > 1 ? 's' : ''} à venir</small></div>
      ${footState.error ? '<span class="tag warn">Hors ligne</span>' : ''}</div>
    <div class="seg small foot-seg">${[['top', 'Top 10'], ['g', 'Buts'], ['so', 'Tirs cadrés'], ['sh', 'Tirs']].map(([s, t]) => `<button class="${(footMe.top ? 'top' : footMe.stat) === s ? 'on' : ''}" data-act="foot-stat" data-v="${s}">${t}</button>`).join('')}</div>`;
  if (footMe.top) { paintFoot(el, html + footTen(d, chip) + footFooter(d)); return; }
  if (coming.length) html += `<div class="foot-chips" data-row="day">${days.map(x => chip('foot-day', x, footState.day === x, x)).join('')}${days.length > 1 ? chip('foot-day', 'all', footState.day === 'all', 'Tous') : ''}</div>
    ${comps.length > 1 ? `<div class="foot-chips" data-row="comp">${chip('foot-comp', 'all', footState.comp === 'all', 'Tous les championnats')}${comps.map(c => chip('foot-comp', c, footState.comp === c, d.comps[c] || c)).join('')}</div>` : ''}
    <div class="seg small foot-seg">${[['top', 'Plus probables'], ['list', `Par match (${list.length})`]].map(([v, t]) => `<button class="${footMe.view === v ? 'on' : ''}" data-act="foot-view" data-v="${v}">${t}</button>`).join('')}</div>`;
  if (!coming.length) html += '<div class="empty small"><p>Aucun match dans les 10 prochains jours.</p></div>';
  if (footMe.view === 'top') { paintFoot(el, html + footTop(list) + footFooter(d)); return; }
  let day = '', comp = '';
  for (const m of list) {
    const k = kickoff(m.t);
    if (k.day !== day) { day = k.day; comp = ''; html += `<h2 class="foot-day">${esc(day)}</h2>`; }
    if (m.c !== comp) { comp = m.c; html += `<h3 class="foot-comp">${esc(d.comps[comp] || comp)}</h3>`; }
    html += footCard(m);
  }
  paintFoot(el, html + footFooter(d));
}
// Les rangées de filtres gardent leur position quand on touche une puce
function paintFoot(el, html) {
  const at = {};
  el.querySelectorAll('.foot-chips').forEach(r => { at[r.dataset.row] = r.scrollLeft; });
  el.innerHTML = html;
  el.querySelectorAll('.foot-chips').forEach(r => { r.scrollLeft = at[r.dataset.row] || 0; });
}

// Une ligne de palier : touchée, elle ouvre le match avec ce palier déjà choisi
function footRow({ m, stat, who, line, side, p }, i, withDay) {
  const H = footTeam(m.h).s, A = footTeam(m.a).s, k = kickoff(m.t);
  return `<button class="foot-pick" data-act="foot-goto" data-id="${m.id}" data-stat="${stat}" data-who="${who}" data-line="${line}" data-side="${side}">
      <span class="pick-rank">${i + 1}</span>
      <span class="foot-pick-txt"><b>${footName(stat, { who, line, side }, H, A)}</b>
        <small>${esc(H)} – ${esc(A)} · ${withDay ? `${k.day} ` : ''}${m.tbd ? 'heure à confirmer' : k.time}</small></span>
      <span class="foot-pick-p"><b>${pct(p)}</b><small>mini ${odd(FOOT_MARGIN / p)}</small></span>
    </button>`;
}

// « Top 10 » : la liste du serveur, celle qui est notée dans l'Historique
function footTen(d, chip) {
  const days = Object.keys(d.top || {}).map(k => {
    const x = d.top[k];
    return { label: kickoff(x.picks[0].t).day, frozen: x.frozen, rows: x.picks.map(q => ({ q, m: d.matches.find(m => m.id === q.id) })).filter(({ q, m }) => m && q.t > Date.now() - 10 * 60e3) };
  }).filter(x => x.rows.length);
  if (!days.length) return '<div class="empty small"><p>Pas de match dans les prochains jours. Le bilan des jours passés est dans l\'onglet Historique.</p></div>';
  const cur = days.find(x => x.label === footState.day) || days[0];
  return `<div class="foot-chips" data-row="day">${days.map(x => chip('foot-day', x.label, x === cur, x.label)).join('')}</div>
    <div class="foot-top foot-ten">${cur.rows.map(({ q, m }, i) => footRow({ m, stat: q.s, who: q.w, line: q.l, side: q.d, p: q.p }, i, false)).join('')}</div>
    <p class="foot-note">${cur.frozen ? 'Liste définitive : c\'est elle qui compte pour le bilan.' : 'Liste provisoire : elle peut encore changer avec les cotes, puis elle est figée le matin des matchs.'} Un palier par match d'abord, buts et tirs mélangés, avec une cote mini d'au moins 1,20.</p>
    <button class="record-mini" data-act="foot-record"><span>${ICON.history}</span><div><b>Bilan du top 10</b><small>Les paliers réussis et ratés, jour par jour</small></div><i>›</i></button>`;
}

/* ---- bilan foot dans l'onglet Historique */
async function loadFootLog() {
  try {
    footState.log = await getJSON(`${SERVER_DATA}foot-log.json?t=${Date.now()}`);
    footState.logError = null;
    try { localStorage.setItem(FOOT_LOG_KEY, JSON.stringify(footState.log)); } catch { /* plein */ }
  } catch {
    footState.log = footState.log || load(FOOT_LOG_KEY, null);
    footState.logError = footState.log ? 'Hors ligne : dernier bilan enregistré sur ton téléphone.' : 'Bilan foot indisponible pour le moment. Vérifie ta connexion.';
  }
  if (state.view.name === 'history') renderFootHistory();
}

function renderFootHistory() {
  const el = $('#history');
  if (!el || footMe.hist !== 'foot') return;
  const log = footState.log;
  if (!log) { el.innerHTML = `<div class="loading">${esc(footState.logError || "Chargement de l'historique…")}</div>`; return; }
  const days = Object.entries(log.days).filter(([, d]) => d.frozen).sort((a, b) => (a[0] < b[0] ? 1 : -1));
  if (!days.length) {
    const next = Object.keys(log.days).sort()[0];
    el.innerHTML = `<div class="empty small"><h2>Pas encore de bilan foot</h2><p>Le matin de chaque jour de match, le serveur enregistre son top 10, puis note chaque palier une fois les matchs finis.${next ? ` Premier top 10 : ${shortDay(next)}.` : ''}</p></div>`;
    return;
  }
  const all = days.flatMap(([, d]) => d.picks), sum = list => {
    const done = list.filter(x => x.r === 'won' || x.r === 'lost'), won = done.filter(x => x.r === 'won').length;
    return { n: done.length, won, lost: done.length - won, said: done.length ? done.reduce((s, x) => s + x.p, 0) / done.length : 0, pending: list.filter(x => !x.r).length, voids: list.filter(x => x.r === 'void').length };
  };
  const t = sum(all), hit = t.n ? t.won / t.n : 0;
  const verdict = t.n < 100 ? 'Encore trop tôt pour juger : il faut au moins une centaine de paliers vérifiés.'
    : hit >= t.said - 0.04 ? 'La réussite colle aux probabilités annoncées.' : 'La réussite est en dessous des probabilités annoncées : prudence.';
  const kinds = ['g', 'so', 'sh'].map(s => ({ s, ...sum(all.filter(x => x.s === s)) })).filter(x => x.n);
  const icon = { won: '✓', lost: '✗', void: '–' };
  const value = x => (x.r === 'void' ? 'annulé' : !x.r ? 'en attente' : x.w === 3 ? `score ${x.v[0]}–${x.v[1]}` : `${x.v} ${x.v > 1 ? FOOT_LABEL[x.s] : FOOT_LABEL[x.s].replace(/s\b/g, '')}`);
  el.innerHTML = `<section class="record">
      <div class="rec-top"><b>Bilan du top 10 foot</b><small>depuis le ${shortDay(days[days.length - 1][0])}</small></div>
      ${t.n ? `<div class="rec-kpis">
        <div><small>Validés</small><b class="pos">${t.won}</b><span>sur ${t.n} vérifiés</span></div>
        <div><small>Réussite</small><b>${pct(hit)}</b><span>attendu ${pct(t.said)}</span></div>
        <div><small>Cote à dépasser</small><b>${hit ? odd(1 / hit) : '–'}</b><span>pour être gagnant</span></div>
      </div>
      <p class="rec-verdict">${kinds.map(k => `${{ g: 'Buts', so: 'Tirs cadrés', sh: 'Tirs' }[k.s]} : <b>${k.won}/${k.n}</b>`).join(' · ')}</p>
      <p class="rec-verdict">${verdict}</p>` : `<p class="rec-verdict">${t.pending} palier${t.pending > 1 ? 's' : ''} en attente du résultat des matchs.</p>`}
      ${footState.logError ? `<p class="rec-verdict">${esc(footState.logError)}</p>` : ''}
    </section>
    <h3 class="hist-title">Jour par jour</h3>
    ${days.slice(0, footState.histDays).map(([day, d], i) => {
      const s = sum(d.picks);
      return `<details class="hist-day" ${i < 2 ? 'open' : ''}>
        <summary><div class="hist-when"><b>${shortDay(day)}</b><small>${d.picks.length} palier${d.picks.length > 1 ? 's' : ''}${s.n ? ` · réussite ${pct(s.won / s.n)} (attendu ${pct(s.said)})` : ''}</small></div>
          <div class="hist-score">${s.n ? `<span class="pos">${s.won} ✓</span><span class="neg">${s.lost} ✗</span>` : ''}${s.voids ? `<span class="muted">${s.voids} –</span>` : ''}${s.pending ? `<span class="muted">⏳ ${s.pending}</span>` : ''}</div></summary>
        ${s.n ? `<div class="hist-bar"><i class="w" style="flex:${s.won}"></i><i class="l" style="flex:${s.lost}"></i></div>` : ''}
        ${d.picks.map(x => `<div class="rec-row foot ${x.r || 'pending'}"><span class="rec-ico">${x.r ? icon[x.r] : '⏳'}</span>
          <span class="rec-name">${footName(x.s, { who: x.w, line: x.l, side: x.d }, x.h, x.a)}<small>${esc(x.h)} – ${esc(x.a)} · ${pct(x.p)}</small></span>
          <span class="rec-res">${value(x)}</span></div>`).join('')}
      </details>`;
    }).join('')}
    ${days.length > footState.histDays ? '<button class="btn ghost block small" data-act="foot-hist-more">Voir les jours précédents</button>' : ''}
    <p class="fine hist-note">La liste est figée le matin des matchs et n'est plus modifiée ensuite. « Annulé » : match reporté, prolongation ou statistique non publiée. « Cote à dépasser » : la cote moyenne qu'il aurait fallu obtenir pour être gagnant avec cette réussite.</p>`;
}

// « Plus probables » : pour chaque match, le palier qui a le plus de chances parmi ceux dont la cote mini atteint le seuil choisi
function footTop(list) {
  const stat = footMe.stat, top = [];
  for (const m of list) {
    let best = null;
    for (const who of stat === 'g' ? [0, 1, 2, 3] : [0, 1, 2]) for (const line of footLines(m, stat, who)) for (const side of ['over', 'under']) {
      const p = footProba(m, stat, who, line, side);
      if (FOOT_MARGIN / p >= footMe.min && (!best || p > best.p)) best = { m, who, line, side, p };
    }
    if (best) top.push(best);
  }
  top.sort((a, b) => b.p - a.p);
  const row = (x, i) => footRow({ ...x, stat }, i, footState.day === 'all');
  const more = top.length - footState.shown;
  return `<div class="foot-min"><small>Cote d'au moins</small><div class="chips">${[1.2, 1.4, 1.6, 1.8].map(v => `<button class="chip ${footMe.min === v ? 'on' : ''}" data-act="foot-min" data-v="${v}" aria-pressed="${footMe.min === v}">${odd(v)}</button>`).join('')}</div></div>
    ${top.length ? `<div class="foot-top">${top.slice(0, footState.shown).map(row).join('')}</div>` : '<div class="empty small"><p>Aucun palier à ce niveau de cote. Choisis une cote plus basse.</p></div>'}
    ${more > 0 ? `<button class="btn ghost block small" data-act="foot-more">Voir ${Math.min(more, FOOT_PAGE)} de plus</button>` : ''}
    <p class="foot-note">Un palier par match : le plus probable parmi ceux qui atteignent cette cote. Touche une ligne pour ouvrir le match et entrer ta cote.</p>`;
}

const footLogo = id => `<img class="foot-logo" src="https://a.espncdn.com/combiner/i?img=/i/teamlogos/soccer/500/${id}.png&w=64&h=64" alt="" loading="lazy" onerror="this.style.visibility='hidden'">`;
const footTeam = id => footState.data.teams[id] || { n: '?', s: '?' };

function footCard(m) {
  const mean = footMeans(m, footMe.stat), open = !!footState.open[m.id];
  const row = (id, i) => `<span class="foot-row">${footLogo(id)}<b>${esc(footTeam(id).n)}</b><strong>${num1(mean[i])}</strong></span>`;
  return `<article class="foot-card ${open ? 'open' : ''}" id="foot-${m.id}">
    <button class="foot-head" data-act="foot-open" data-id="${m.id}" aria-expanded="${open}">
      <span class="foot-time">${m.tbd ? 'Heure à confirmer' : kickoff(m.t).time}${m.big ? '<i>Choc</i>' : ''}</span>
      <span class="foot-teams">${row(m.h, 0)}${row(m.a, 1)}</span>
      <span class="foot-chev">${ICON.chev}</span>
    </button>
    ${open ? footDetail(m) : ''}
  </article>`;
}

function footDetail(m) {
  const stat = footMe.stat, mean = footMeans(m, stat), sel = footState.sel[m.id];
  const block = who => {
    if (who === 3) {
      const p = footProba(m, stat, 3, 0.5, 'over'), on = s => sel && sel.who === 3 && sel.side === s;
      return `<div class="foot-block"><h4>Les deux équipes marquent</h4>
        <div class="foot-lines">${[['over', 'Oui', p], ['under', 'Non', 1 - p]].map(([s, t, v]) => `<button class="${on(s) ? 'on' : ''}" data-act="foot-line" data-id="${m.id}" data-who="3" data-line="0.5" data-side="${s}" style="--p:${Math.round(v * 100)}%"><b>${t}</b><span>${pct(v)}</span></button>`).join('')}</div>
        ${sel && sel.who === 3 ? footCheck(m, sel) : ''}</div>`;
    }
    const title = who === 2 ? 'Total du match' : footTeam(who ? m.a : m.h).n;
    return `<div class="foot-block"><h4>${esc(title)}<small>${num1(mean[who])} ${FOOT_LABEL[stat].replace(/s\b/g, mean[who] < 1.95 ? '' : 's')} ${mean[who] < 1.95 ? 'attendu' : 'attendus'}</small></h4>
      <div class="foot-lines">${footLines(m, stat, who).map(l => {
        const p = footProba(m, stat, who, l, 'over');
        return `<button class="${sel && sel.who === who && sel.line === l ? 'on' : ''}" data-act="foot-line" data-id="${m.id}" data-who="${who}" data-line="${l}" style="--p:${Math.round(p * 100)}%"><b>+${fmt(l)}</b><span>${pct(p)}</span>${stat === 'g' ? `<small>−${fmt(l)} : ${pct(1 - p)}</small>` : ''}</button>`;
      }).join('')}</div>
      ${sel && sel.who === who ? footCheck(m, sel) : ''}</div>`;
  };
  const out = footMe.out[m.id] || [];
  return `<div class="foot-body">${(stat === 'g' ? [0, 1, 2, 3] : [0, 1, 2]).map(block).join('')}
    <div class="foot-out"><small>Un joueur clé est absent ?</small><div class="chips">${[m.h, m.a].map((id, i) => `<button class="chip ${out[i] ? 'on' : ''}" data-act="foot-out" data-id="${m.id}" data-i="${i}" aria-pressed="${!!out[i]}">${esc(footTeam(id).s)}</button>`).join('')}</div></div>
    <ul class="pick-why">${footWhy(m).map(([t, x]) => `<li class="${t}">${x}</li>`).join('')}</ul>
  </div>`;
}

const footOddsKey = (m, s) => `${m.id}:${footMe.stat}:${s.who}:${s.side}${s.line}`;
function footCheck(m, s) {
  const p = footProba(m, footMe.stat, s.who, s.line, s.side), saved = footMe.odds[footOddsKey(m, s)];
  return `<div class="foot-check">
    ${s.who === 3 ? '' : `<div class="seg small">${[['over', 'Plus'], ['under', 'Moins']].map(([v, t]) => `<button class="${s.side === v ? 'on' : ''}" data-act="foot-side" data-id="${m.id}" data-v="${v}">${t} de ${fmt(s.line)}</button>`).join('')}</div>`}
    <p><b>${pct(p)}</b> de chances · cote mini <b>${odd(FOOT_MARGIN / p)}</b></p>
    <div class="odds-check"><label>Ta cote <input inputmode="decimal" autocomplete="off" enterkeyhint="done" placeholder="${odd(FOOT_MARGIN / p)}" data-foot="${m.id}" value="${saved ? fmt(saved) : ''}"></label>
      <span class="verdict">${footVerdict(p, saved)}</span></div>
  </div>`;
}
function footVerdict(p, value) {
  const o = parseOdds(value);
  if (!o) return '<span class="v-hint">Entre la cote de ton bookmaker</span>';
  const ev = Math.round((p * o - 1) * 100);
  return o >= FOOT_MARGIN / p ? `<span class="v-ok">✅ Bonne cote : ${ev >= 0 ? '+' : ''}${ev} % selon l'analyse</span>`
    : `<span class="v-ko">❌ Passe : il faut au moins ${odd(FOOT_MARGIN / p)}</span>`;
}
function onFootOdds(e) {
  const input = e.target.closest('[data-foot]');
  if (!input) return;
  const m = footState.data.matches.find(x => x.id === input.dataset.foot), s = footState.sel[m.id], o = parseOdds(input.value);
  if (o) footMe.odds[footOddsKey(m, s)] = o; else delete footMe.odds[footOddsKey(m, s)];
  saveFootMe();
  input.closest('.odds-check').querySelector('.verdict').innerHTML = footVerdict(footProba(m, footMe.stat, s.who, s.line, s.side), input.value);
}

// Repères du match. Seules les cotes entrent dans le calcul en plus des notes d'équipe ; le reste aide à se faire un avis.
function footWhy(m) {
  const H = esc(footTeam(m.h).s), A = esc(footTeam(m.a).s), out = [], j = { sh: 0, so: 1, g: 2 }[footMe.stat], lab = FOOT_LABEL[footMe.stat];
  const nth = n => (n === 1 ? '1er' : `${n}e`), avg = v => num1(v);
  const ZONE = ['haut', 'haut-milieu', 'bas-milieu', 'bas'];
  if (m.rank) {
    const gap = Math.abs(m.pts[0] - m.pts[1]);
    out.push(['info', `<b>Classement</b> : ${H} ${nth(m.rank[0])}, ${A} ${nth(m.rank[1])} (${gap ? `${gap} point${gap > 1 ? 's' : ''} d'écart` : 'à égalité de points'})`]);
  }
  if (m.type) {
    const top = m.rank[0] < m.rank[1] ? 0 : 1, v = m.type[footMe.stat], z = m.type.z;
    out.push(['info', `<b>Affiches du même type</b> (${ZONE[z[top]]} contre ${ZONE[z[1 - top]]} de tableau) : ${avg(v[0])} ${lab} pour le mieux classé, ${avg(v[1])} pour l'autre (${m.type.n} matchs)`]);
  }
  if (m.last[0] && m.last[1]) out.push(['info', `<b>5 derniers matchs</b> : ${H} ${avg(m.last[0].f[j])} ${lab} et ${avg(m.last[0].a[j])} concédés, ${A} ${avg(m.last[1].f[j])} et ${avg(m.last[1].a[j])}`]);
  if (m.h2h) out.push(['info', `<b>Confrontations directes</b> (${m.h2h.n}) : ${H} ${avg(m.h2h[footMe.stat][0])}, ${A} ${avg(m.h2h[footMe.stat][1])} ${lab} en moyenne`]);
  if (m.rest[0] != null && m.rest[1] != null) {
    const tired = m.rest.map(r => r <= 3);
    out.push([tired[0] || tired[1] ? 'warn' : 'info', `<b>Repos</b> : ${H} ${m.rest[0]} j, ${A} ${m.rest[1]} j · ${m.load[0]} et ${m.load[1]} matchs sur 15 jours`]);
  }
  out.push(m.odds ? ['ok', 'Cotes du match prises en compte'] : ['info', 'Cotes du match pas encore disponibles : estimation un peu moins précise']);
  return out;
}

function footFooter(d) {
  const t = d.test?.[footMe.stat], l = d.live;
  return `<details class="tips-method">
      <summary>Comment sont calculés ces paliers ?</summary>
      <p>Chaque équipe a une note d'attaque et une note de défense, corrigées après chaque match : les plus récents comptent plus, et le calcul tient compte de l'adversaire et du lieu. On y ajoute les tirs, les tirs cadrés, les buts et les cotes du match quand elles sont publiées, puis une loi de probabilité donne les chances de chaque palier.</p>
      ${footMe.stat === 'g' ? "<p><b>Buts :</b> sur le total du match, les cotes des bookmakers sont déjà plus précises que nos notes. Le total est donc calé dessus quand elles existent. Les pourcentages sont fiables, mais une vraie bonne cote sera rare.</p>" : ''}
      ${t ? `<p><b>Vérifié sur ${t.matches.toLocaleString('fr-FR')} matchs</b> des saisons 2025-26 et 2026-27, laissés de côté pendant l'apprentissage : les paliers de ${FOOT_LABEL[footMe.stat]} annoncés à ${pct(t.said)} en moyenne sont passés ${pct(t.real)} du temps.</p>` : ''}
      ${l?.matches >= 20 ? `<p><b>Depuis le lancement</b> (${l.matches} matchs) : annoncés à ${pct(l.said)}, passés ${pct(l.won)} du temps.</p>` : ''}
      ${d.test?.top ? `<p><b>Top 10 du jour :</b> refait sur ${d.test.top.days} jours de matchs passés, il était annoncé à ${pct(d.test.top.said)} et passait ${pct(d.test.top.real)} du temps, soit un peu plus de 8 paliers sur 10.</p>` : ''}
      <p>Le classement, le repos, les confrontations directes et les chocs sont affichés pour t'aider, mais ils ne changent pas le pourcentage : testés sur les saisons passées, ils n'amélioraient pas la prévision, parce que les notes et les cotes en tiennent déjà compte. « Joueur clé absent » retire 8 % de buts et de tirs à l'équipe : c'est un réglage à la main, pas une mesure.</p>
    </details>
    <div class="tips-warn">
      <p><b>Cote mini</b> = la cote en dessous de laquelle le pari ne vaut pas le coup, avec 5 % de sécurité. L'analyse n'a pas pu être comparée aux cotes de Betclic ou Winamax : commence avec de petites mises.</p>
      <p>Vérifie la règle de ton bookmaker : le décompte officiel des tirs peut différer d'une source à l'autre.</p>
      <p class="fine">Jouer comporte des risques : endettement, dépendance… Appelle le 09 74 75 13 13 (appel non surtaxé).</p>
    </div>`;
}

function onFootAct(act, t) {
  const id = t.dataset.id, y = window.scrollY;
  if (act === 'foot-refresh') { t.classList.add('spin'); loadFoot().then(() => t.classList.remove('spin')); return; }
  if (act === 'foot-hist') { footMe.hist = t.dataset.v; saveFootMe(); renderHistory(); return; }
  if (act === 'foot-hist-more') { footState.histDays += 20; renderFootHistory(); return; }
  if (act === 'foot-record') { footMe.hist = 'foot'; saveFootMe(); switchTab('history'); return; }
  if (act === 'foot-stat') { footMe.top = t.dataset.v === 'top'; if (!footMe.top) footMe.stat = t.dataset.v; footState.sel = {}; footState.shown = FOOT_PAGE; saveFootMe(); }
  else if (act === 'foot-view') { footMe.view = t.dataset.v; saveFootMe(); }
  else if (act === 'foot-min') { footMe.min = Number(t.dataset.v); footState.shown = FOOT_PAGE; saveFootMe(); }
  else if (act === 'foot-day' || act === 'foot-comp') { footState[act.slice(5)] = t.dataset.v; footState.shown = FOOT_PAGE; }
  else if (act === 'foot-more') footState.shown += FOOT_PAGE;
  else if (act === 'foot-goto') { // depuis « Plus probables » : ouvre le match, palier déjà choisi
    footMe.top = false;
    footMe.stat = t.dataset.stat;
    footMe.view = 'list';
    const g = footState.data.matches.find(x => x.id === id);
    if (footState.day !== 'all') footState.day = kickoff(g.t).day;
    if (footState.comp !== g.c) footState.comp = 'all';
    footState.open[id] = true;
    footState.sel[id] = { who: Number(t.dataset.who), line: Number(t.dataset.line), side: t.dataset.side };
    saveFootMe();
    renderFootBody();
    const el = $(`#foot-${id}`);
    if (el) window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - 150);
    return;
  }
  else if (act === 'foot-open') { if (footState.open[id]) delete footState.open[id]; else footState.open[id] = true; }
  else if (act === 'foot-line') {
    const who = Number(t.dataset.who), line = Number(t.dataset.line), s = footState.sel[id];
    const side = t.dataset.side || s?.side || 'over';
    if (s && s.who === who && s.line === line && s.side === side) delete footState.sel[id]; else footState.sel[id] = { who, line, side };
  } else if (act === 'foot-side') footState.sel[id].side = t.dataset.v;
  else if (act === 'foot-out') {
    const o = footMe.out[id] ||= [false, false], i = Number(t.dataset.i);
    o[i] = !o[i];
    if (!o[0] && !o[1]) delete footMe.out[id];
    saveFootMe();
  }
  if (id) { const m = footState.data.matches.find(x => x.id === id), el = $(`#foot-${id}`); if (m && el) { el.outerHTML = footCard(m); return; } }
  renderFootBody();
  window.scrollTo(0, y);
}
