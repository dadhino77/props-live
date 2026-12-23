// Moteur Foot : buts, tirs et tirs cadrés attendus par équipe.
//  - Chaque équipe a une note d'attaque et une note de défense, corrigées après chaque match
//    (les matchs récents comptent plus ; l'adversaire et le lieu sont pris en compte).
//  - La prévision mélange les notes tirs / tirs cadrés / buts et, si elles existent, les cotes du match.
//  - Une loi de comptage (binomiale négative) donne la probabilité de chaque palier.
// Les coefficients (foot-params.json) ont été appris sur les saisons passées et vérifiés sur des
// saisons mises de côté. Classement, fatigue, derbys et confrontations directes ont été testés :
// ils n'amélioraient pas la prévision une fois les notes et les cotes prises en compte.

export const LEAGUES = ['fra.1', 'eng.1', 'esp.1', 'ita.1', 'ger.1', 'ned.1', 'por.1', 'bel.1'];
export const UEFA = ['uefa.champions', 'uefa.europa', 'uefa.europa.conf'];
export const COMPS = [...LEAGUES, ...UEFA];
const START = { sh: 12.5, so: 4.4, g: 1.4 };
const TUNING = {
  sh: { k: 0.06, rho: 0.85, kap: 20, kb: 0.01 },
  so: { k: 0.03, rho: 0.85, kap: 20, kb: 0.004 },
  g: { k: 0.03, rho: 0.9, kap: 40, kb: 0.004 },
};
const NEWCOMER = 6; // un nouveau venu apprend plus vite pendant ses premiers matchs

export const seasonOf = t => { const d = new Date(t); return d.getUTCMonth() >= 6 ? d.getUTCFullYear() : d.getUTCFullYear() - 1; };

function rater(key) {
  const { k, rho, kap, kb } = TUNING[key];
  const teams = {}, comps = {};
  const team = (id, y) => {
    const t = teams[id] ??= { A: 0, D: 0, n: 0, y };
    if (t.y !== y) { t.A *= rho; t.D *= rho; t.n = Math.min(t.n, 6); t.y = y; } // nouvelle saison : on revient un peu vers la moyenne
    return t;
  };
  const comp = c => comps[c] ??= { b: Math.log(START[key]), h: 0.1 };
  const sides = (g, i) => ({ t: team(i ? g.a : g.h, g.y), o: team(i ? g.h : g.a, g.y), c: comp(g.c) });
  const mean = (g, i) => { const { t, o, c } = sides(g, i); return Math.exp(c.b + (g.n ? 0 : (i ? -1 : 1) * c.h) + t.A + o.D); };
  return {
    sides, mean,
    played: id => teams[id]?.n || 0,
    update(g) {
      const v = g[key];
      if (!v || v[0] == null || v[1] == null) return;
      const m = [mean(g, 0), mean(g, 1)];
      for (const i of [0, 1]) {
        const spread = 1 + m[i] / kap;
        const e = (v[i] - m[i]) / (m[i] * spread) * Math.min(1, m[i] / spread / 4);
        const { t, o, c } = sides(g, i);
        t.A += Math.max(k, 1 / (t.n + NEWCOMER + 2)) * e;
        o.D += Math.max(k, 1 / (o.n + NEWCOMER + 2)) * e;
        c.b += kb * e;
        if (!g.n) c.h += (i ? -1 : 1) * kb * e;
      }
      team(g.h, g.y).n++; team(g.a, g.y).n++;
    },
  };
}

// Feuille de match exploitable (ESPN en publie parfois d'incomplètes)
export const usable = g => g.sh?.[0] > 0 && g.sh?.[1] > 0 && g.so?.[0] != null && g.so?.[1] != null
  && g.sh[0] + g.sh[1] >= 11 && g.sh[0] >= g.so[0] && g.sh[1] >= g.so[1];

// Cotes du match -> écart de force (logit victoire/défaite) et tendance de buts (logit plus/moins de 2,5)
export function market(o) {
  if (!o || !(o.h > 1 && o.d > 1 && o.a > 1 && o.over > 1 && o.under > 1)) return null;
  const p = 1 / o.over / (1 / o.over + 1 / o.under);
  return { sup: Math.log(o.a / o.h), tot: Math.log(p / (1 - p)) };
}

export function engine() {
  const R = { sh: rater('sh'), so: rater('so'), g: rater('g') };
  return {
    // Critères d'une équipe (i = 0 domicile, 1 extérieur) pour une stat : [autre stat attaque, autre stat défense, buts]
    inputs(g, i, key) {
      const main = R[key].sides(g, i), other = R[key === 'sh' ? 'so' : 'sh'].sides(g, i), goals = R.g.sides(g, i);
      return { mean: R[key].mean(g, i), x: [other.t.A - main.t.A, other.o.D - main.o.D, goals.t.A - goals.t.D - goals.o.A + goals.o.D] };
    },
    // Buts : note de buts, complétée par ce que disent les tirs et les tirs cadrés de l'équipe et de son adversaire
    goals(g, i) {
      const s = R.g.sides(g, i), on = R.so.sides(g, i), all = R.sh.sides(g, i);
      return { mean: R.g.mean(g, i), x: [on.t.A - s.t.A, on.o.D - s.o.D, all.t.A - on.t.A, all.o.D - on.o.D] };
    },
    played: id => R.sh.played(id), // matchs avec statistiques (6 au plus venant de la saison d'avant)
    update(g) { if (usable(g)) { R.sh.update(g); R.so.update(g); } R.g.update(g); },
  };
}

export function predict(eng, g, params, odds) {
  const mk = market(odds), out = { odds: !!mk };
  for (const key of ['sh', 'so']) {
    const b = params[key][mk ? 'odds' : 'plain'];
    out[key] = [0, 1].map(i => {
      const { mean, x } = eng.inputs(g, i, key);
      const v = mk ? [...x, (i ? -1 : 1) * mk.sup, mk.tot] : x;
      return mean * Math.exp(v.reduce((s, xi, j) => s + xi * b[j + 1], b[0]));
    });
  }
  return out;
}

/* Buts : probabilité de chaque score (Poisson, avec la correction de Dixon-Coles sur les petits scores) */
export function scores(a, b, rho) {
  const p = m => { const v = [Math.exp(-m)]; for (let k = 1; k <= 12; k++) v.push(v[k - 1] * m / k); return v; };
  const A = p(a), B = p(b), out = [];
  let sum = 0;
  for (let i = 0; i <= 12; i++) for (let j = 0; j <= 12; j++) {
    const fix = i > 1 || j > 1 ? 1 : !i && !j ? 1 - a * b * rho : !i ? 1 + a * rho : !j ? 1 + b * rho : 1 - rho;
    const v = A[i] * B[j] * fix;
    sum += v; out.push([i, j, v]);
  }
  for (const s of out) s[2] /= sum;
  return out;
}
export const chance = (grid, test) => grid.reduce((s, [i, j, p]) => s + (test(i, j) ? p : 0), 0);

// Buts attendus de chaque équipe. Avec les cotes, on cale le total sur le « plus de 2,5 buts » du marché
// (plus précis que nos notes sur les saisons passées) ; nos notes gardent la répartition entre les équipes.
export function predictGoals(eng, g, params, odds, weight = 1) {
  const mk = market(odds), b = params.g[mk ? 'odds' : 'plain'];
  const m = [0, 1].map(i => {
    const { mean, x } = eng.goals(g, i);
    const v = mk ? [...x, (i ? -1 : 1) * mk.sup, mk.tot, Math.abs(mk.sup)] : x;
    return mean * Math.exp(v.reduce((s, xi, j) => s + xi * b[j + 1], b[0]));
  });
  if (!mk || !weight) return m;
  const target = 1 / (1 + Math.exp(-mk.tot));
  let lo = 0.4, hi = 2.5;
  for (let k = 0; k < 30; k++) { const f = (lo + hi) / 2; if (chance(scores(m[0] * f, m[1] * f, params.g.rho), (i, j) => i + j > 2) < target) lo = f; else hi = f; }
  return m.map(v => v * lo ** weight);
}

/* Loi binomiale négative : probabilité de dépasser une ligne */
function lgamma(x) {
  const c = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.001208650973866179, -5.395239384953e-6];
  let y = x, s = 1.000000000190015;
  const t = x + 5.5;
  for (const v of c) s += v / ++y;
  return (x + 0.5) * Math.log(t) - t + Math.log(2.5066282746310005 * s / x);
}
export const nbLog = (y, m, r) => lgamma(y + r) - lgamma(r) - lgamma(y + 1) + r * Math.log(r / (r + m)) + y * Math.log(m / (r + m));
export function over(line, m, r) { let s = 0; for (let y = 0; y <= Math.floor(line); y++) s += Math.exp(nbLog(y, m, r)); return 1 - s; }

/* Top 10 du jour : les paliers les plus probables dont la cote mini atteint au moins 1,20 */
const MARGIN = 1.05, MIN_ODDS = 1.2, SIZE = 10;
const GOALS = [[0.5, 1.5, 2.5, 3.5], [0.5, 1.5, 2.5, 3.5], [1.5, 2.5, 3.5, 4.5], [0.5]]; // domicile, extérieur, total, les deux marquent
// Tous les paliers d'un match : { s: stat, w: qui (0 domicile, 1 extérieur, 2 total, 3 les deux), l: ligne, d: 'over' | 'under', p }
export function paliers(m, params) {
  const out = [], add = (s, w, l, p) => out.push({ s, w, l, d: 'over', p }, { s, w, l, d: 'under', p: 1 - p });
  const grid = scores(m.g[0], m.g[1], params.g.rho);
  GOALS.forEach((lines, w) => { for (const l of lines) add('g', w, l, chance(grid, (i, j) => [i, j, i + j, Math.min(i, j)][w] > l)); });
  for (const s of ['so', 'sh']) for (const w of [0, 1, 2]) {
    const mean = w === 2 ? m[s][0] + m[s][1] : m[s][w], step = s === 'sh' && w === 2 ? 2 : 1;
    for (let i = -5; i <= 5; i++) { const l = Math.floor(mean) + 0.5 + i * step; if (l > 0) add(s, w, l, over(l, mean, w === 2 ? params[s].rTotal : params[s].r)); }
  }
  return out;
}
// Un palier par match d'abord ; s'il y a moins de 10 matchs, on complète avec une autre statistique du même match
export function top10(matches, params) {
  const best = [];
  for (const m of matches) {
    const by = {};
    for (const x of paliers(m, params)) if (MARGIN / x.p >= MIN_ODDS && !(by[x.s]?.p >= x.p)) by[x.s] = x;
    for (const x of Object.values(by)) best.push({ m, ...x });
  }
  best.sort((a, b) => b.p - a.p);
  const first = [], rest = [], seen = new Set();
  for (const x of best) if (seen.has(x.m)) rest.push(x); else { seen.add(x.m); first.push(x); }
  return [...first, ...rest].slice(0, SIZE).sort((a, b) => b.p - a.p);
}
// Résultat d'un palier : valeur comptée et gagné / perdu ; null si la statistique manque
export function settle(x, r) {
  const v = r?.[x.s];
  if (!v || v[0] == null || v[1] == null) return null;
  const n = [v[0], v[1], v[0] + v[1], Math.min(v[0], v[1])][x.w];
  return { v: x.w === 3 ? v : n, won: x.d === 'over' ? n > x.l : n < x.l };
}
