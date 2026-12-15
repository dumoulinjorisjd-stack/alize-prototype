/* « ON VOIT MAL QUE C'EST QUE POUR ELLE » (l'éditeur, 15/12/2026). Une commande de Cécile,
   adressée à Karla : la console ne le disait que par « · dirigée » en petit, à côté de
   l'âge, et « Voir les non prévenus » répondait « Tous les prestataires de ce métier ont
   été prévenus » — faux, personne d'autre ne l'est.
   A. la projection porte la prestataire choisie ; B. la carte la nomme et le dit, même
   repliée, sans bouton « non prévenus » ; C. contrôle : commande ouverte à tous ;
   D. une fiche d'avant (sans le nom) : le serveur dit « dirigée », l'écran le répète ;
   E. contrôle : dirigée mais acceptée, plus de bandeau. */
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

  console.log('A — la projection');
  const A = await p.evaluate(() => { const c = window.__cmd; if (!c || !c.projette) return null;
    return c.projette('r1', { status: 'pending', service: 'menage', serviceName: 'Ménage', clientName: 'Cécile', directed: true,
      preferredProviderUid: 'karla', preferredProviderName: 'Karla Barbosa', total: 112 }); });
  ok(!!A && A.prefereUid === 'karla' && A.prefere === 'Karla Barbosa', 'elle porte la prestataire choisie (' + JSON.stringify(A && { u: A.prefereUid, n: A.prefere }) + ')');

  const ecran = (reqs, ouvertes, diag) => p.evaluate(async ({ reqs, ouvertes, diag }) => {
    window.__setFB({ auth: { currentUser: { uid: 'a', email: 'contact@ti-services.fr' } }, db: {},
      f: { doc: () => ({}), setDoc: () => Promise.resolve(), getDoc: () => Promise.resolve({ exists: () => false, data: () => ({}) }) },
      fn: { httpsCallable: (_f, nom) => () => nom === 'diffusionDiagnostic' ? Promise.resolve({ data: diag }) : new Promise(() => {}) }, functions: {} });
    document.body.classList.add('standalone'); const sp = document.getElementById('splash'); if (sp) sp.style.display = 'none';
    const S = window.__S; S.lang = 'fr'; S.onboarded = true; S.guest = false; S.demoMode = false; S.persona = 'admin';
    S.account = { name: 'Admin', email: 'contact@ti-services.fr', uid: 'a', role: 'admin' }; S.mission = null; S.draft = null;
    S.adminBookings = []; S.adminArtisans = []; S.adminClients = []; S.adminArtsLoaded = true; S.adminClisLoaded = true;
    S.adminReqs = reqs; S.adminReqsLus = true; S.admin = { view: 'home' }; S._nonPrev = {};
    S._fold = { 'a-bookings': true }; ouvertes.forEach((id) => { S._fold['cmd-ouvre-' + id] = true; });
    window.__render();
    const carte = (id) => { const h = document.querySelector('[data-fold="cmd-ouvre-' + id + '"]'); return h ? h.closest('.cmd-carte') : null; };
    const lire = (id) => { const c = carte(id); if (!c) return null; const d = c.querySelector('[data-dirigee]');
      return { txt: c.textContent.replace(/\s+/g, ' '), dirigee: d ? d.textContent.trim() : '', h: d ? d.getBoundingClientRect().height : 0,
        voir: !!c.querySelector('[data-adm^="np-voir:"]'), relance: ((c.querySelector('[data-adm^="cmd-relance:"]') || {}).textContent || '').trim() }; };
    const avant = {}; reqs.forEach((r) => { avant[r.id] = lire(r.id); });
    const v = document.querySelector('[data-adm^="np-voir:"]'); let apres = null;
    if (v && diag) { const id = v.dataset.adm.split(':')[1]; v.click(); await new Promise((r) => setTimeout(r, 80)); apres = lire(id); }
    return { avant, apres };
  }, { reqs, ouvertes, diag });
  const base = { uid: 'c1', at: Date.now() - 420000, svc: 'menage', svcName: 'Ménage', when: 'jeu. 17 déc.', zone: 'Toiny', total: 112, unit: 'h', duration: 4,
    client: 'Cécile', provider: '', providerUid: '', boostEur: 0, diff: { motif: 'envoyee', cibles: 1, push: 1, mail: 0, at: Date.now() - 420000 }, prevenus: ['karla'] };
  const dir = Object.assign({}, base, { id: 'r1', status: 'pending', directed: true, prefere: 'Karla Barbosa', prefereUid: 'karla' });
  const tous = Object.assign({}, base, { id: 'r2', status: 'pending', directed: false, client: 'Marc' });

  console.log('B — la commande dirigée, ouverte puis repliée');
  const B = await ecran([dir, tous], ['r1', 'r2'], null);
  const b1 = B.avant.r1 || {};
  ok(/Cécile → Karla Barbosa pas encore acceptée/.test(b1.txt || ''), 'l’en-tête nomme Karla (« ' + (b1.txt || '').slice(0, 80) + ' »)');
  ok(/Choisie par la cliente : les autres prestataires ne la voient pas/.test(b1.dirigee || '') && b1.h > 0, 'le bandeau le dit, et il est affiché (' + Math.round(b1.h || 0) + ' px)');
  ok(!/· dirigée/.test(b1.txt || '') && !b1.voir && !/Tous les prestataires de ce métier ont été prévenus/.test(b1.txt || ''), 'ni « · dirigée » en petit, ni « non prévenus », ni « tous prévenus »');
  const T = await p.evaluate(async () => { const bt = document.querySelector('[data-adm="cmd-relance:r1"]'); if (!bt) return '';
    bt.click(); await new Promise((r) => setTimeout(r, 40)); return document.getElementById('toast').textContent; });
  ok(/renverra l’alerte à Karla Barbosa/.test(T), 'premier appui : « … renverra l’alerte à Karla Barbosa » (« ' + T + ' »)');
  ok(b1.relance === 'Relancer Karla Barbosa', 'la relance nomme celle qu’elle prévient (« ' + b1.relance + ' »)');
  const Bp = await ecran([dir], [], null);
  ok(/Choisie par la cliente/.test((Bp.avant.r1 || {}).dirigee || '') && (Bp.avant.r1 || {}).h > 0, 'repliée, la carte le dit encore');

  console.log('C — contrôle : ouverte à tous');
  const c2 = B.avant.r2 || {};
  ok(/Marc → personne n’a encore accepté/.test(c2.txt || '') && !c2.dirigee && c2.voir, '« personne n’a encore accepté », pas de bandeau, « Voir les non prévenus » présent');
  ok(c2.relance === 'Relancer les prestataires', 'et « Relancer les prestataires » (« ' + c2.relance + ' »)');

  console.log('D — une fiche d’avant, sans le nom');
  const vieille = Object.assign({}, base, { id: 'r3', status: 'pending', directed: true });
  const D = await ecran([vieille], ['r3'], { ouverte: true, dirigee: true, liste: [] });
  ok(!!D.apres && /Adressée à une prestataire précise : personne d’autre à prévenir/.test(D.apres.txt) && !/Tous les prestataires de ce métier ont été prévenus/.test(D.apres.txt),
    'le serveur dit « dirigée » : l’écran le répète, plus de « tous prévenus »');

  console.log('E — contrôle : dirigée mais acceptée');
  const prise = Object.assign({}, dir, { id: 'r4', status: 'accepted', provider: 'Karla Barbosa', providerUid: 'karla' });
  const E = await ecran([prise], ['r4'], null);
  ok(!!E.avant.r4 && !E.avant.r4.dirigee, 'acceptée : plus de bandeau');
  ok(!errs.length, 'aucune erreur JS' + (errs.length ? ' : ' + errs.slice(0, 2).join(' | ') : ''));
  await b.close();
  console.log(f ? f + ' ÉCHEC(S)' : 'TOUT EST VERT');
  process.exit(f ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
