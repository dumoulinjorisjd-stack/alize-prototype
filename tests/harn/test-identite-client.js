/* L'IDENTITÉ DU CLIENT (l'éditeur, 21-22/12/2026) : « les fiches doivent être complètes
   de toutes les informations qu'il rentre », prénom et nom obligatoires, téléphone
   demandé à la première commande (Google ne le donne pas), modifiables dans le profil,
   l'ancien pseudo gardé.
   A. les règles ; B. l'inscription par e-mail en deux champs ; C. la première commande :
   la feuille, puis la commande repart ; D. contrôle : compte complet, pas de feuille ;
   E. le profil en deux champs ; F. la fiche de la console ; G. la feuille en anglais. */
const fs = require('fs'), path = require('path');
const { chromium } = require('playwright-core');
const RACINE = path.resolve(__dirname, '..', '..');
let f = 0; const ok = (c, l) => { if (c) console.log('  ✓ ' + l); else { f++; console.log('  ✗ ÉCHEC : ' + l); } };
(async () => {
  const o = { headless: true }; if (fs.existsSync('/opt/pw-browsers/chromium')) o.executablePath = '/opt/pw-browsers/chromium';
  const b = await chromium.launch(o);
  const p = await (await b.newContext({ viewport: { width: 390, height: 1400 }, serviceWorkers: 'block' })).newPage();
  const errs = []; p.on('pageerror', (e) => errs.push(e.message));
  await p.route('**/*', (r) => /gstatic|googleapis|firebase|cloudfunctions|google\.com/.test(r.request().url()) ? r.abort() : r.continue());
  await p.goto('file://' + path.join(RACINE, 'tests', 'harn', 'app.html'));
  await p.waitForFunction(() => window.__S && window.__render && window.__setFB);
  await p.addStyleTag({ content: '.stage{display:block!important}.pad{opacity:1!important;animation:none!important}' });
  const FBMOCK = `window.__ecrits = []; window.__auto = 0; window.__setFB({ auth: { currentUser: { uid: 'g1', email: 'sugillan0806@gmail.com' } }, db: {},
    a: { createUserWithEmailAndPassword: () => Promise.resolve({ user: { uid: 'n1' } }) },
    f: { doc: (a, c, id, x, y) => (a && a.path && !c) ? ({ path: a.path + '/auto' + (++window.__auto) }) : ({ path: [c, id, x, y].filter(Boolean).join('/') }), collection: (_, c) => ({ path: c }),
      setDoc: (r, d) => { window.__ecrits.push({ r: r.path, d: JSON.parse(JSON.stringify(d || {})) }); return Promise.resolve(); },
      updateDoc: () => Promise.resolve(), getDoc: () => Promise.resolve({ exists: () => false, data: () => ({}) }), serverTimestamp: () => 0,
      onSnapshot: () => function () {}, query: () => ({}), where: () => ({}), arrayUnion: () => ({}), arrayRemove: () => ({}) },
    fn: { httpsCallable: () => () => new Promise(() => {}) }, functions: {} });`;

  console.log('A — les règles');
  const A = await p.evaluate(() => { const I = window.__identite; if (!I) return null; try {
    return { s: I.champ('sugillan0806', 'sugillan0806@gmail.com'), g: I.champ('Guillaume', 'x@y.fr'), v: I.champ('', ''), un: I.champ('G', ''),
      decoupe: I.compte({ name: 'Guillaume Martin' }), pseudo: I.compte({ name: 'sugillan0806', email: 'sugillan0806@gmail.com' }),
      manqueTel: I.manque({ prenom: 'Guillaume', nom: 'Martin', phone: '' }), complet: I.manque({ prenom: 'Guillaume', nom: 'Martin', phone: '+590 690 12 34 56' }),
      garde: I.pseudo('sugillan0806', 'sugillan0806@gmail.com', ''), pasGarde: I.pseudo('Guillaume', 'x@y.fr', ''),
      prenomEmail: I.champ('Guillaume', 'guillaume@gmail.com') }; } catch (e) { return null; } });
  ok(!!A && A.s === 'pseudo' && A.g === '' && A.v === 'vide' && A.un === 'pseudo', 'pseudo refusé, prénom accepté, vide et une lettre refusés');
  ok(!!A && A.decoupe.prenom === 'Guillaume' && A.decoupe.nom === 'Martin' && A.pseudo.prenom === '' && A.pseudo.nom === '', 'un nom complet se propose découpé ; un pseudo ne se découpe pas');
  ok(!!A && A.manqueTel === true && A.complet === false, 'sans téléphone il manque quelque chose ; complet, rien');
  ok(!!A && A.garde === 'sugillan0806' && A.pasGarde === '', 'le pseudo est gardé, un vrai nom n’est pas pris pour un pseudo');
  ok(!!A && A.prenomEmail === '', '« Guillaume » avec guillaume@gmail.com reste un vrai prénom (relevé par la suite)');

  console.log('B — l’inscription par e-mail');
  const B = await p.evaluate(async (FBMOCK) => { eval(FBMOCK);
    document.body.classList.add('standalone'); try { localStorage.setItem('ti_installee', '1'); } catch (_) {}
    const sp = document.getElementById('splash'); if (sp) sp.style.display = 'none';
    const S = window.__S; S.lang = 'fr'; S.onboarded = false; S.guest = false; S.demoMode = false; S.persona = 'client'; S.account = null; S.authView = 'signup'; S.onbStep = 1;
    S.clientForm = { prenom: '', nom: '', name: '', email: 'g@exemple.fr', zone: 'Gustavia', password: 'abcdef', password2: 'abcdef', photo: '', terms: true }; window.__render();
    const tape = (k, v) => { const el = document.querySelector('[data-cf="' + k + '"]'); if (!el) return; el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); };
    const champs = !!document.querySelector('[data-cf="prenom"]') && !!document.querySelector('[data-cf="nom"]') && !document.querySelector('[data-cf="name"]');
    if (!champs) return { champs, err: '', bloque: false, libre: false, fiche: null };
    tape('prenom', 'sugillan0806'); tape('nom', 'Martin');
    const err = (document.querySelector('[data-cf-err]') || {}).textContent || ''; const bloque = document.querySelector('[data-act="finish-onboard"]').disabled;
    tape('prenom', 'Guillaume');
    const libre = !document.querySelector('[data-act="finish-onboard"]').disabled;
    document.querySelector('[data-act="finish-onboard"]').click(); await new Promise((r) => setTimeout(r, 150));
    const fiche = (window.__ecrits.find((e) => e.r === 'users/n1') || {}).d || null;
    return { champs, err, bloque, libre, fiche }; }, FBMOCK);
  ok(B.champs, 'deux champs, « Prénom » et « Nom »');
  ok(/Indiquez votre vrai prénom/.test(B.err) && B.bloque, '« sugillan0806 » refusé, bouton bloqué (« ' + B.err + ' »)');
  ok(B.libre && !!B.fiche && B.fiche.prenom === 'Guillaume' && B.fiche.nom === 'Martin' && B.fiche.name === 'Guillaume Martin', 'la fiche créée porte prénom, nom et nom complet (' + JSON.stringify(B.fiche && { p: B.fiche.prenom, n: B.fiche.nom, nm: B.fiche.name }) + ')');

  const commande = (compte, lang) => p.evaluate(async ({ FBMOCK, compte, lang }) => { eval(FBMOCK);
    const old = document.getElementById('identsheet'); if (old) old.remove();
    const S = window.__S; S.lang = lang || 'fr'; S.onboarded = true; S.guest = false; S.demoMode = false; S.persona = 'client'; S.authView = null; S.identSheet = null;
    S.account = Object.assign({ uid: 'g1', email: 'sugillan0806@gmail.com', role: 'client', zone: 'Gustavia' }, compte);
    S.missions = []; S.mission = null; S._placing = 0; const d = window.__newMission('menage'); d.address = 'Villa test'; d.zone = 'Toiny'; S.draft = d; S.payStep = true;
    window.__render(); window.__placer(); await new Promise((r) => setTimeout(r, 80));
    const sh = document.getElementById('identsheet');
    return { feuille: !!sh, titre: sh ? (sh.querySelector('.h-hello') || {}).textContent : '', prenom: sh ? sh.querySelector('[data-idf="prenom"]').value : '',
      nom: sh ? sh.querySelector('[data-idf="nom"]').value : '', demandes: window.__ecrits.filter((e) => /^requests\/[^/]+$/.test(e.r)).length }; }, { FBMOCK, compte, lang });

  console.log('C — la première commande');
  const C1 = await commande({ name: 'sugillan0806', phone: '' });
  ok(C1.feuille && C1.titre === 'Vos coordonnées' && C1.prenom === '' && C1.nom === '' && C1.demandes === 0, 'pseudo sans téléphone : la feuille s’ouvre, vide, rien n’est commandé (' + JSON.stringify(C1) + ')');
  const C2 = await p.evaluate(async () => {
    const sh = document.getElementById('identsheet'); if (!sh) return { err1: '', u: null, ferme: false, clientName: null, compte: '' }; const tape = (sel, v) => { const el = sh.querySelector(sel); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); };
    tape('[data-idf="prenom"]', 'Guillaume'); tape('[data-idf="nom"]', 'Martin');
    sh.querySelector('[data-act="idf-save"]').click(); await new Promise((r) => setTimeout(r, 80));
    const err1 = (document.querySelector('[data-idf-err]') || {}).textContent || '';
    tape('[data-phonenum="idf"]', '690 12 34 56');
    document.querySelector('#identsheet [data-act="idf-save"]').click(); await new Promise((r) => setTimeout(r, 200));
    const u = window.__ecrits.filter((e) => e.r === 'users/g1').map((e) => e.d).pop() || null;
    const rq = window.__ecrits.find((e) => /^requests\/[^/]+$/.test(e.r));
    return { err1, u, ferme: !document.getElementById('identsheet'), clientName: rq ? rq.d.clientName : null, compte: window.__S.account.name }; });
  ok(/numéro de téléphone complet/.test(C2.err1), 'sans téléphone, la feuille le demande (« ' + C2.err1 + ' »)');
  ok(!!C2.u && C2.u.prenom === 'Guillaume' && C2.u.nom === 'Martin' && C2.u.name === 'Guillaume Martin' && /690/.test(C2.u.phone || '') && C2.u.pseudo === 'sugillan0806',
    'enregistré sur la fiche : prénom, nom, téléphone, et l’ancien pseudo (' + JSON.stringify(C2.u) + ')');
  ok(C2.ferme && C2.clientName === 'Guillaume' && C2.compte === 'Guillaume Martin', 'la feuille se ferme et la commande part, au prénom « Guillaume » (' + C2.clientName + ')');

  console.log('D — contrôle : compte complet');
  const D = await commande({ name: 'Cécile Exemple', prenom: 'Cécile', nom: 'Exemple', phone: '+590 690 11 22 33' });
  ok(!D.feuille && D.demandes === 1, 'pas de feuille, la commande part (' + JSON.stringify(D) + ')');

  console.log('E — le profil');
  const E = await p.evaluate(async (FBMOCK) => { eval(FBMOCK); const S = window.__S; S.lang = 'fr';
    S.account = { uid: 'g1', name: 'Guillaume Martin', email: 'g@exemple.fr', zone: 'Gustavia', phone: '+590 690 12 34 56' }; S.profileForm = null; S.draft = null; S.payStep = false;
    document.body.insertAdjacentHTML('beforeend', '<button id="tst-edit" data-act="edit-profile"></button>'); document.getElementById('tst-edit').click(); await new Promise((r) => setTimeout(r, 60));
    const pr = document.querySelector('[data-pf2="prenom"]'), no = document.querySelector('[data-pf2="nom"]');
    const avant = { p: pr && pr.value, n: no && no.value }; if (!no) { document.getElementById('tst-edit').remove(); return { avant, u: null }; }
    no.value = 'Martin-Dupré'; no.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('[data-act="save-profile"]').click(); await new Promise((r) => setTimeout(r, 80));
    const u = window.__ecrits.filter((e) => e.r === 'users/g1' && e.d && 'nom' in e.d).map((e) => e.d).pop() || null; document.getElementById('tst-edit').remove();
    return { avant, u }; }, FBMOCK);
  ok(E.avant.p === 'Guillaume' && E.avant.n === 'Martin', 'deux champs, préremplis depuis « Guillaume Martin »');
  ok(!!E.u && E.u.prenom === 'Guillaume' && E.u.nom === 'Martin-Dupré' && E.u.name === 'Guillaume Martin-Dupré', 'le nom se change et s’enregistre (' + JSON.stringify(E.u && { p: E.u.prenom, n: E.u.nom }) + ')');

  console.log('F — la fiche de la console');
  const F = await p.evaluate(() => {
    window.__setFB({ auth: { currentUser: { uid: 'a', email: 'contact@ti-services.fr' } }, db: {}, f: { doc: () => ({}), setDoc: () => Promise.resolve(), getDoc: () => Promise.resolve({ exists: () => false, data: () => ({}) }) }, fn: { httpsCallable: () => () => new Promise(() => {}) }, functions: {} });
    const S = window.__S; S.persona = 'admin'; S.account = { name: 'Admin', email: 'contact@ti-services.fr', uid: 'a', role: 'admin' }; S.adminArtisans = []; S.adminArtsLoaded = true; S.adminReqs = []; S.adminReqsLus = true;
    window.__buildClients({ forEach: (fn) => fn({ id: 'g1', data: () => ({ name: 'Guillaume Martin', prenom: 'Guillaume', nom: 'Martin', pseudo: 'sugillan0806', email: 'sugillan0806@gmail.com', role: 'client', acceptedTerms: true }) }) });
    S.admin = { view: 'cli', sel: 'g1' }; window.__render(); return document.getElementById('view').textContent.replace(/\s+/g, ' '); });
  if (!/Prénom ?Guillaume/.test(F)) console.log('    (fiche : ' + F.slice(0, 300) + ')');
  ok(/Prénom ?Guillaume/.test(F) && /Nom ?Martin/.test(F) && /Ancien pseudo ?sugillan0806/.test(F) && /Inscription ?par e-mail/.test(F), 'prénom, nom, ancien pseudo et inscription par e-mail');

  console.log('G — la feuille en anglais');
  const G = await commande({ name: 'sugillan0806', phone: '' }, 'en');
  ok(G.titre === 'Your contact details', 'titre traduit (« ' + G.titre + ' »)');
  ok(!errs.length, 'aucune erreur JS' + (errs.length ? ' : ' + errs.slice(0, 2).join(' | ') : ''));
  await b.close();
  console.log(f ? f + ' ÉCHEC(S)' : 'TOUT EST VERT');
  process.exit(f ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
