/* UNE LECTURE RATÉE NE RÉÉCRIT PLUS UNE FICHE (l'éditeur, 21/12/2026). Relevé en
   production : Guillaume s'inscrit à 05:22 (nom « Guillaume », conditions acceptées),
   commande, puis à 17:52 une lecture de sa fiche échoue ; l'app la croit absente et la
   « répare » : nom remplacé par « sugillan0806 » (début de l'e-mail), date d'inscription
   perdue (profilRepare: vrai).
   A. lecture en échec (réseau) : aucune écriture, retour à l'écran de connexion ;
   B. contrôle : fiche réellement absente → elle est créée, une fois ;
   C. ficheSiAbsente : une fiche qui existe n'est jamais touchée (transaction, et repli) ;
   D. la règle « fiche réécrite » : le cas de Guillaume oui, la course de l'inscription non ;
   E. la console le dit, avec la vraie date d'inscription. */
const fs = require('fs'), path = require('path');
const { chromium } = require('playwright-core');
const RACINE = path.resolve(__dirname, '..', '..');
let f = 0; const ok = (c, l) => { if (c) console.log('  ✓ ' + l); else { f++; console.log('  ✗ ÉCHEC : ' + l); } };
(async () => {
  const o = { headless: true }; if (fs.existsSync('/opt/pw-browsers/chromium')) o.executablePath = '/opt/pw-browsers/chromium';
  const b = await chromium.launch(o);
  const page = async () => { const p = await (await b.newContext({ viewport: { width: 390, height: 1400 }, serviceWorkers: 'block' })).newPage();
    p.__errs = []; p.on('pageerror', (e) => p.__errs.push(e.message));
    await p.route('**/*', (r) => /gstatic|googleapis|firebase|cloudfunctions|google\.com/.test(r.request().url()) ? r.abort() : r.continue());
    await p.goto('file://' + path.join(RACINE, 'tests', 'harn', 'app.html'));
    await p.waitForFunction(() => window.__S && window.__render && window.__session && window.__setFB);
    await p.addStyleTag({ content: '.stage{display:block!important}.pad{opacity:1!important;animation:none!important}' }); return p; };

  const ouverture = (p, mode) => p.evaluate(async (mode) => {
    window.__ecrits = [];
    const cu = { uid: 'g1', email: 'sugillan0806@gmail.com', displayName: null, providerData: [{ providerId: 'password' }] };
    const vide = { exists: () => false, data: () => null };
    window.__setFB({ auth: { currentUser: cu }, a: {}, db: {},
      f: { getDoc: (r) => { if (/^users\//.test(r.path)) { window.__lectures = (window.__lectures || 0) + 1;
          if (mode === 'panne') return Promise.reject({ code: 'unavailable', message: 'client offline' });
          if (mode === 'trou' && window.__lectures < 3) return Promise.reject({ code: 'unavailable', message: 'client offline' });
          if (mode === 'trou') return Promise.resolve({ exists: () => true, data: () => ({ name: 'Guillaume', email: 'sugillan0806@gmail.com', role: 'client', zone: 'Gustavia' }) });
          return Promise.resolve(vide); } return Promise.resolve(vide); },
        doc: (_, c, id) => ({ path: c + '/' + id }), setDoc: (r, d) => { window.__ecrits.push({ r: r.path, d }); return Promise.resolve(); },
        updateDoc: (r, d) => { window.__ecrits.push({ r: r.path, d }); return Promise.resolve(); }, onSnapshot: () => function () {},
        runTransaction: async (_db, fn) => fn({ get: () => Promise.resolve(vide), set: (r, d) => window.__ecrits.push({ r: r.path, d, tx: true }) }),
        collection: () => ({}), query: () => ({}), where: () => ({}), serverTimestamp: () => 0, arrayUnion: () => ({}), arrayRemove: () => ({}) },
      fn: { httpsCallable: () => () => Promise.resolve({ data: {} }) }, functions: {} });
    try { localStorage.removeItem('tiSignupIntent'); } catch (_) {}
    window.__lectures = 0;
    const S = window.__S; S.lang = 'fr'; S.onboarded = false; S.persona = 'client'; S.account = null; S.clientForm = null;
    await window.__session(cu); await new Promise((r) => setTimeout(r, 50));
    return { ecrits: window.__ecrits.filter((e) => /^users\//.test(e.r)), vue: S.authView, onb: S.onboarded, lectures: window.__lectures,
      nom: S.account && S.account.name, toast: (document.getElementById('toast') || {}).textContent || '' }; }, mode);

  console.log('A — lecture en échec');
  const p = await page();
  const A = await ouverture(p, 'panne');
  ok(A.ecrits.length === 0, 'aucune écriture sur la fiche (' + JSON.stringify(A.ecrits.map((e) => Object.keys(e.d))) + ')');
  ok(A.vue === 'login' && A.onb === false, 'retour à l’écran de connexion (' + A.vue + ')');
  ok(A.lectures === 3 && /Pas de connexion, réessayez dans un instant/.test(A.toast), 'après trois essais, et il le dit (' + A.lectures + ' lectures, « ' + A.toast + ' »)');
  console.log('A bis — un trou de réseau de deux lectures');
  const A2 = await ouverture(p, 'trou');
  ok(A2.lectures === 3 && A2.nom === 'Guillaume' && A2.ecrits.filter((e) => e.d && e.d.profilRepare).length === 0 && A2.vue !== 'login',
    'le troisième essai lit la fiche : le compte s’ouvre sous « Guillaume », rien n’est réparé (' + JSON.stringify({ l: A2.lectures, n: A2.nom, v: A2.vue }) + ')');
  console.log('B — contrôle : fiche réellement absente');
  const B = await ouverture(p, 'absente');
  const cree = B.ecrits.find((e) => e.d && e.d.profilRepare === true);
  ok(!!cree && B.ecrits.filter((e) => e.d && e.d.profilRepare).length === 1, 'elle est créée, une fois (' + B.ecrits.length + ' écriture(s))');

  console.log('C — ficheSiAbsente ne touche pas une fiche qui existe');
  const C = await p.evaluate(async () => { const F = window.__ficheSiAbsente; if (!F) return null;
    const ecr = []; const existe = { exists: () => true, data: () => ({ name: 'Guillaume' }) };
    const base = { doc: () => ({}), getDoc: () => Promise.resolve(existe), setDoc: (r, d) => { ecr.push(d); return Promise.resolve(); } };
    window.__setFB({ db: {}, f: Object.assign({ runTransaction: async (_db, fn) => fn({ get: () => Promise.resolve(existe), set: (r, d) => ecr.push(d) }) }, base) });
    const t = await F({ path: 'users/g1' }, { name: 'sugillan0806' });
    window.__setFB({ db: {}, f: base });
    const r = await F({ path: 'users/g1' }, { name: 'sugillan0806' });
    return { t, r, ecr: ecr.length }; });
  ok(!!C && C.t === false && C.r === false && C.ecr === 0, 'transaction et repli : rien d’écrit (' + JSON.stringify(C) + ')');

  console.log('D — la règle « fiche réécrite »');
  const D = await p.evaluate(() => { const R = window.__ficheReecrite; if (!R) return null; const t = Date.parse('2026-12-21T04:22:14Z');
    return { guillaume: R({ profilRepare: true, acceptedTerms: true, termsVia: '', termsAt: t, profilRepareAt: t + 12.5 * 3600000 }),
      course: R({ profilRepare: true, acceptedTerms: true, termsVia: '', termsAt: t, profilRepareAt: t + 5000 }),
      google: R({ profilRepare: true, acceptedTerms: true, termsVia: 'google', termsAt: t, profilRepareAt: t + 12 * 3600000 }),
      sans: R({ profilRepare: true, acceptedTerms: false, termsAt: 0, profilRepareAt: t }) }; });
  ok(!!D && D.guillaume > 0, 'Guillaume (conditions à 05:22, réparation à 17:52) : réécrite');
  ok(!!D && D.course === 0 && D.google === 0 && D.sans === 0, 'contrôles : course de l’inscription, Google, sans conditions → non (' + JSON.stringify(D) + ')');

  console.log('E — la console');
  const E = await p.evaluate(() => {
    window.__setFB({ auth: { currentUser: { uid: 'a', email: 'contact@ti-services.fr' } }, db: {},
      f: { doc: () => ({}), setDoc: () => Promise.resolve(), getDoc: () => Promise.resolve({ exists: () => false, data: () => ({}) }) },
      fn: { httpsCallable: () => () => new Promise(() => {}) }, functions: {} });
    document.body.classList.add('standalone'); const sp = document.getElementById('splash'); if (sp) sp.style.display = 'none';
    const S = window.__S; S.lang = 'fr'; S.onboarded = true; S.guest = false; S.demoMode = false; S.persona = 'admin'; S.authView = null;
    S.account = { name: 'Admin', email: 'contact@ti-services.fr', uid: 'a', role: 'admin' }; S.mission = null;
    S.adminArtisans = []; S.adminArtsLoaded = true; S.adminClisLoaded = true; S.adminReqs = []; S.adminReqsLus = true; S._clientsBase = null;
    const t = Date.parse('2026-12-21T04:22:14Z');
    S.adminClients = [{ id: 'g1', uid: 'g1', real: true, role: 'client', status: 'valide', name: 'sugillan0806', email: 'sugillan0806@gmail.com', zone: 'Gustavia',
      card: 'Carte enregistrée', carteEtat: 'mandat', bookings: 0, history: [], addresses: [], push: 1, acceptedTerms: true, termsVersion: '1.5', termsVia: '',
      termsAt: t, profilRepare: true, profilRepareAt: t + 12.5 * 3600000, createdAt: t + 12.5 * 3600000 }];
    S.admin = { view: 'cli', sel: 'g1' }; window.__render();
    const v = document.getElementById('view'); const ban = v.querySelector('[data-fiche-reecrite]');
    const r = { ban: ban ? ban.textContent.replace(/\s+/g, ' ').trim() : '', double: !!v.querySelector('[data-nom-a-completer]') };
    S.admin = { view: 'home' }; S._fold = { 'a-clis': true }; window.__render();
    const l = document.querySelector('[data-adm="cli:g1"]'); r.liste = l ? l.textContent.replace(/\s+/g, ' ').trim() : ''; return r; });
  ok(/Fiche réécrite par erreur le 21\/12\/2026/.test(E.ban) && /Inscrit en réalité le 21\/12\/2026/.test(E.ban), 'bandeau « Fiche réécrite par erreur » (« ' + E.ban + ' »)');
  ok(!E.double, 'un seul bandeau : « Nom à compléter » ne le répète pas');
  ok(/fiche réécrite/.test(E.liste), 'la liste le marque (« ' + E.liste + ' »)');
  ok(!p.__errs.length, 'aucune erreur JS' + (p.__errs.length ? ' : ' + p.__errs.slice(0, 2).join(' | ') : ''));
  await b.close();
  console.log(f ? f + ' ÉCHEC(S)' : 'TOUT EST VERT');
  process.exit(f ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
