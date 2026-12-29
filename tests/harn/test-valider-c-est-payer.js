/* VALIDER, C'EST PAYER — ET ENTRER DANS LA BONNE MAISON (l'éditeur, 29/12/2026).
   A — la validation finale montre la prestation faite, le paiement et le montant en grand ;
       le bouton dit « Confirmer et payer » avec le même montant, pourboire compris ;
   B — la trace : le serveur l'écrit au passage à « réglée », la console la montre ;
   C — la photo de l'entrée s'ajoute à l'adresse, se garde, se retire ;
   D — la commande demande qui accueille (prénom du client par défaut) et transmet photo et
       prénom dans les détails privés ; le prestataire les voit une fois la mission acceptée ;
   E — le numéro de commande se lit chez le client, le prestataire et sur la facture. */
const fs = require('fs'), path = require('path');
const { chromium } = require('playwright-core');
const RACINE = path.resolve(__dirname, '..', '..');
const fn = fs.readFileSync(path.join(RACINE, 'functions', 'index.js'), 'utf8');
const regles = fs.readFileSync(path.join(RACINE, 'firestore.rules'), 'utf8');
const SP = process.env.CAPTURES || '';
let f = 0; const ok = (c, l) => { if (c) console.log('  ✓ ' + l); else { f++; console.log('  ✗ ÉCHEC : ' + l); } };
/* Une vraie petite image PNG (1×1) pour le sélecteur de fichier. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
(async () => {
  const o = { headless: true }; if (fs.existsSync('/opt/pw-browsers/chromium')) o.executablePath = '/opt/pw-browsers/chromium';
  const b = await chromium.launch(o);
  const p = await (await b.newContext({ viewport: { width: 390, height: 1000 }, deviceScaleFactor: SP ? 2 : 1, serviceWorkers: 'block' })).newPage();
  const errs = []; p.on('pageerror', (e) => errs.push(e.message));
  await p.route('**/*', (r) => /gstatic|googleapis|firebase|cloudfunctions|google\.com/.test(r.request().url()) ? r.abort() : r.continue());
  await p.goto('file://' + path.join(RACINE, 'tests', 'harn', 'app.html'));
  await p.waitForFunction(() => window.__S && window.__render && window.__setFB);
  await p.evaluate(() => {
    document.body.classList.add('standalone'); const sp = document.getElementById('splash'); if (sp) sp.style.display = 'none';
    const S = window.__S; S.lang = 'fr'; S.onboarded = true; S.guest = false; S.demoMode = false; S.persona = 'client';
    S.account = { name: 'Guillaume Brin', prenom: 'Guillaume', nom: 'Brin', email: 'g@x.fr', uid: 'g', role: 'client' };
    S.card = { brand: 'Visa', last4: '4242', exp: '08/28' };
    S.addresses = [{ id: 'a1', label: 'Maison', address: 'Villa Les Hibiscus', zone: 'Lorient', access: 'Code 4521' }]; S.addrDefault = 'a1';
  });
  const M = (st) => ({ reqId: 'r1', _id: 'mr1', svc: 'menage', svcName: 'Ménage', status: st, rate: 28, duration: 3, unit: 'h', when: 'lun. 28 déc.', slot: '09:00',
    zone: 'Lorient', addressId: 'a1', address: 'Villa Les Hibiscus', access: 'Code 4521', provider: { nm: 'Lydie Antoine', ini: 'LA', jobs: 3 },
    clientName: 'Guillaume Brin', tip: 0, finalHours: null, orderNo: 'TS-K7P-4QXM' });

  console.log('A — la validation finale');
  await p.evaluate((m) => { const S = window.__S; S.mission = m; S.missions = [m]; S.clientNav = 'wallet'; window.__render(); }, M('done_pro'));
  const lireA = () => p.evaluate(() => {
    const v = document.getElementById('view'), t = window.__totals ? null : null;
    const rc = v.querySelector('[data-recap-valider]'), bt = v.querySelector('[data-act="confirm-done"]');
    const p48 = [...v.querySelectorAll('p.mini')].find((x) => /48/.test(x.textContent));
    return { recap: rc ? rc.textContent.replace(/\s+/g, ' ').trim() : '', montant: (v.querySelector('[data-montant-preleve]') || {}).textContent || '',
      bouton: bt ? bt.textContent.replace(/\s+/g, ' ').trim() : '', dont: (v.querySelector('[data-dont-pourboire]') || { style: {} }),
      dontVisible: !!(v.querySelector('[data-dont-pourboire]') && v.querySelector('[data-dont-pourboire]').offsetParent),
      p48: p48 ? { flex: getComputedStyle(p48).display, h: p48.getBoundingClientRect().height, txt: p48.textContent.trim() } : null };
  });
  let r = await lireA();
  ok(/Prestation faite/.test(r.recap) && /Ménage/.test(r.recap) && /Lydie Antoine/.test(r.recap), 'étape 1 : la prestation faite, qui et quoi');
  ok(/Paiement/.test(r.recap) && /Visa •••• 4242/.test(r.recap), 'étape 2 : le paiement et la carte');
  const num = (x) => Number(String(x).replace(/[^\d,]/g, '').replace(',', '.'));
  const base = num(r.montant);
  ok(/Prélevé en confirmant/i.test(r.recap) && base > 0, 'le montant en grand : ' + r.montant);
  ok(/^Confirmer et payer/.test(r.bouton) && num(r.bouton) === base, 'le bouton dit les deux gestes et le même montant : « ' + r.bouton + ' »');
  ok(/TS-K7P-4QXM/.test(r.recap), 'le numéro de commande est dans le récapitulatif');
  ok(!r.dontVisible, 'sans pourboire, pas de « dont pourboire »');
  ok(r.p48 && r.p48.flex !== 'flex' && r.p48.h < 70, 'la phrase des 48 h se lit d’une traite (plus de colonnes) : ' + JSON.stringify(r.p48));
  await p.click('[data-tip="10"]'); r = await lireA();
  ok(num(r.montant) === base + 10 && num(r.bouton) === base + 10 && r.dontVisible, 'pourboire de 10 € : montant et bouton montent de 10 €, « dont pourboire » visible (' + r.montant + ')');
  await p.click('[data-tip="custom"]'); await p.fill('[data-tipcustom]', '5'); r = await lireA();
  ok(num(r.montant) === base + 5 && num(r.bouton) === base + 5, 'pourboire libre de 5 € : tout suit sans recharger (' + r.montant + ' / ' + r.bouton + ')');
  if (SP) { await p.click('[data-tip="0"]'); await p.waitForTimeout(300); await p.screenshot({ path: SP + '/valider.png', fullPage: true }); }

  console.log('B — la trace de la validation');
  ok(/exports\.tracerValidation = onDocumentUpdatedWithAuthContext/.test(fn), 'le serveur trace chaque passage à « réglée »');
  const tv = fn.slice(fn.indexOf('exports.tracerValidation'), fn.indexOf('exports.numeroterCommande'));
  ok(/authId === after\.clientUid \? 'client'/.test(tv) && /after\.validationAuto \? 'auto'/.test(tv), 'il dit qui : le client (compte qui écrit), ou la validation automatique');
  ok(/at: FieldValue\.serverTimestamp\(\)/.test(tv) && /montant: round2\(M\.gross\)/.test(tv), 'heure du serveur, montant de la facture');
  ok(/collection\('validations'\)\.doc\(event\.params\.reqId\)\.create\(trace\)/.test(tv), 'une seule trace, jamais réécrite, hors de la demande');
  ok(/match \/validations\/\{reqId\} \{\s*allow read: if isAdmin\(\);\s*allow write: if false;/.test(regles), 'lisible par l’administrateur seul, écrite par le serveur seul');
  const con = await p.evaluate(() => {
    const S = window.__S;
    window.__setFB({ auth: { currentUser: { uid: 'a', email: 'contact@ti-services.fr' } }, db: {}, f: { doc: () => ({}), onSnapshot: () => function () {}, setDoc: () => Promise.resolve(), updateDoc: () => Promise.resolve(), getDoc: () => Promise.resolve({ exists: () => false, data: () => ({}) }) }, fn: { httpsCallable: () => () => new Promise(() => {}) }, functions: {} });
    S.persona = 'admin'; S.mission = null; S.account = { name: 'Admin', email: 'contact@ti-services.fr', uid: 'a', role: 'admin' };
    S.adminReqs = [window.__reqPourConsole('r1', { status: 'paid', clientUid: 'g', clientName: 'Guillaume Brin', providerName: 'Lydie Antoine', service: 'menage', serviceName: 'Ménage', total: 84, orderNo: 'TS-K7P-4QXM' })];
    S.adminReqsLus = true; S.adminLedger = [{ reqId: 'r1', molliePaymentId: 'tr_abc123' }]; S.adminClients = []; S.adminArtisans = []; S.adminBookings = []; S.adminArtsLoaded = true; S.adminClisLoaded = true;
    S.adminValidations = { r1: window.__traceLue({ par: 'client', at: { toMillis: () => Date.UTC(2026, 11, 29, 22, 42) }, montant: 84, clientNom: 'Guillaume Brin', carte: { brand: 'Visa', last4: '4242' } }) };
    S.admin = { view: 'home', cmdQ: 'k7p' }; S._fold = { 'a-cmd-cherche': true, 'cmd-ouvre-r1': true }; window.__render();
    const t = document.querySelector('[data-trace-validation="r1"]');
    return t ? t.textContent.replace(/\s+/g, ' ').trim() : '';
  });
  ok(/Validée et payée par le client/.test(con) && /Guillaume Brin/.test(con) && /« Confirmer et payer 84,00 € »/.test(con.replace(/\u202f|\u00a0/g, ' ')) && /Visa •••• 4242/.test(con) && /tr_abc123/.test(con) && /29\/12\/2026/.test(con),
    'la console montre qui, quand, le geste, le montant, la carte et le paiement : « ' + con.slice(0, 160) + ' »');
  if (SP) { await p.evaluate(() => document.querySelector('[data-trace-validation]').scrollIntoView({ block: 'center' })); await p.waitForTimeout(300); await p.screenshot({ path: SP + '/trace.png' }); }

  console.log('C — la photo de l’entrée');
  await p.evaluate(() => { const S = window.__S; S.persona = 'client'; S.account = { name: 'Guillaume Brin', prenom: 'Guillaume', nom: 'Brin', email: 'g@x.fr', uid: 'g', role: 'client' };
    S.mission = null; S.addrForm = { id: 'a1', label: 'Maison', address: 'Villa Les Hibiscus', zone: 'Lorient', geo: null, access: 'Code 4521', photo: null }; window.__render(); });
  ok(await p.evaluate(() => /Ajouter une photo/.test((document.querySelector('[data-champ-entree]') || {}).textContent || '')), 'le champ « Photo de l’entrée » est sous les infos d’accès');
  if (await p.$('[data-entree-file]')) await p.setInputFiles('[data-entree-file]', { name: 'portail.png', mimeType: 'image/png', buffer: PNG });
  await p.waitForFunction(() => window.__S.addrForm && window.__S.addrForm.photo, null, { timeout: 5000 }).catch(() => {});
  r = await p.evaluate(() => ({ ph: String(window.__S.addrForm.photo || '').slice(0, 23), img: !!document.querySelector('[data-champ-entree] img.entree-photo') }));
  ok(r.ph === 'data:image/jpeg;base64,' && r.img, 'la photo est réduite en JPEG et affichée');
  await p.evaluate(() => { const b0 = document.querySelector('[data-act="addr-save"]'); if (b0) b0.click(); });
  r = await p.evaluate(() => String((window.__S.addresses[0] || {}).photo || '').slice(0, 15));
  ok(r === 'data:image/jpeg', 'enregistrée avec l’adresse');

  console.log('D — la commande : qui accueille, et ce que reçoit le prestataire');
  await p.evaluate((m) => { const S = window.__S; S.addrForm = null; S.draft = Object.assign({}, m, { status: 'draft', reqId: null, orderNo: '' }); S.payStep = true; S.clientNav = 'home'; window.__render(); }, M('draft'));
  r = await p.evaluate(() => { const c = document.querySelector('[data-sur-place]'); return { val: (c && c.querySelector('[data-surplace]') || {}).value, img: !!(c && c.querySelector('img')) }; });
  ok(r.val === 'Guillaume' && r.img, 'la dernière étape demande qui accueille, prérempli « Guillaume », avec la photo de l’entrée');
  if (await p.$('[data-surplace]')) await p.fill('[data-surplace]', 'Marie');
  ok(await p.evaluate(() => window.__S.draft.surPlace === 'Marie'), 'le prénom tapé est retenu');
  const det = await p.evaluate(async () => {
    window.__ecrites = [];
    const f = { doc: function () { const a = arguments; return a.length <= 1 ? { col: (a[0] && a[0].col) || '', id: 'nouv' } : { col: a.slice ? a[1] : a[1], path: [].slice.call(a, 1).join('/'), id: a[a.length - 1] }; },
      collection: (db, col) => ({ col: col }), setDoc: (ref, patch) => { window.__ecrites.push({ ref: ref, patch: patch }); return Promise.resolve(); },
      updateDoc: () => Promise.resolve(), addDoc: () => Promise.resolve({ id: 'x' }), onSnapshot: () => function () {}, serverTimestamp: () => 0, arrayUnion: (v) => v,
      getDoc: () => Promise.resolve({ exists: () => false, data: () => ({}) }) };
    window.__setFB({ db: {}, auth: { currentUser: { uid: 'g', email: 'g@x.fr' } }, f: f, fn: { httpsCallable: () => () => Promise.resolve({ data: {} }) } });
    const m = Object.assign({}, window.__S.draft); await window.__demande(m);
    const d = window.__ecrites.find((e) => e.ref && /private\/details/.test(e.ref.path || ''));
    return d ? { photo: String(d.patch.entreePhoto || '').slice(0, 15), qui: d.patch.surPlace } : null;
  });
  ok(det && det.photo === 'data:image/jpeg' && det.qui === 'Marie', 'les détails privés portent la photo et « Marie » : ' + JSON.stringify(det));
  r = await p.evaluate(() => { const S = window.__S; S.persona = 'pro'; S.proStatus = 'approved'; S.payStep = false; S.draft = null;
    const ph = S.addresses[0].photo;
    S.mission = { reqId: 'r1', svc: 'menage', svcName: 'Ménage', status: 'accepted', rate: 28, duration: 3, unit: 'h', when: 'lun. 28 déc.', slot: '09:00', zone: 'Lorient', address: 'Villa', access: 'Code 4521', entreePhoto: ph, surPlace: 'Marie', orderNo: 'TS-K7P-4QXM', provider: { nm: 'Lydie', ini: 'L' }, clientName: 'Guillaume' };
    window.__render(); const c = document.querySelector('[data-entree-pro]');
    return { txt: c ? c.textContent.replace(/\s+/g, ' ').trim() : '', img: !!(c && c.querySelector('img')), no: !!document.querySelector('[data-orderno-client]') }; });
  ok(/Sur place : Marie/.test(r.txt.replace(/\u00a0/g, ' ')) && r.img, 'le prestataire voit « Sur place : Marie » et la photo');
  ok(r.no, 'le prestataire voit le numéro de commande');
  if (SP) { await p.waitForTimeout(300); await p.screenshot({ path: SP + '/prestataire.png', fullPage: true }); }
  r = await p.evaluate(() => { const S = window.__S; S.mission.status = 'pending'; S.mission.entreePhoto = S.addresses[0].photo; window.__render(); return !!document.querySelector('[data-entree-pro]'); });
  ok(!r, 'avant acceptation, la demande ne montre ni la photo ni le prénom');

  console.log('E — le numéro de commande chez le client et sur la facture');
  r = await p.evaluate((m) => { const S = window.__S; S.persona = 'client'; S.mission = Object.assign(m, { status: 'accepted' }); S.missions = [S.mission]; S.clientNav = 'wallet'; window.__render();
    return { suivi: !!document.querySelector('[data-orderno-client]') }; }, M('accepted'));
  ok(r.suivi, 'le suivi de la commande montre son numéro');
  r = await p.evaluate((m) => { const S = window.__S; S.mission = Object.assign(m, { status: 'paid', invNo: '2026-E-0007' }); S.clientInv = true; window.__render();
    const e = document.querySelector('[data-ref-commande]'); S.clientInv = false; return e ? e.textContent.trim() : ''; }, M('paid'));
  ok(r === 'Réf. commande TS-K7P-4QXM', 'la facture porte « Réf. commande TS-K7P-4QXM »');
  ok(/if \(inv\.orderNo\) TR\('Réf\. commande ' \+ inv\.orderNo/.test(fn) && /orderNo: \(NC\.numeroValide\(r\.orderNo\) && !r\.orderNoTardif\)/.test(fn), 'le PDF de la facture aussi (même donnée)');
  r = await p.evaluate((m) => { const S = window.__S; S.mission = Object.assign(m, { status: 'paid', invNo: '2026-E-0007', orderNoTardif: true }); S.clientInv = true; window.__render();
    const e = document.querySelector('[data-ref-commande]'); S.clientInv = false; return !!e; }, M('paid'));
  ok(!r, 'une facture déjà émise, numérotée après coup, ne change pas : pas de « Réf. commande »');
  ok(/const tardif = !!\(dd\.saleInvoiceNo \|\| dd\.invNo \|\| dd\.status === 'paid'/.test(fn) && /orderNoTardif: true/.test(fn), 'le serveur marque un numéro donné après la facture');
  ok(/Votre numéro de commande : <b>' \+ escHtmlS\(F\.orderNo\)/.test(fn), 'et le courriel de la facture');

  ok(errs.length === 0, 'aucune erreur de page ' + errs.join(' | '));
  await b.close();
  console.log(f ? f + ' ÉCHEC(S)' : 'Tout est vert');
  process.exit(f ? 1 : 0);
})();
