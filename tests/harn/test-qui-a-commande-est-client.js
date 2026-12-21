/* QUI A COMMANDÉ EST UN CLIENT (l'éditeur, 21/12/2026 : « je vois Guillaume qui a passé
   la commande, mais dans les clients je ne trouve pas de Guillaume »).
   A. la règle : un compte prestataire sans trace d'achat rejoint « Fiches clients » dès
      qu'il a une commande, et seulement alors ;
   B. la liste réelle, bâtie depuis les comptes, se refait quand les commandes changent ;
      son étiquette dit « Prestataire », pas « Devenu prestataire » ;
   C. la carte de commande ouvre la fiche de qui a commandé ;
   D. un compte sans fiche : on le dit. */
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
  const A = await p.evaluate(() => { const C = window.__clients; if (!C) return null;
    return C.parc([{ uid: 'c1', createdAt: 1 }], [{ uid: 'g', createdAt: 2 }, { uid: 'x', createdAt: 3 }], [{ uid: 'g' }, { uid: 'c1' }]).map((c) => c.uid); });
  ok(!!A && A.join() === 'g,c1', 'Guillaume (a commandé) rejoint la liste, l’autre prestataire non (' + JSON.stringify(A) + ')');

  const ecran = (reqs, fold) => p.evaluate(({ reqs, fold }) => {
    window.__setFB({ auth: { currentUser: { uid: 'a', email: 'contact@ti-services.fr' } }, db: {},
      f: { doc: () => ({}), setDoc: () => Promise.resolve(), getDoc: () => Promise.resolve({ exists: () => false, data: () => ({}) }) },
      fn: { httpsCallable: () => () => new Promise(() => {}) }, functions: {} });
    document.body.classList.add('standalone'); const sp = document.getElementById('splash'); if (sp) sp.style.display = 'none';
    const S = window.__S; S.lang = 'fr'; S.onboarded = true; S.guest = false; S.demoMode = false; S.persona = 'admin';
    S.account = { name: 'Admin', email: 'contact@ti-services.fr', uid: 'a', role: 'admin' }; S.mission = null; S.draft = null;
    S.adminBookings = []; S.adminArtsLoaded = true;
    S.adminArtisans = [{ id: 'g', uid: 'g', name: 'Guillaume Exemple', status: 'valide', cats: ['menage'], history: [] }];
    const comptes = [
      { id: 'g', d: { name: 'Guillaume Exemple', email: 'g@ex.fr', role: 'artisan' } },
      { id: 'x', d: { name: 'Xavier Sanscommande', email: 'x@ex.fr', role: 'artisan' } },
      { id: 'm', d: { name: 'Marie Cliente', email: 'm@ex.fr', role: 'client' } }];
    S.adminReqs = reqs; S.adminReqsLus = true;
    window.__buildClients({ forEach: (fn) => comptes.forEach((c) => fn({ id: c.id, data: () => c.d })) });
    S.admin = { view: 'home' }; S._nonPrev = {}; S._fold = fold; window.__render();
    const v = document.getElementById('view');
    const noms = [...v.querySelectorAll('[data-adm^="cli:"]')].map((x) => x.textContent.replace(/\s+/g, ' ').trim());
    return { noms, uids: (S.adminClients || []).map((c) => c.uid) };
  }, { reqs, fold });
  const cmd = { id: 'r1', status: 'working', uid: 'g', at: Date.now() - 54000000, svc: 'menage', svcName: 'Ménage', when: 'mer. 23 déc.', slot: '14:30',
    zone: 'Toiny', total: 84, unit: 'h', duration: 3, client: 'Guillaume', provider: 'Lydie Antoine', providerUid: 'l', boostEur: 0, directed: false };

  console.log('B — « Fiches clients »');
  const B = await ecran([cmd], { 'a-clis': true });
  const g = B.noms.find((n) => /Guillaume Exemple/.test(n)) || '';
  ok(!!g, 'Guillaume Exemple est dans « Fiches clients » (' + B.noms.join(' | ') + ')');
  ok(/Prestataire/.test(g) && !/Devenu prestataire/.test(g), 'étiqueté « Prestataire » (« ' + g + ' »)');
  ok(!B.noms.some((n) => /Xavier/.test(n)) && B.noms.some((n) => /Marie Cliente/.test(n)), 'contrôle : Xavier (aucune commande) absent, Marie (cliente) présente');
  const B2 = await ecran([], { 'a-clis': true });
  ok(!B2.uids.includes('g') && B2.uids.includes('m'), 'sans commande, Guillaume n’y est plus : la liste suit les commandes (' + B2.uids.join(',') + ')');

  console.log('C — de la commande à la fiche');
  await ecran([cmd], { 'a-bookings': true, 'cmd-ouvre-r1': true });
  const C = await p.evaluate(async () => { const bt = document.querySelector('[data-adm="cmd-fiche:r1"]'); if (!bt) return null;
    const lib = bt.textContent.replace(/\s+/g, ' ').trim(); bt.click(); await new Promise((r) => setTimeout(r, 60));
    const S = window.__S; return { lib, vue: S.admin.view, sel: S.admin.sel, txt: document.getElementById('view').textContent.replace(/\s+/g, ' ') }; });
  ok(!!C && /Fiche de Guillaume/.test(C.lib), 'la carte porte « Fiche de Guillaume › » (' + (C && C.lib) + ')');
  ok(!!C && C.vue === 'cli' && C.sel === 'g' && /Guillaume Exemple/.test(C.txt), 'un toucher ouvre SA fiche (' + (C && C.vue + '/' + C.sel) + ')');

  console.log('D — un compte sans fiche');
  await ecran([Object.assign({}, cmd, { id: 'r9', uid: 'inconnu' })], { 'a-bookings': true, 'cmd-ouvre-r9': true });
  const D = await p.evaluate(async () => { const bt = document.querySelector('[data-adm="cmd-fiche:r9"]'); if (!bt) return null;
    bt.click(); await new Promise((r) => setTimeout(r, 60)); return { vue: window.__S.admin.view, toast: document.getElementById('toast').textContent }; });
  ok(!!D && D.vue === 'home' && /pas de fiche dans la console/.test(D.toast), 'on le dit, on n’ouvre rien (« ' + (D && D.toast) + ' »)');
  ok(!errs.length, 'aucune erreur JS' + (errs.length ? ' : ' + errs.slice(0, 2).join(' | ') : ''));
  await b.close();
  console.log(f ? f + ' ÉCHEC(S)' : 'TOUT EST VERT');
  process.exit(f ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
