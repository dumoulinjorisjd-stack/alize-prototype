/* LES CLOUD FUNCTIONS, EXÉCUTÉES — Firebase et Mollie simulés en mémoire.
   Ce n'est pas un test (le nom ne commence pas par « test- ») : les épreuves qui ont
   besoin d'appeler une fonction du serveur pour de vrai le chargent.
   charger() rend {FX, DB, col, MOLLIE, appeler(nom, data), planifie(nom)}. */
const path = require('path'), Module = require('module');
function charger(RACINE) {
const DB = {};
const col = (c) => (DB[c] = DB[c] || {});
const MARK = Symbol('fv');
const appliquer = (avant, patch) => { const o = Object.assign({}, avant || {});
  Object.keys(patch).forEach((k) => { const v = patch[k];
    if (v && v[MARK] === 'union') o[k] = (o[k] || []).concat(v.vals);
    else if (v && v[MARK] === 'inc') o[k] = (Number(o[k]) || 0) + v.n;
    else if (v && v[MARK] === 'del') delete o[k];
    else if (v && v[MARK] === 'ts') o[k] = Date.now();
    else o[k] = v; }); return o; };
const snapDoc = (c, id) => ({ id, exists: !!col(c)[id], data: () => col(c)[id] ? JSON.parse(JSON.stringify(col(c)[id])) : undefined, ref: ref(c, id) });
function ref(c, id) { return { id, path: c + '/' + id,
  get: async () => snapDoc(c, id),
  set: async (d, o) => { col(c)[id] = (o && o.merge) ? appliquer(col(c)[id], d) : appliquer({}, d); },
  update: async (d) => { if (!col(c)[id]) throw new Error('no doc'); col(c)[id] = appliquer(col(c)[id], d); },
  delete: async () => { delete col(c)[id]; } }; }
const requete = (c, filtres) => ({ add: async (d) => { const id = 'auto' + Object.keys(col(c)).length; col(c)[id] = appliquer({}, d); return ref(c, id); },
  where: (k, op, v) => requete(c, filtres.concat([[k, v]])), orderBy: () => requete(c, filtres), limit: () => requete(c, filtres),
  get: async () => { const docs = Object.keys(col(c)).filter((id) => filtres.every(([k, v]) => col(c)[id][k] === v)).map((id) => snapDoc(c, id));
    return { docs, size: docs.length, empty: !docs.length, forEach: (fn) => docs.forEach(fn) }; } });
const db = { collection: (c) => Object.assign(requete(c, []), { doc: (id) => ref(c, id) }), runTransaction: async (fn) => fn({ get: (r) => r.get(), set: (r, d, o) => r.set(d, o), update: (r, d) => r.update(d) }) };
const FieldValue = { arrayUnion: (...vals) => ({ [MARK]: 'union', vals }), increment: (n) => ({ [MARK]: 'inc', n }), delete: () => ({ [MARK]: 'del' }), serverTimestamp: () => ({ [MARK]: 'ts' }) };
class HttpsError extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const fauxModules = {
  'firebase-functions/v2/firestore': { onDocumentCreated: () => () => {}, onDocumentUpdated: () => () => {}, onDocumentWritten: () => () => {}, onDocumentDeleted: () => () => {}, onDocumentUpdatedWithAuthContext: () => () => {} },
  'firebase-functions/v2/https': { onRequest: () => () => {}, onCall: (a, b) => (typeof a === 'function' ? a : b), HttpsError },
  'firebase-functions/v2/scheduler': { onSchedule: (o, fn) => (typeof o === 'function' ? o : fn) },
  'firebase-functions/v2': { setGlobalOptions: () => {} },
  'firebase-functions/params': { defineSecret: (n) => ({ name: n, value: () => '' }) },
  'firebase-admin/app': { initializeApp: () => {} },
  'firebase-admin/firestore': { getFirestore: () => db, FieldValue, Timestamp: { fromMillis: (n) => n, now: () => Date.now() } },
  'firebase-admin/messaging': { getMessaging: () => ({ send: async () => {} }) },
  'firebase-admin/auth': { getAuth: () => ({}) },
};
const charger0 = Module._load;
Module._load = function (req, parent, isMain) { if (fauxModules[req]) return fauxModules[req]; return charger0.apply(this, arguments); };
// Mollie simulé : paiements, remboursements, routes.
const MOLLIE = { payments: {}, refunds: [] };
global.fetch = async (url, o) => { const u = String(url).replace(/^https:\/\/api\.mollie\.com\/v2/, ''); const m = (o && o.method) || 'GET';
  const rep = (st, d) => ({ ok: st < 300, status: st, text: async () => JSON.stringify(d || {}) });
  let x;
  if ((x = /^\/payments\/([^/?]+)\/refunds$/.exec(u)) && m === 'POST') { const p = MOLLIE.payments[x[1]]; if (!p || p.status !== 'paid') return rep(422, { detail: 'not refundable' });
    const b = JSON.parse(o.body); MOLLIE.refunds.push({ payment: x[1], amount: b.amount.value }); p.amountRefunded = { value: b.amount.value }; return rep(201, { id: 're_' + MOLLIE.refunds.length }); }
  if ((x = /^\/payments\/([^/?]+)\/routes$/.exec(u))) return rep(200, { _embedded: { routes: [] } });
  if ((x = /^\/payments\/([^/?]+)$/.exec(u))) { const p = MOLLIE.payments[x[1]]; return p ? rep(200, Object.assign({ _links: {} }, p)) : rep(404, { detail: 'Payment not found' }); }
  return rep(404, { detail: 'inconnu ' + u }); };
process.env.MOLLIE_ACCESS_TOKEN = 'test_faux';
const logs0 = [console.log, console.warn, console.error]; console.log = () => {}; console.warn = () => {}; console.error = () => {};
let FX = {}; try { FX = require(path.join(RACINE, 'functions', 'index.js')); } finally { [console.log, console.warn, console.error] = logs0; }
const ADMIN = { auth: { token: { email: 'contact@ti-services.fr' } } };
const appeler = async (fn, data) => { const l = [console.log, console.warn, console.error]; console.log = () => {}; console.warn = () => {}; console.error = () => {};
  try { return { r: await FX[fn](Object.assign({ data }, ADMIN)) }; } catch (e) { return { e: e.message }; } finally { [console.log, console.warn, console.error] = l; } };

  const planifie = async (fn) => { const l = [console.log, console.warn, console.error]; console.log = () => {}; console.warn = () => {}; console.error = () => {};
    try { await FX[fn](); return {}; } catch (e) { return { e: e.message }; } finally { [console.log, console.warn, console.error] = l; } };
  return { FX, DB, col, MOLLIE, appeler, planifie };
}
module.exports = { charger };
