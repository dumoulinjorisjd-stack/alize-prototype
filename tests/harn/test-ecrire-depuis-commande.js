/* ÉCRIRE DEPUIS LA COMMANDE (l'éditeur, 23/12/2026 : « commande en cours, je n'ai pas un
   bouton direct pour la messagerie, que ce soit pour le client ou le prestataire. Je dois
   aller rechercher sa fiche »).
   A. une commande en cours offre « Écrire à <client> » et « Écrire à <prestataire> » ;
   B. le bouton ouvre le fil de CETTE commande, du bon côté, même s'il est encore vide ;
   C. la discussion client ↔ prestataire s'ouvre quand elle existe ;
   D. sans prestataire, pas de bouton pour lui. */
const fs = require('fs'), path = require('path');
const { chromium } = require('playwright-core');
const RACINE = path.resolve(__dirname, '..', '..');
const SP = process.env.CAPTURES || '';
let f = 0; const ok = (c, l) => { if (c) console.log('  ✓ ' + l); else { f++; console.log('  ✗ ÉCHEC : ' + l); } };
(async () => {
  const o = { headless: true }; if (fs.existsSync('/opt/pw-browsers/chromium')) o.executablePath = '/opt/pw-browsers/chromium';
  const b = await chromium.launch(o);
  const p = await (await b.newContext({ viewport: { width: 393, height: 900 }, deviceScaleFactor: SP ? 2 : 1, serviceWorkers: 'block' })).newPage();
  const errs = []; p.on('pageerror', (e) => errs.push(e.message));
  await p.route('**/*', (r) => /gstatic|googleapis|firebase|cloudfunctions|google\.com/.test(r.request().url()) ? r.abort() : r.continue());
  await p.goto('file://' + path.join(RACINE, 'tests', 'harn', 'app.html'));
  await p.waitForFunction(() => window.__S && window.__render && window.__setFB);
  const ecran = (reqs, fils) => p.evaluate(({ reqs, fils }) => {
    window.__setFB({ auth: { currentUser: { uid: 'a', email: 'contact@ti-services.fr' } }, db: {},
      f: { doc: () => ({}), onSnapshot: () => function () {}, setDoc: () => Promise.resolve(), updateDoc: () => Promise.resolve(), getDoc: () => Promise.resolve({ exists: () => false, data: () => ({}) }) },
      fn: { httpsCallable: () => () => new Promise(() => {}) }, functions: {} });
    document.body.classList.add('standalone'); const sp = document.getElementById('splash'); if (sp) sp.style.display = 'none';
    const S = window.__S; S.lang = 'fr'; S.onboarded = true; S.guest = false; S.demoMode = false; S.persona = 'admin';
    S.account = { name: 'Admin', email: 'contact@ti-services.fr', uid: 'a', role: 'admin' }; S.mission = null; S.draft = null;
    S.support = false; S.supportSide = null; S.adminSupervise = false; S.generalSupport = false;
    S.adminBookings = []; S.adminArtsLoaded = true; S.adminArtisans = [];
    S.adminReqs = reqs; S.adminReqsLus = true; S.adminThreads = Object.values(fils).filter((t) => t.chat.length || t.support.client.length || t.support.pro.length);
    S.adminFilsTous = fils;
    S.admin = { view: 'home' }; S._nonPrev = {}; S._fold = { 'a-bookings': true, 'cmd-ouvre-r1': true, 'cmd-ouvre-r2': true }; window.__render();
    const v = document.getElementById('view');
    const bout = (id) => [...v.querySelectorAll('[data-adm^="sup:' + id + ':"],[data-adm="supervise:' + id + '"]')].map((x) => x.textContent.replace(/\s+/g, ' ').trim());
    return { r1: bout('r1'), r2: bout('r2') };
  }, { reqs, fils });
  const cmd = { id: 'r1', status: 'working', uid: 'g', at: Date.now() - 54000000, svc: 'menage', svcName: 'Ménage', when: 'mer. 23 déc.', slot: '14:30',
    zone: 'Toiny', total: 84, unit: 'h', duration: 3, client: 'Guillaume', provider: 'Lydie Antoine', providerUid: 'l', boostEur: 0 };
  const sansPro = { id: 'r2', status: 'pending', uid: 'c', at: Date.now() - 3600000, svc: 'jardin', svcName: 'Jardinage', when: 'Demain', slot: '09:00',
    zone: 'Lorient', total: 40, unit: 'h', duration: 1, client: 'Cécile', provider: '', providerUid: '', boostEur: 0 };
  const fil = (id, chat) => ({ reqId: id, clientName: id === 'r1' ? 'Guillaume' : 'Cécile', providerName: id === 'r1' ? 'Lydie Antoine' : '', providerUid: id === 'r1' ? 'l' : '',
    svcName: 'Ménage', when: 'mer. 23 déc.', slot: '14:30', status: 'working', chat, support: { client: [], pro: [] }, provider: id === 'r1' ? { nm: 'Lydie Antoine', ini: 'LA' } : null, ts: 0 });
  const fils = { r1: fil('r1', [{ from: 'client', text: 'Bonjour', at: Date.now() - 7200000 }]), r2: fil('r2', []) };

  console.log('A — les boutons sur la commande');
  const A = await ecran([cmd, sansPro], fils);
  ok(A.r1.some((t) => /Écrire à Guillaume/.test(t)), 'Écrire à Guillaume (' + A.r1.join(' | ') + ')');
  ok(A.r1.some((t) => /Écrire à Lydie Antoine/.test(t)), 'Écrire à Lydie Antoine');
  ok(A.r1.some((t) => /Leur discussion/.test(t)), 'Leur discussion, puisqu’ils se sont écrit');
  if (SP) { await p.evaluate(() => { const c = document.querySelector('[data-adm="sup:r1:pro"]'); c.closest('.cmd-carte').scrollIntoView({ block: 'end' }); }); await p.waitForTimeout(700); await p.screenshot({ path: SP + '/console-commande.png' }); }

  console.log('B — le fil de cette commande, côté prestataire, encore vide');
  const B = await p.evaluate(() => { document.querySelector('[data-adm="sup:r1:pro"]').click();
    const S = window.__S; return { support: S.support, cote: S.supportSide, req: S.mission && S.mission.reqId, saisie: !!document.getElementById('supportInput') }; });
  ok(B.support === true && B.cote === 'pro' && B.req === 'r1', 'le fil support de r1 s’ouvre côté prestataire (' + JSON.stringify(B) + ')');
  ok(B.saisie, 'avec la zone pour écrire le premier message');
  if (SP) { await p.waitForTimeout(900); await p.screenshot({ path: SP + '/console-ecrire-pro.png' }); }

  console.log('C — leur discussion');
  await ecran([cmd, sansPro], fils);
  const C = await p.evaluate(() => { document.querySelector('[data-adm="supervise:r1"]').click(); return { sup: window.__S.adminSupervise, req: window.__S.mission && window.__S.mission.reqId }; });
  ok(C.sup === true && C.req === 'r1', 'la supervision de r1 s’ouvre');

  console.log('D — sans prestataire');
  ok(A.r2.length === 1 && /Écrire à Cécile/.test(A.r2[0]), 'seulement « Écrire à Cécile » (' + A.r2.join(' | ') + ')');
  ok(!errs.length, 'aucune erreur JS' + (errs.length ? ' : ' + errs[0] : ''));
  await b.close();
  console.log(f ? f + ' ÉCHEC(S)' : 'TOUT EST VERT');
  process.exit(f ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
