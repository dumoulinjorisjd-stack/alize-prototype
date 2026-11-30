/* RELANCER PAR WHATSAPP UNE CANDIDATURE JAMAIS ENVOYÉE (l'éditeur, 29/11/2026).
   A. une étape manque : lien wa.me au bon numéro (+590), message qui nomme l'étape ;
   B. les quatre étapes faites : « il ne reste qu'à l'envoyer » ;
   C. dossier sans jalons : message sans étape inventée ;
   D. sans numéro : aucun lien (contrôle) ;
   E. à 320 points, le lien reste dans sa carte ;
   F. l'e-mail porte le MÊME message (objet + corps), y compris sans numéro. */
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
        { uid: 'k5', name: 'Deux', email: 'd@gmail.com', phone: '0690 00 00 05', createdAt: t, jalonsPro: { id: true, ins: false, svc: false, acc: true } },
        { uid: 'k6', name: 'Trois', email: 't@gmail.com', phone: '0690 00 00 06', createdAt: t, jalonsPro: { id: false, ins: false, svc: true, acc: false } },
        { uid: 'k7', name: 'Rien', email: 'r@gmail.com', phone: '0690 00 00 07', createdAt: t, jalonsPro: { id: false, ins: false, svc: false, acc: false } },
        { uid: 'k4', name: 'Sans Numéro', email: 'sn@gmail.com', phone: '', createdAt: t, jalonsPro: { id: false, ins: false, svc: false, acc: false } }];
      S.admin = { view: 'home' }; S._fold = {};
      window.__render();
      for (let i = 0; i < 4 && !document.querySelector('[data-adm="draft2client:k1"]'); i++) {
        document.querySelectorAll('.fold-head[aria-expanded="false"]').forEach((h) => { if (/Jamais|candidature|dossier/i.test(h.textContent)) h.click(); });
        await new Promise((r) => setTimeout(r, 30)); }
      const lien = (u) => { const a = document.querySelector('[data-wa-cand="' + u + '"]'); if (!a) return null;
        const url = new URL(a.href); const carte = a.closest('.card'); const ra = a.getBoundingClientRect(), rc = carte.getBoundingClientRect();
        return { hote: url.host, num: url.pathname.slice(1), txt: url.searchParams.get('text') || '', cible: a.target, larg: Math.round(ra.width), dedans: ra.width > 0 && ra.left >= rc.left - 0.5 && ra.right <= rc.right + 0.5, deborde: document.documentElement.scrollWidth > window.innerWidth }; };
      const mel = (uid) => { const a = document.querySelector('[data-mail-cand="' + uid + '"]'); if (!a) return null;
        const h = a.getAttribute('href'); const q = new URLSearchParams(h.split('?')[1] || '');
        return { dest: h.split('?')[0], objet: q.get('subject') || '', corps: q.get('body') || '' }; };
      return { m1: mel('k1'), m4: mel('k4'), m7: mel('k7'), k1: lien('k1'), k2: lien('k2'), k3: lien('k3'), k4: lien('k4'), k5: lien('k5'), k6: lien('k6'), k7: lien('k7'), carte: !!document.querySelector('[data-adm="draft2client:k4"]') };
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
  console.log('B2 — deux, trois, quatre étapes manquent');
  const t5 = (r.k5 || { txt: '' }).txt, t6 = (r.k6 || { txt: '' }).txt, t7 = (r.k7 || { txt: '' }).txt;
  ok(/n’est pas terminée : il reste les étapes « Assurance » et « Métiers & tarifs »\. /.test(t5), 'deux : « il reste les étapes « Assurance » et « Métiers & tarifs » » (' + t5.slice(60, 140) + ')');
  ok(/il reste les étapes « Identité & entreprise », « Assurance » et « Engagements »\. /.test(t6), 'trois : les trois nommées, dans l’ordre du dossier');
  ok(!!r.k7 && /n’est pas terminée\. Vous/.test(t7) && !/étape/.test(t7), 'quatre : aucune étape citée');
  console.log('C — dossier sans jalons');
  const k3 = r.k3 || { txt: 'absent' };
  ok(!!r.k3 && k3.num === '590690112233' && !/étape|il ne reste/.test(k3.txt), 'message sans étape inventée');
  console.log('D — sans numéro (contrôle)');
  ok(r.carte && r.k4 === null, 'la carte est là, sans lien WhatsApp');
  console.log('F — l’e-mail');
  const m1 = r.m1 || { corps: '' }, m4 = r.m4 || { corps: '' }, m7 = r.m7 || { corps: '' };
  ok(m1.dest === 'mailto:karla@gmail.com' && m1.objet === 'Votre inscription Ti-Services', 'adresse et objet (' + m1.dest + ' / ' + m1.objet + ')');
  ok(m1.corps !== '' && m1.corps === k1.txt, 'le corps de l’e-mail est le message WhatsApp, mot pour mot');
  ok(/^Bonjour Sans, /.test(m4.corps) && /reprenez/.test(m4.corps), 'sans numéro : l’e-mail porte le message (' + m4.corps.slice(0, 40) + ')');
  ok(/n’est pas terminée\. Vous/.test(m7.corps), 'quatre étapes manquent : même phrase que WhatsApp');
  console.log('E — à 320 points');
  const e = await mesure(320);
  ok(!!e.k1 && e.k1.dedans && !e.k1.deborde, 'le lien est affiché (' + (e.k1 ? e.k1.larg : 0) + ' px de large) et reste dans sa carte, la page ne déborde pas');
  ok(!errs.length, 'aucune erreur JS' + (errs.length ? ' : ' + errs.slice(0, 2).join(' | ') : ''));
  await b.close();
  console.log(f ? f + ' ÉCHEC(S)' : 'TOUT EST VERT');
  process.exit(f ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
