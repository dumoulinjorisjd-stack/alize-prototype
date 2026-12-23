/* LE DÉSISTEMENT SURVIT À UN « DÉMARRER » TOUCHÉ TROP TÔT (l'éditeur, 23/12/2026 : « la
   liberté à un prestataire d'annuler la prestation s'il n'est finalement pas disponible,
   sans frais pour personne — même s'il a cliqué sur démarrer par inadvertance »).
   A. acceptée : le lien est là (contrôle, comme avant) ;
   B. démarrée : le lien est là aussi, et le confirmer relâche la demande SANS frais ;
   C. terminée : plus de lien (la prestation est déclarée faite). */
const fs = require('fs'), path = require('path');
const { chromium } = require('playwright-core');
const RACINE = path.resolve(__dirname, '..', '..');
let f = 0; const ok = (c, l) => { if (c) console.log('  ✓ ' + l); else { f++; console.log('  ✗ ÉCHEC : ' + l); } };
(async () => {
  const o = { headless: true }; if (fs.existsSync('/opt/pw-browsers/chromium')) o.executablePath = '/opt/pw-browsers/chromium';
  const b = await chromium.launch(o);
  const p = await (await b.newContext({ viewport: { width: 390, height: 1000 }, serviceWorkers: 'block' })).newPage();
  const errs = []; p.on('pageerror', (e) => errs.push(e.message));
  await p.route('**/*', (r) => /gstatic|googleapis|firebase|cloudfunctions|google\.com/.test(r.request().url()) ? r.abort() : r.continue());
  await p.goto('file://' + path.join(RACINE, 'tests', 'harn', 'app.html'));
  await p.waitForFunction(() => window.__S && window.__render && window.__setFB);
  const ecran = (status) => p.evaluate((status) => {
    window.__ecrits = [];
    window.__setFB({ auth: { currentUser: { uid: 'lydie', email: 'l@exemple.fr' } }, db: {},
      f: { doc: (db, c, id) => ({ c, id }), onSnapshot: () => function () {}, setDoc: () => Promise.resolve(),
        updateDoc: (ref, patch) => { window.__ecrits.push({ ref, patch }); return Promise.resolve(); },
        getDoc: () => Promise.resolve({ exists: () => false, data: () => ({}) }), arrayUnion: (x) => x, serverTimestamp: () => 0 },
      fn: { httpsCallable: () => () => new Promise(() => {}) }, functions: {} });
    const S = window.__S; S.lang = 'fr'; S.onboarded = true; S.guest = false; S.demoMode = false; S.persona = 'pro'; S.proStatus = 'valide'; S.proName = 'Lydie Antoine';
    S.account = { uid: 'lydie', name: 'Lydie Antoine', email: 'l@exemple.fr', role: 'artisan' };
    S.proReopenAsk = false; S.proUndoAsk = false; S.finishing = false; S.chat = false; S.support = false;
    const m = { id: 'r1', reqId: 'r1', svc: 'menage', svcName: 'Ménage', clientName: 'Guillaume', clientUid: 'g1', status,
      dateISO: '2099-12-23', slot: '14:30', duration: 3, rate: 28, zone: 'Toiny', provider: { nm: 'Lydie Antoine' }, providerUid: 'lydie' };
    S.mission = m; S.proMissions = [m]; S.proNav = 'home'; window.__render();
    const z = document.querySelector('#view [data-desist]');
    return { lien: z ? z.textContent.replace(/\s+/g, ' ').trim() : '' };
  }, status);

  console.log('A — acceptée (contrôle)');
  const A = await ecran('accepted');
  ok(/Je ne peux plus assurer cette mission/.test(A.lien), 'le lien de désistement est là (' + A.lien + ')');

  console.log('B — démarrée par erreur');
  const B = await ecran('working');
  ok(/Je ne peux plus assurer cette mission/.test(B.lien), 'le lien est là aussi une fois « Démarrer » touché (' + B.lien + ')');
  await p.evaluate(() => document.querySelector('#view [data-act="pro-reopen"]').click());
  await p.evaluate(() => document.querySelector('#view [data-act="pro-reopen-confirm"]').click());
  const W = await p.evaluate(() => ({ ecrits: window.__ecrits, mission: !!window.__S.mission, liste: (window.__S.proMissions || []).length }));
  const e = (W.ecrits.find((x) => x.ref && x.ref.id === 'r1') || {}).patch || {};
  ok(e.status === 'pending' && e.providerUid === null, 'la demande est relâchée (statut pending, plus de prestataire) : ' + JSON.stringify(e));
  ok(!Object.keys(e).some((k) => /fee|Fee|indemn|capture|amount|total/.test(k)), 'aucun frais, aucun montant écrit');
  ok(!W.mission && W.liste === 0, 'la mission quitte le planning de la prestataire');

  console.log('C — terminée');
  const C = await ecran('done_pro');
  ok(!C.lien, 'plus de désistement une fois la prestation déclarée terminée');
  ok(!errs.length, 'aucune erreur JS' + (errs.length ? ' : ' + errs[0] : ''));
  await b.close();
  console.log(f ? f + ' ÉCHEC(S)' : 'TOUT EST VERT');
  process.exit(f ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
