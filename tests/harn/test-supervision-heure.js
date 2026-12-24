/* LE JOUR ET L'HEURE DE CHAQUE MESSAGE EN SUPERVISION (l'éditeur, 22/12/2026 : « dans les
   discussions, il manque le jour et l'heure de l'envoi des messages »).
   A. un message daté montre son jour et son heure, au format du fil du support ;
   B. un message ancien sans heure n'en invente pas ; C. le texte reste échappé. */
const fs = require('fs'), path = require('path');
const { chromium } = require('playwright-core');
const RACINE = path.resolve(__dirname, '..', '..');
let f = 0; const ok = (c, l) => { if (c) console.log('  ✓ ' + l); else { f++; console.log('  ✗ ÉCHEC : ' + l); } };
(async () => {
  const o = { headless: true }; if (fs.existsSync('/opt/pw-browsers/chromium')) o.executablePath = '/opt/pw-browsers/chromium';
  const b = await chromium.launch(o);
  const p = await (await b.newContext({ viewport: { width: 390, height: 1000 }, serviceWorkers: 'block', timezoneId: 'America/St_Barthelemy' })).newPage();
  const errs = []; p.on('pageerror', (e) => errs.push(e.message));
  await p.route('**/*', (r) => /gstatic|googleapis|firebase|cloudfunctions|google\.com/.test(r.request().url()) ? r.abort() : r.continue());
  await p.goto('file://' + path.join(RACINE, 'tests', 'harn', 'app.html'));
  await p.waitForFunction(() => window.__S && window.__render && window.__setFB);
  const R = await p.evaluate(() => {
    window.__setFB({ auth: { currentUser: { uid: 'adm', email: 'contact@ti-services.fr' } }, db: {},
      f: { doc: () => ({}), onSnapshot: () => function () {}, setDoc: () => Promise.resolve(), getDoc: () => Promise.resolve({ exists: () => false, data: () => ({}) }) },
      fn: { httpsCallable: () => () => new Promise(() => {}) }, functions: {} });
    const S = window.__S; S.lang = 'fr'; S.onboarded = true; S.guest = false; S.demoMode = false;
    S.persona = 'admin'; S.admin = { view: 'msg' }; S.account = { name: 'Admin', email: 'contact@ti-services.fr', uid: 'adm', role: 'admin' };
    S.support = false; S.generalSupport = false; S.adminSupervise = true;
    // 22/12/2026 16:05 heure de Saint-Barthélemy (UTC-4) = 20:05 UTC.
    S.mission = { id: 'r1', svc: 'menage', svcName: 'Ménage', clientName: 'Guillaume', provider: { nm: 'Lydie Antoine' }, status: 'accepted',
      chat: [{ from: 'client', text: 'Bonjour <b>mercredi</b>', at: Date.UTC(2026, 11, 22, 20, 5) },
        { from: 'pro', text: 'Message ancien' }] };
    window.__render();
    const bulles = [...document.querySelectorAll('#view .chat-msgs .bub')].map((x) => x.textContent.replace(/\s+/g, ' ').trim());
    return { bulles, gras: !!document.querySelector('#view .chat-msgs b') };
  });
  ok(/^Guillaume · 22\/12\/2026 16:05/.test(R.bulles[0] || ''), 'le message daté montre « 22/12/2026 16:05 » (' + R.bulles[0] + ')');
  ok(/^Lydie Antoine ?Message ancien$/.test(R.bulles[1] || ''), 'un message sans heure n’en invente pas (' + R.bulles[1] + ')');
  ok(!R.gras && /<b>mercredi<\/b>/.test(R.bulles[0] || ''), 'le texte du message reste échappé');
  console.log('D — la discussion client ↔ prestataire');
  const D = await p.evaluate((lang) => {
    const S = window.__S; S.lang = 'fr'; S.persona = 'client'; S.adminSupervise = false; S.admin = null;
    S.account = { uid: 'c1', name: 'Guillaume Martin', email: 'g@exemple.fr', role: 'client', zone: 'Gustavia' };
    const n = new Date(); const at = (dj, h, mi) => new Date(n.getFullYear(), n.getMonth(), n.getDate() - dj, h, mi).getTime();
    const m = { id: 'r1', svc: 'menage', svcName: 'Ménage', clientName: 'Guillaume', provider: { nm: 'Lydie Antoine', ini: 'LA' }, status: 'accepted',
      chat: [{ from: 'client', text: 'a', at: at(1, 18, 42) }, { from: 'pro', text: 'b', at: at(0, 7, 3) }, { from: 'pro', text: 'c', at: at(0, 7, 4) }, { from: 'pro', text: 'ancien' }] };
    S.mission = m; S.missions = [m]; S.chat = true; S.pastChat = null; window.__render();
    const v = document.getElementById('view');
    const fr = { seps: [...v.querySelectorAll('[data-chat-jour]')].map((x) => x.textContent), h: [...v.querySelectorAll('[data-bub-h]')].map((x) => x.textContent) };
    S.lang = 'en'; window.__render();
    const en = [...document.getElementById('view').querySelectorAll('[data-chat-jour]')].map((x) => x.textContent);
    S.lang = 'fr'; S.chat = false;
    return { fr, en };
  });
  ok(JSON.stringify(D.fr.seps) === JSON.stringify(['Hier', 'Aujourd’hui']), 'un repère par jour, pas un par message (' + D.fr.seps.join(' | ') + ')');
  ok(JSON.stringify(D.fr.h) === JSON.stringify(['18:42', '07:03', '07:04']), 'l’heure sous chaque message daté, rien sous l’ancien (' + D.fr.h.join(' | ') + ')');
  ok(JSON.stringify(D.en) === JSON.stringify(['Yesterday', 'Today']), 'traduit en anglais (' + D.en.join(' | ') + ')');
  console.log('E — le fil de support, côté console et côté utilisateur');
  const E = await p.evaluate(() => {
    const S = window.__S; S.lang = 'fr'; S.chat = false;
    const n = new Date(); const at = (dj, h, mi) => new Date(n.getFullYear(), n.getMonth(), n.getDate() - dj, h, mi).getTime();
    const m = { id: 'r1', reqId: 'r1', svc: 'menage', svcName: 'Ménage', clientName: 'Guillaume', provider: { nm: 'Lydie Antoine' }, status: 'working', when: 'mer. 23 déc.', slot: '14:30',
      support: { client: [{ from: 'admin', text: 'Bonjour Guillaume', at: at(0, 13, 5) }], pro: [] } };
    const lire = () => { const v = document.getElementById('view');
      return { h: [...v.querySelectorAll('[data-bub-h]')].map((x) => x.textContent), j: [...v.querySelectorAll('[data-chat-jour]')].map((x) => x.textContent),
        etat: (v.querySelector('[data-sup-etat]') || {}).textContent || '' }; };
    S.persona = 'admin'; S.admin = { view: 'msg' }; S.account = { name: 'Admin', email: 'contact@ti-services.fr', uid: 'adm', role: 'admin' };
    S.adminSupervise = false; S.generalSupport = false; S.support = true; S.supportSide = 'client'; S.mission = m; window.__render();
    const console_ = lire();
    S.persona = 'client'; S.account = { uid: 'c1', name: 'Guillaume Martin', email: 'g@exemple.fr', role: 'client' }; S.support = true; window.__render();
    const client = lire();
    S.support = false; S.persona = 'admin'; S.admin = { view: 'home' }; S.account = { name: 'Admin', email: 'contact@ti-services.fr', uid: 'adm', role: 'admin' }; window.__render();
    const tableau = lire();
    S.mission = null;
    return { console_, client, tableau };
  });
  ok(JSON.stringify(E.console_.h) === '["13:05"]' && E.console_.j[0] === 'Aujourd’hui', 'console : « Aujourd’hui » et 13:05 sur le message (' + JSON.stringify(E.console_) + ')');
  ok(JSON.stringify(E.client.h) === '["13:05"]', 'côté client : la même heure (' + JSON.stringify(E.client.h) + ')');
  ok(E.tableau.etat === 'En attente de sa réponse', 'tableau de bord : notre message en dernier se lit « En attente de sa réponse », plus « Répondu » (' + E.tableau.etat + ')');
  ok(!errs.length, 'aucune erreur JS' + (errs.length ? ' : ' + errs[0] : ''));
  await b.close();
  console.log(f ? f + ' ÉCHEC(S)' : 'TOUT EST VERT');
  process.exit(f ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
