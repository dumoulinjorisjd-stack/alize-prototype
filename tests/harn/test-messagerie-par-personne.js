/* LA MESSAGERIE PAR PERSONNE (l'éditeur, 29/12/2026 : « quand je clique sur un prestataire
   ou un client, que je vois toutes les conversations avec lui, sinon je dois retrouver
   chaque mission pour laquelle je lui ai envoyé un message ; il faut un fil de
   discussion avec des sous-dossiers ». Et : « quand je passe de la messagerie à l'onglet
   console, ça me laisse sur la messagerie »).
   A. la messagerie liste les personnes, une ligne chacune, « À répondre » en tête ;
   B. une personne ouvre son support général et un sous-dossier par commande ;
   C. un sous-dossier ouvre le fil de cette commande, du bon côté ; « Retour » ramène à la personne ;
   D. la fiche d'un client mène à toutes ses conversations ;
   E. depuis un fil, l'onglet Console quitte la messagerie. */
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
  await p.evaluate(() => {
    window.__setFB({ auth: { currentUser: { uid: 'a', email: 'contact@ti-services.fr' } }, db: {},
      f: { doc: () => ({}), onSnapshot: () => function () {}, setDoc: () => Promise.resolve(), updateDoc: () => Promise.resolve(), getDoc: () => Promise.resolve({ exists: () => false, data: () => ({}) }) },
      fn: { httpsCallable: () => () => new Promise(() => {}) }, functions: {} });
    document.body.classList.add('standalone'); const sp = document.getElementById('splash'); if (sp) sp.style.display = 'none';
    const S = window.__S; S.lang = 'fr'; S.onboarded = true; S.guest = false; S.demoMode = false; S.persona = 'admin';
    S.account = { name: 'Admin', email: 'contact@ti-services.fr', uid: 'a', role: 'admin' }; S.mission = null; S.draft = null;
    S.support = false; S.supportSide = null; S.adminSupervise = false; S.generalSupport = false;
    const h = 3600000, n = Date.now();
    const fil = (id, svc, when, cli, cuid, pro, puid, supC, supP, chat) => ({ reqId: id, clientName: cli, clientUid: cuid, providerName: pro, providerUid: puid,
      svcName: svc, when, slot: '14:30', status: 'working', chat, support: { client: supC, pro: supP }, provider: pro ? { nm: pro, ini: 'XX' } : null, ts: 0 });
    const fils = {
      r1: fil('r1', 'Ménage', 'mer. 23 déc.', 'Guillaume', 'g', 'Lydie Antoine', 'l', [{ from: 'admin', text: 'Est-ce un doublon ?', at: n - 30 * h }], [{ from: 'admin', text: 'Pouvez-vous vous désister ?', at: n - 29 * h }, { from: 'pro', text: 'Oui c’est fait', at: n - 2 * h }], [{ from: 'client', text: 'Bonjour', at: n - 50 * h }]),
      r2: fil('r2', 'Ménage', 'Demain', 'Guillaume', 'g', 'BH-multi service', 'b', [{ from: 'client', text: 'Merci pour le ménage', at: n - h }], [], []),
      r3: fil('r3', 'Jardinage', 'lun. 28 déc.', 'Cécile', 'c', 'Lydie Antoine', 'l', [], [], []),
    };
    S.adminFilsTous = fils; S.adminThreads = [fils.r1, fils.r2];
    S.adminGeneral = [{ uid: 'g', name: 'Guillaume', role: 'client', support: [{ from: 'client', text: 'Question sur ma facture', at: n - 70 * h }, { from: 'admin', text: 'Voici', at: n - 69 * h }], supReadUser: 0, supReadAdmin: 0 }];
    S.adminClients = [{ id: 'g', uid: 'g', name: 'Guillaume', email: 'g@x.fr', bookings: 2, addresses: [] }];
    S.adminArtisans = [{ id: 'l', uid: 'l', name: 'Lydie Antoine', cats: ['menage'], status: 'valide', zone: 'Lorient' }];
    S.adminReqs = []; S.adminReqsLus = true; S.adminBookings = []; S.adminArtsLoaded = true; S.adminClisLoaded = true;
    S.admin = { view: 'msg' }; S._fold = {}; window.__render();
  });
  const lire = () => p.evaluate(() => {
    const v = document.getElementById('view');
    return { pers: [...v.querySelectorAll('[data-pers]')].map((x) => x.textContent.replace(/\s+/g, ' ').trim()),
      nom: (v.querySelector('[data-pers-nom]') || {}).textContent || '',
      dossiers: [...v.querySelectorAll('[data-dossier]')].map((x) => x.dataset.dossier + ' :: ' + x.textContent.replace(/\s+/g, ' ').trim()),
      S: { view: window.__S.admin.view, pers: window.__S.adminPersonne || null, sup: window.__S.support, side: window.__S.supportSide, req: window.__S.mission && window.__S.mission.reqId } };
  });
  const clic = (sel) => p.evaluate((sel) => { const e = document.querySelector(sel); if (!e) return false; e.click(); return true; }, sel);

  console.log('A — la messagerie par personne');
  let r = await lire();
  ok(r.pers.length === 2, 'deux personnes ont écrit ou reçu un message (Guillaume, Lydie Antoine), une ligne chacune : ' + JSON.stringify(r.pers));
  ok(/^Guillaume/.test(r.pers[0] || '') && /À répondre/.test(r.pers[0] || ''), 'Guillaume en tête, « À répondre » (son dernier message attend)');
  ok(/Lydie Antoine/.test(r.pers.join('|')) && /Prestataire/.test(r.pers.find((x) => /Lydie/.test(x)) || ''), 'Lydie Antoine, prestataire, a sa ligne');
  ok(!/Cécile|BH-multi/.test(r.pers.join('|')), 'Cécile et BH-multi service, sans aucun message, n’y sont pas');
  if (SP) { await p.waitForTimeout(500); await p.screenshot({ path: SP + '/messagerie-personnes.png' }); }

  console.log('B — Guillaume : support général et un sous-dossier par commande');
  await clic('[data-pers="g"]'); r = await lire();
  ok(r.nom === 'Guillaume' && r.S.pers === 'g', 'la page de Guillaume s’ouvre');
  ok(r.dossiers.length === 3 && r.dossiers[0].startsWith('gen'), 'support général puis ses deux commandes : ' + JSON.stringify(r.dossiers.map((d) => d.slice(0, 60))));
  ok(r.dossiers[1].startsWith('r2') && /À répondre/.test(r.dossiers[1]), 'la commande où il attend une réponse vient d’abord');
  ok(r.dossiers.some((d) => d.startsWith('r1') && /Sa discussion avec Lydie Antoine/.test(d)), 'la commande avec Lydie montre aussi leur discussion');
  if (SP) { await p.waitForTimeout(500); await p.screenshot({ path: SP + '/messagerie-guillaume.png', fullPage: true }); }
  /* CLASSER DEPUIS SA FICHE : sans ce geste, la vue par défaut ne permettait plus de
     ranger une conversation. Deux touches, comme dans la vue par prestation. */
  const nClasser = await p.evaluate(() => document.querySelectorAll('#view [data-classer]').length);
  ok(nClasser === 3, 'chaque dossier de Guillaume offre « Classer » (' + nClasser + ')');
  await clic('[data-dossier="r1"] [data-classer]');
  const arme = await p.evaluate(() => ((document.querySelector('[data-dossier="r1"] [data-classer]') || {}).textContent || '').trim());
  ok(arme === 'Toucher encore pour classer', 'la première touche demande confirmation : « ' + arme + ' »');

  console.log('C — un sous-dossier ouvre le fil de cette commande, côté client');
  await clic('[data-dossier="r1"] [data-adm="sup:r1:client"]'); r = await lire();
  ok(r.S.sup === true && r.S.side === 'client' && r.S.req === 'r1', 'fil support r1 côté client : ' + JSON.stringify(r.S));
  await clic('#view [data-adm="msg"]'); r = await lire();
  ok(r.nom === 'Guillaume', '« Retour » ramène à la page de Guillaume, pas à la liste');
  await clic('#view [data-adm="msg-liste"]'); r = await lire();
  ok(!r.nom && r.pers.length === 2, '« ← Messagerie » ramène à la liste');

  console.log('D — la fiche du client mène à toutes ses conversations');
  await p.evaluate(() => { const S = window.__S; S.adminPersonne = null; S.admin = { view: 'cli', sel: 'g' }; window.__render(); });
  ok(await clic('#view [data-adm="pers:g"]'), 'le bouton « Toutes ses conversations » est sur la fiche');
  r = await lire(); ok(r.nom === 'Guillaume' && r.S.view === 'msg', 'il ouvre la page de Guillaume');

  console.log('E — l’onglet Console quitte la messagerie, même depuis un fil');
  await clic('[data-dossier="r2"] [data-adm="sup:r2:client"]'); r = await lire();
  ok(r.S.sup === true, 'un fil est ouvert');
  await clic('.navbar [data-adm="home"]');
  r = await p.evaluate(() => ({ sup: window.__S.support, view: window.__S.admin.view, chat: !!document.getElementById('supportInput'),
    on: (document.querySelector('.navbar .on') || {}).textContent || '' }));
  ok(r.view === 'home' && !r.sup && !r.chat && /Console/.test(r.on), 'on est sur la Console : ' + JSON.stringify(r));

  ok(errs.length === 0, 'aucune erreur de page ' + errs.join(' | '));
  await b.close();
  console.log(f ? f + ' ÉCHEC(S)' : 'Tout est vert');
  process.exit(f ? 1 : 0);
})();
