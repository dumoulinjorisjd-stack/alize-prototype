/* RELANCER PAR WHATSAPP UNE CANDIDATURE JAMAIS ENVOYÉE (l'éditeur, 29/11/2026).
   A. une étape manque : lien wa.me au bon numéro (+590), message qui nomme l'étape ;
   B. les quatre étapes faites : « il ne reste qu'à l'envoyer » ;
   C. dossier sans jalons : message sans étape inventée ;
   D. sans numéro : aucun lien (contrôle) ;
   E. à 320 points, le lien reste dans sa carte. */
const fs = require('fs'), path = require('path');
const { chromium } = require('playwright-core');
const RACINE = path.resolve(__dirname, '..', '..');
let f = 0; const ok = (c, l) => { if (c) console.log('  ✓ ' + l); else { f++; console.log('  ✗ ÉCHEC : ' + l); } };
(async () => {
  const o = { headless: true }; if (fs.existsSync('/opt/pw-browsers/chromium')) o.executablePath = '/opt/pw-browsers/chromium';
  const b = await chromium.launch(o); const errs = [];
  const mesure = async (largeur) => {
    const p = await (await b.newContext({ viewport: { width: largeur, height: 1400 }, serviceWorkers: 'block' })).newPage();
    p.on('pageerror', (e) => errs.push(e.message));
    await p.route('**/*', (r) => /gstatic|googleapis|firebase|cloudfunctions|google\.com/.test(r.request().url()) ? r.abort() : r.continue());
    await p.goto('file://' + path.join(RACINE, 'tests', 'harn', 'app.html'));
    await p.waitForFunction(() => window.__S && window.__render && window.__setFB);
    // Le harnais cache la scène hors appli installée : sans ceci, tout mesure zéro.
    await p.addStyleTag({ content: '.stage{display:block!important}.pad{opacity:1!important;animation:none!important}' });
    const r = await p.evaluate(async () => {
      window.__setFB({ auth: { currentUser: { uid: 'a', email: 'contact@ti-services.fr' } }, db: {},
        f: { doc: (_, c, id) => ({ path: c + '/' + id }), updateDoc: () => Promise.resolve(), setDoc: () => Promise.resolve(), getDoc: () => Promise.resolve({ exists: () => false, data: () => ({}) }) },
        fn: { httpsCallable: () => () => new Promise(() => {}) }, functions: {} });
      document.body.classList.add('standalone'); const sp = document.getElementById('splash'); if (sp) sp.style.display = 'none';
      const S = window.__S; S.lang = 'fr'; S.onboarded = true; S.guest = false; S.demoMode = false; S.persona = 'admin';
      S.account = { name: 'Admin', email: 'contact@ti-services.fr', uid: 'a', role: 'admin' };
      const t = Date.now() - 86400000;
      S.adminArtsLoaded = true; S.adminArtisans = [];
      S.adminDrafts = [
        { uid: 'k1', name: 'karla gumbs', email: 'karla@gmail.com', phone: '0690 12 34 56', createdAt: t, jalonsPro: { id: true, ins: false, svc: true, acc: true } },
        { uid: 'k2', name: 'Marie Laplace', email: 'marie@gmail.com', phone: '+33 6 12 34 56 78', createdAt: t, jalonsPro: { id: true, ins: true, svc: true, acc: true } },
        { uid: 'k3', name: 'Paul', email: 'paul@gmail.com', phone: '+590 690 11 22 33', createdAt: t, jalonsPro: null },
        { uid: 'k4', name: 'Sans Numéro', email: 'sn@gmail.com', phone: '', createdAt: t, jalonsPro: { id: false, ins: false, svc: false, acc: false } }];
      S.admin = { view: 'home' }; S._fold = {};
      window.__render();
      for (let i = 0; i < 4 && !document.querySelector('[data-adm="draft2client:k1"]'); i++) {
        document.querySelectorAll('.fold-head[aria-expanded="false"]').forEach((h) => { if (/Jamais|candidature|dossier/i.test(h.textContent)) h.click(); });
        await new Promise((r) => setTimeout(r, 30)); }
      const lien = (u) => { const a = document.querySelector('[data-wa-cand="' + u + '"]'); if (!a) return null;
        const url = new URL(a.href); const carte = a.closest('.card'); const ra = a.getBoundingClientRect(), rc = carte.getBoundingClientRect();
        return { hote: url.host, num: url.pathname.slice(1), txt: url.searchParams.get('text') || '', cible: a.target, larg: Math.round(ra.width), dedans: ra.width > 0 && ra.left >= rc.left - 0.5 && ra.right <= rc.right + 0.5, deborde: document.documentElement.scrollWidth > window.innerWidth }; };
      return { k1: lien('k1'), k2: lien('k2'), k3: lien('k3'), k4: lien('k4'), carte: !!document.querySelector('[data-adm="draft2client:k4"]') };
    });
    await p.context().close(); return r;
  };
  const r = await mesure(393);
  console.log('A — une étape manque');
  ok(!!r.k1, 'le lien WhatsApp est sur la carte de Karla');
  const k1 = r.k1 || { txt: '' };
  ok(k1.hote === 'wa.me' && k1.num === '590690123456' && k1.cible === '_blank', 'wa.me au numéro +590 690 12 34 56 (' + k1.hote + '/' + k1.num + ')');
  ok(/^Bonjour Karla, /.test(k1.txt), 'le message commence par « Bonjour Karla, » (' + k1.txt.slice(0, 30) + ')');
  ok(/il ne manque que l’étape « Assurance »/.test(k1.txt), 'il nomme l’étape qui manque');
  ok(/https:\/\/ti-services\.fr/.test(k1.txt) && /même compte/.test(k1.txt), 'il dit où et comment reprendre');
  console.log('B — tout rempli');
  const k2 = r.k2 || { txt: '' };
  ok(k2.num === '33612345678' && /il ne reste qu’à l’envoyer/.test(k2.txt), 'numéro +33 gardé, « il ne reste qu’à l’envoyer » (' + k2.num + ')');
  console.log('C — dossier sans jalons');
  const k3 = r.k3 || { txt: 'absent' };
  ok(!!r.k3 && k3.num === '590690112233' && !/étape|il ne reste/.test(k3.txt), 'message sans étape inventée');
  console.log('D — sans numéro (contrôle)');
  ok(r.carte && r.k4 === null, 'la carte est là, sans lien WhatsApp');
  console.log('E — à 320 points');
  const e = await mesure(320);
  ok(!!e.k1 && e.k1.dedans && !e.k1.deborde, 'le lien est affiché (' + (e.k1 ? e.k1.larg : 0) + ' px de large) et reste dans sa carte, la page ne déborde pas');
  ok(!errs.length, 'aucune erreur JS' + (errs.length ? ' : ' + errs.slice(0, 2).join(' | ') : ''));
  await b.close();
  console.log(f ? f + ' ÉCHEC(S)' : 'TOUT EST VERT');
  process.exit(f ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
