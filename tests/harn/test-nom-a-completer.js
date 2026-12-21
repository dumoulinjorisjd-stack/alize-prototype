/* « C'EST QUAND MÊME PROBLÉMATIQUE DE NE PAS AVOIR LES IDENTITÉS DES CLIENTS »
   (l'éditeur, 21/12/2026), devant une fiche « sugillan0806 ». La console le SIGNALE :
   A. la règle (pseudo / un seul mot / nom complet) ; B. la fiche « sugillan0806 » :
   bandeau « Nom à compléter » et e-mail en tête ; C. contrôle : un nom complet, aucun
   bandeau ; D. la liste « Fiches clients » marque le compte. */
const fs = require('fs'), path = require('path');
const { chromium } = require('playwright-core');
const RACINE = path.resolve(__dirname, '..', '..');
let f = 0; const ok = (c, l) => { if (c) console.log('  ✓ ' + l); else { f++; console.log('  ✗ ÉCHEC : ' + l); } };
(async () => {
  const o = { headless: true }; if (fs.existsSync('/opt/pw-browsers/chromium')) o.executablePath = '/opt/pw-browsers/chromium';
  const b = await chromium.launch(o);
  const p = await (await b.newContext({ viewport: { width: 390, height: 1600 }, serviceWorkers: 'block' })).newPage();
  const errs = []; p.on('pageerror', (e) => errs.push(e.message));
  await p.route('**/*', (r) => /gstatic|googleapis|firebase|cloudfunctions|google\.com/.test(r.request().url()) ? r.abort() : r.continue());
  await p.goto('file://' + path.join(RACINE, 'tests', 'harn', 'app.html'));
  await p.waitForFunction(() => window.__S && window.__render && window.__setFB);
  await p.addStyleTag({ content: '.stage{display:block!important}.pad{opacity:1!important;animation:none!important}' });

  console.log('A — la règle');
  const A = await p.evaluate(() => { const N = window.__nomAVerifier; if (!N) return null;
    return { s: N('sugillan0806', 'sugillan0806@ex.fr'), g: N('Guillaume', 'g@ex.fr'), gm: N('Guillaume Martin', 'g@ex.fr'), v: N('', 'a@b.fr'),
      c: N('Client', ''), loc: N('jdupont', 'jdupont@ex.fr'), mel: N('jean@ex.fr', ''), mh: N('Marie-Hélène', 'm@ex.fr'), ap: N('Ève d’Orléans', 'e@ex.fr') }; });
  ok(!!A && A.s === 'pseudo' && A.v === 'pseudo' && A.c === 'pseudo' && A.loc === 'pseudo' && A.mel === 'pseudo', 'identifiant, vide, « Client », début de l’e-mail, adresse : « pseudo » (' + JSON.stringify(A) + ')');
  ok(!!A && A.g === 'incomplet' && A.mh === 'incomplet', 'un seul mot (« Guillaume », « Marie-Hélène ») : « incomplet »');
  ok(!!A && A.gm === '' && A.ap === '', 'contrôle : « Guillaume Martin », « Ève d’Orléans » : rien à dire');

  const fiche = (c) => p.evaluate((c) => {
    window.__setFB({ auth: { currentUser: { uid: 'a', email: 'contact@ti-services.fr' } }, db: {},
      f: { doc: () => ({}), setDoc: () => Promise.resolve(), getDoc: () => Promise.resolve({ exists: () => false, data: () => ({}) }) },
      fn: { httpsCallable: () => () => new Promise(() => {}) }, functions: {} });
    document.body.classList.add('standalone'); const sp = document.getElementById('splash'); if (sp) sp.style.display = 'none';
    const S = window.__S; S.lang = 'fr'; S.onboarded = true; S.guest = false; S.demoMode = false; S.persona = 'admin';
    S.account = { name: 'Admin', email: 'contact@ti-services.fr', uid: 'a', role: 'admin' }; S.mission = null;
    S.adminArtisans = []; S.adminArtsLoaded = true; S.adminClisLoaded = true; S.adminReqs = []; S.adminReqsLus = true;
    S.adminClients = [Object.assign({ real: true, role: 'client', status: 'valide', zone: 'Gustavia', card: 'Carte enregistrée', carteEtat: 'mandat', bookings: 0, history: [], addresses: [], push: 1, acceptedTerms: true }, c)];
    S._clientsBase = null; S.admin = { view: 'cli', sel: c.id }; window.__render();
    const v = document.getElementById('view'); const ban = v.querySelector('[data-nom-a-completer]'); const ct = v.querySelector('[data-cli-contact]');
    const r1 = { ban: ban ? ban.textContent.replace(/\s+/g, ' ').trim() : '', type: ban ? ban.dataset.nomACompleter : '', contact: ct ? ct.textContent.trim() : '' };
    S.admin = { view: 'home' }; S._fold = { 'a-clis': true }; window.__render();
    const l = document.querySelector('[data-adm="cli:' + c.id + '"]'); r1.liste = l ? l.textContent.replace(/\s+/g, ' ').trim() : '';
    return r1; }, c);

  console.log('B — la fiche « sugillan0806 »');
  const B = await fiche({ id: 'u1', uid: 'u1', name: 'sugillan0806', email: 'sugillan0806@exemple.fr', phone: '' });
  ok(B.type === 'pseudo' && /Nom à compléter : ressemble à un identifiant, pas à un nom\. Ses factures portent ce nom\./.test(B.ban), 'bandeau « Nom à compléter » (« ' + B.ban + ' »)');
  ok(/sugillan0806@exemple\.fr · pas de téléphone/.test(B.contact), 'e-mail en tête de fiche, et l’absence de téléphone dite (« ' + B.contact + ' »)');
  console.log('C — contrôle : un nom complet');
  const C = await fiche({ id: 'u2', uid: 'u2', name: 'Cécile Exemple', email: 'cecile@exemple.fr', phone: '+590 690 11 22 33' });
  ok(C.type === '' && !C.ban && /cecile@exemple\.fr · \+590 690 11 22 33/.test(C.contact), 'aucun bandeau ; e-mail et téléphone en tête');
  console.log('D — la liste');
  ok(/nom à compléter/.test(B.liste) && !/nom à compléter/.test(C.liste), 'la liste marque « sugillan0806 », pas Cécile (« ' + B.liste + ' »)');
  ok(!errs.length, 'aucune erreur JS' + (errs.length ? ' : ' + errs.slice(0, 2).join(' | ') : ''));
  await b.close();
  console.log(f ? f + ' ÉCHEC(S)' : 'TOUT EST VERT');
  process.exit(f ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
