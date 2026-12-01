// Conseils du soir calculés par GitHub Actions, avec le même moteur que l'appli (web/tips-engine.js) :
//  1. récupère le bilan officiel déjà publié (data/tipslog.json),
//  2. vérifie les conseils dont le match est fini,
//  3. analyse les matchs à venir et inscrit les nouveaux conseils au bilan (une fois par joueur et par soir),
//  4. écrit web/data/tips.json (conseils du moment) et web/data/tipslog.json (bilan).
// Usage : node scripts/build-tips.mjs
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import vm from 'node:vm';

const PAGES = 'https://dadhino77.github.io/props-live/';
const OUT = 'web/data';

// Le moteur est écrit pour le navigateur (scripts classiques). On reprend les blocs partagés
// de web/app.js (@shared-core) et web/tips.js (@shared-engine) et on les exécute dans un contexte isolé.
function shared(file, name) {
  const src = readFileSync(file, 'utf8');
  const m = src.match(new RegExp(`/\\* @${name}:start \\*/([\\s\\S]*?)/\\* @${name}:end \\*/`));
  if (!m) throw new Error(`Bloc ${name} introuvable dans ${file}`);
  return m[1];
}
const context = vm.createContext({ fetch, AbortController, setTimeout, clearTimeout, console });
const source = `'use strict';\n${shared('web/app.js', 'shared-core')}\n;\n${shared('web/tips.js', 'shared-engine')}`
  + '\n;({ buildTips, recordPicks, settleLog, recordStats })';
const engine = vm.runInContext(source, context, { filename: 'tips-engine' });

async function published(path) {
  try {
    const r = await fetch(`${PAGES}${path}?t=${Date.now()}`);
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

// 1. Bilan officiel
const log = (await published('data/tipslog.json')) || {};
console.log(`Bilan : ${Object.keys(log).length} conseils enregistrés`);

// 2. Vérification des matchs terminés
const settled = await engine.settleLog(log);
console.log(`Vérifiés : ${settled}`);

// 3. Analyse du soir (défense par poste calculée juste avant, sinon la version publiée)
let dvp = null;
try { dvp = JSON.parse(readFileSync(`${OUT}/dvp.json`, 'utf8')); } catch { dvp = await published('data/dvp.json'); }
const data = await engine.buildTips(null, { dvp, log });
const added = engine.recordPicks(log, data);
const stats = engine.recordStats(log);
console.log(`Ce soir : ${data.games} matchs, ${data.picks.length} conseils (${added} nouveaux au bilan)`);
console.log(`Bilan : ${stats.won} ✓ / ${stats.lost} ✗ / ${stats.pending} en attente, résultat ${stats.profit.toFixed(2)} € pour 1 € par conseil`);

// 4. Publication
mkdirSync(OUT, { recursive: true });
writeFileSync(`${OUT}/tips.json`, JSON.stringify({ ...data, source: 'server' }));
writeFileSync(`${OUT}/tipslog.json`, JSON.stringify(log));
