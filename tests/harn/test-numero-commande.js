/* LE NUMÉRO DE COMMANDE (l'éditeur, 29/12/2026 : « nos commandes n'ont pas de numéro de
   commande, en cas de litige aucun numéro ne peut être transmis » ; « les numéros sont
   donnés de manière aléatoire pour ne pas deviner un ordre »).
   A — le tirage : forme fixe, alphabet sans signe ambigu, aucun biais, aucun ordre ;
   B — le serveur le réserve (index unique, transaction) et le client ne peut pas l'écrire ;
   C — la console l'affiche sur la commande et le retrouve, tapé n'importe comment. */
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { chromium } = require('playwright-core');
const RACINE = path.resolve(__dirname, '..', '..');
const N = require(path.join(RACINE, 'functions', 'numero-commande.js'));
const fn = fs.readFileSync(path.join(RACINE, 'functions', 'index.js'), 'utf8');
const regles = fs.readFileSync(path.join(RACINE, 'firestore.rules'), 'utf8');
let f = 0; const ok = (c, l) => { if (c) console.log('  ✓ ' + l); else { f++; console.log('  ✗ ÉCHEC : ' + l); } };
(async () => {
  console.log('A — le tirage');
  const tir = []; for (let i = 0; i < 20000; i++) tir.push(N.numeroDepuisOctets(crypto.randomBytes(16)));
  ok(tir.every(N.numeroValide), 'vingt mille tirages, tous de la forme TS-XXX-XXXX');
  ok(new Set(tir).size === tir.length, 'aucun doublon sur vingt mille');
  ok(!tir.join('').replace(/TS-|-/g, '').match(/[0O1IL2Z5S8B]/), 'aucun signe qu’on confond (0/O, 1/I/L, 2/Z, 5/S, 8/B)');
  const freq = {}; tir.forEach((n) => n.slice(3).replace('-', '').split('').forEach((c) => { freq[c] = (freq[c] || 0) + 1; }));
  const v = Object.values(freq), moy = v.reduce((a, b) => a + b, 0) / v.length;
  ok(v.length === 25 && Math.max(...v) / moy < 1.06 && Math.min(...v) / moy > 0.94, 'les 25 signes sortent à parts égales (écart < 6 %)');
  ok(N.numeroDepuisOctets([255, 254, 253, 252, 251, 250, 3]) === null, 'les octets 250 à 255 sont écartés (pas de biais modulo)');
  ok(N.cleRecherche(' ts k7p-4qxm ') === 'K7P4QXM' && N.cleRecherche('TS-K7P-4QXM') === 'K7P4QXM', 'la recherche lit le numéro tapé en minuscules, avec ou sans tirets');

  console.log('B — le serveur le réserve, le client ne l’écrit pas');
  ok(/exports\.numeroterCommande = onDocumentCreated\('requests\/\{reqId\}'/.test(fn), 'chaque commande créée reçoit son numéro');
  ok(/collection\('numerosCommande'\)\.doc\(no\)/.test(fn) && /if \(n\.exists\) return \{fin: null\};/.test(fn), 'le numéro est réservé par un index, retiré au sort s’il est pris');
  ok(/crypto\.randomBytes\(24\)/.test(fn.slice(fn.indexOf('async function attribuerNumeroCommande'), fn.indexOf('exports.numeroterCommande'))), 'le hasard vient de crypto.randomBytes');
  ok(/'orderNo', 'orderNoTardif'\];/.test(regles), 'orderNo est un champ serveur dans les règles');
  ok(/exports\.numeroterCommandesAnciennes = onCall/.test(fn) && /_adminOuRefus\(request\);\s*const db = getFirestore\(\);\s*const snap = await db\.collection\('requests'\)/.test(fn), 'les anciennes commandes se numérotent à la demande, admin seul');

  console.log('C — la console l’affiche et le retrouve');
  const o = { headless: true }; if (fs.existsSync('/opt/pw-browsers/chromium')) o.executablePath = '/opt/pw-browsers/chromium';
  const b = await chromium.launch(o);
  const p = await (await b.newContext({ viewport: { width: 393, height: 900 }, serviceWorkers: 'block' })).newPage();
  const errs = []; p.on('pageerror', (e) => errs.push(e.message));
  await p.route('**/*', (r) => /gstatic|googleapis|firebase|cloudfunctions|google\.com/.test(r.request().url()) ? r.abort() : r.continue());
  await p.goto('file://' + path.join(RACINE, 'tests', 'harn', 'app.html'));
  await p.waitForFunction(() => window.__S && window.__render && window.__setFB);
  await p.evaluate(() => {
    window.__setFB({ auth: { currentUser: { uid: 'a', email: 'contact@ti-services.fr' } }, db: {},
      f: { doc: () => ({}), onSnapshot: () => function () {}, setDoc: () => Promise.resolve(), updateDoc: () => Promise.resolve(), getDoc: () => Promise.resolve({ exists: () => false, data: () => ({}) }) },
      fn: { httpsCallable: () => () => new Promise(() => {}) }, functions: {} });
    const sp = document.getElementById('splash'); if (sp) sp.style.display = 'none';
    const S = window.__S; S.lang = 'fr'; S.onboarded = true; S.persona = 'admin'; S.mission = null;
    S.account = { name: 'Admin', email: 'contact@ti-services.fr', uid: 'a', role: 'admin' };
  });
  const res = await p.evaluate(() => {
    const S = window.__S, n = Date.now();
    const brut = [
      ['r1', { status: 'working', clientUid: 'g', clientName: 'Guillaume', providerName: 'BH-multi service', service: 'menage', serviceName: 'Ménage', total: 84, orderNo: 'TS-K7P-4QXM' }],
      ['r2', { status: 'paid', clientUid: 'c', clientName: 'Cécile', providerName: 'Lydie Antoine', service: 'menage', serviceName: 'Ménage', total: 56, orderNo: 'TS-HAC-9WE3' }],
      ['r3', { status: 'paid', clientUid: 'c', clientName: 'Cécile', providerName: 'Lydie Antoine', service: 'menage', serviceName: 'Ménage', total: 56, orderNo: '<b>FAUX</b>' }],
    ];
    S.adminReqs = brut.map((x) => window.__reqPourConsole(x[0], x[1]));
    S.adminReqsLus = true; S.adminLedger = [{ reqId: 'r2', invNo: '2026-E-0007' }];
    S.adminClients = []; S.adminArtisans = []; S.adminBookings = []; S.adminArtsLoaded = true; S.adminClisLoaded = true;
    S.admin = { view: 'home' }; S._fold = { 'a-cmd-cherche': true, 'a-cmd-toutes': true }; window.__render();
    const lire = (q) => { S.admin.cmdQ = q; const box = document.getElementById('cmdSearchResults'); box.innerHTML = window.__cmdSearch(); return [...box.querySelectorAll('[data-orderno]')].map((e) => e.dataset.orderno); };
    return { faux: S.adminReqs[2].orderNo, champ: !!document.querySelector('[data-cmdq]'),
      a: lire('ts-k7p 4qxm'), b: lire('HAC9'), c: lire('2026-E-0007'), d: lire('cécile'), e: lire('zz'),
      vide: document.getElementById('cmdSearchResults').textContent.trim() };
  });
  ok(res.faux === '', 'un numéro qui n’a pas la forme ne s’affiche pas (pas de HTML injecté)');
  ok(res.champ, 'la carte « Retrouver une commande » est dans la console');
  ok(JSON.stringify(res.a) === '["TS-K7P-4QXM"]', 'tapé « ts-k7p 4qxm » : la commande de Guillaume ' + JSON.stringify(res.a));
  ok(JSON.stringify(res.b) === '["TS-HAC-9WE3"]', 'un morceau du numéro suffit ' + JSON.stringify(res.b));
  ok(JSON.stringify(res.c) === '["TS-HAC-9WE3"]', 'le numéro de facture retrouve la commande ' + JSON.stringify(res.c));
  ok(res.d.length === 1 && res.d[0] === 'TS-HAC-9WE3', 'le nom du client aussi (la commande sans numéro valide n’affiche pas de numéro) ' + JSON.stringify(res.d));
  ok(res.e.length === 0 && /au moins 3/.test(res.vide), 'moins de 3 signes : on le dit');
  ok(errs.length === 0, 'aucune erreur de page ' + errs.join(' | '));
  await b.close();
  console.log(f ? f + ' ÉCHEC(S)' : 'Tout est vert');
  process.exit(f ? 1 : 0);
})();
