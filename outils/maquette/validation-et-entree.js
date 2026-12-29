/* MAQUETTE — VALIDER, C'EST PAYER ; ET ENTRER DANS LA BONNE MAISON (l'éditeur, 29/12/2026).
 * 1. « Au moment où le client fait la dernière validation, il faut un récapitulatif du
 *    montant qu'il va être prélevé, en lui montrant bien que c'est le moment où il confirme
 *    la prestation mais aussi le paiement. Pas un texte long : visuel. » + la trace de sa
 *    validation dans la console, pour un litige.
 * 2. « Le client peut aussi mettre une photo de la porte ou du portail » avec l'adresse ;
 *    « à la dernière étape, le prénom de la personne qui recevra le prestataire ».
 * Aucun code de l'app n'est modifié : AVANT = l'écran rendu ; APRÈS = l'écran rendu, retouché.
 *   RACINE=/home/user/alize-prototype node outils/maquette/validation-et-entree.js */
const fs = require('fs'), path = require('path');
const { chromium } = require('playwright-core');
const RACINE = process.env.RACINE || '/home/user/alize-prototype';
const SORTIE = process.env.SORTIE || '/tmp/claude-0/s/529643745096/scratchpad/maquettes/v963';
const o = { headless: true }; if (fs.existsSync('/opt/pw-browsers/chromium')) o.executablePath = '/opt/pw-browsers/chromium';
/* Photo d'EXEMPLE, dessinée : un portail blanc sous un bougainvillier. */
const PORTAIL = 'data:image/svg+xml;utf8,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 200"><rect width="320" height="200" fill="#bfe3f2"/><rect y="120" width="320" height="80" fill="#d9c7a6"/><rect x="20" y="50" width="70" height="90" fill="#efe6d6"/><rect x="230" y="50" width="70" height="90" fill="#efe6d6"/><circle cx="40" cy="48" r="26" fill="#c2367a"/><circle cx="70" cy="40" r="20" fill="#d94b8c"/><circle cx="262" cy="44" r="24" fill="#c2367a"/><g stroke="#fff" stroke-width="5"><rect x="92" y="70" width="136" height="70" fill="none"/>${[110,128,146,164,182,200,218].map((x) => `<line x1="${x}" y1="70" x2="${x}" y2="140"/>`).join('')}</g><rect x="150" y="96" width="20" height="10" fill="#2f7d6b"/><text x="160" y="104" font-size="7" text-anchor="middle" fill="#fff" font-family="sans-serif">12</text></svg>`);

async function ouvrir(b, haut) {
  const p = await b.newPage({ viewport: { width: 390, height: haut || 1100 }, deviceScaleFactor: 2 });
  await p.route('**/*', (r) => /gstatic|googleapis|firebase|cloudfunctions|google\.com/.test(r.request().url()) ? r.abort() : r.continue());
  await p.goto('file://' + path.join(RACINE, 'tests/harn/app.html'));
  await p.waitForFunction(() => window.__S && window.__render);
  await p.addStyleTag({ content: '.stage{display:block!important}.pad{opacity:1!important;animation:none!important}' });
  await p.evaluate(() => { document.body.classList.add('standalone'); try { localStorage.setItem('ti_installee', '1'); } catch (_) {} const sp = document.getElementById('splash'); if (sp) sp.style.display = 'none';
    const br = document.querySelector('aside.brief'); if (br) br.style.display = 'none'; });
  return p;
}
const MISSION = (st) => ({ reqId: 'r1', id: 'r1', svc: 'menage', svcName: 'Ménage', status: st, rate: 28, duration: 3, unit: 'h', when: 'lun. 28 déc.', slot: '09:00',
  zone: 'Lorient', address: 'Villa Les Hibiscus, Lorient', access: 'Portail blanc, code 4521. Chien gentil.', geo: null,
  provider: { nm: 'Lydie Antoine', ini: 'LA', jobs: 12 }, providerName: 'Lydie Antoine', clientName: 'Guillaume Brin', tip: 0, finalHours: null });
const client = (p, m, quoi) => p.evaluate(({ m, quoi }) => {
  const S = window.__S; S.lang = 'fr'; S.onboarded = true; S.guest = false; S.demoMode = false; S.persona = 'client';
  S.account = { name: 'Guillaume Brin', prenom: 'Guillaume', nom: 'Brin', email: 'g@x.fr', uid: 'g', role: 'client' };
  S.card = { brand: 'Visa', last4: '4242', exp: '08/28' };
  S.addresses = [{ id: 'a1', label: 'Maison', address: 'Villa Les Hibiscus, Lorient', zone: 'Lorient', access: 'Portail blanc, code 4521. Chien gentil.' }]; S.addrDefault = 'a1';
  S.mission = null; S.draft = null; S.payStep = false; S.addrForm = null; S.clientNav = 'wallet';
  if (quoi === 'valider') { S.mission = m; }
  if (quoi === 'payer') { S.draft = Object.assign({}, m, { status: 'draft' }); S.payStep = true; S.clientNav = 'home'; }
  if (quoi === 'adresse') { S.addrForm = { id: 'a1', label: 'Maison', address: 'Villa Les Hibiscus, Lorient', zone: 'Lorient', geo: null, access: 'Portail blanc, code 4521. Chien gentil.' }; }
  window.__render(); window.scrollTo(0, 0);
}, { m, quoi });
const capture = async (p, nom) => { await p.waitForTimeout(350); await p.screenshot({ path: path.join(SORTIE, nom), fullPage: true }); console.log('  ' + nom); };

(async () => {
  const b = await chromium.launch(o);
  let p = await ouvrir(b);
  console.log('1 — la validation finale');
  await client(p, MISSION('done_pro'), 'valider'); await capture(p, '1-valider-AVANT.png');
  await p.evaluate(() => {
    const pad = document.querySelector('#view .pad'); const carte = [...pad.querySelectorAll('.card')].find((c) => c.querySelector('.avatar'));
    const mt = ([...carte.querySelectorAll('.receipt-line')].find((l) => /Montant/.test(l.textContent)) || carte).querySelector('b').innerHTML;
    const d = document.createElement('div');
    d.innerHTML = `<div class="card" data-maquette="recap-paiement" style="padding:0;margin-top:16px;overflow:hidden">
      <div style="padding:16px 16px 14px;display:grid;grid-template-columns:auto 1fr auto;gap:10px 12px;align-items:center">
        <span style="width:34px;height:34px;border-radius:50%;background:var(--teal-deep);color:#fff;display:grid;place-items:center;font-weight:800">✓</span>
        <div><b style="font-size:15px">Ménage fait</b><div class="mini">3 h · lun. 28 déc. · Lydie Antoine</div></div>
        <span></span>
        <span style="grid-column:1;justify-self:center;width:2px;height:16px;background:var(--hair)"></span><span></span><span></span>
        <span style="width:34px;height:34px;border-radius:50%;background:var(--ink);color:#fff;display:grid;place-items:center;font-weight:800">€</span>
        <div><b style="font-size:15px">Paiement</b><div class="mini">Visa •••• 4242 · Commande <span class="money" style="white-space:nowrap">TS-K7P-4QXM</span></div></div><span></span>
      </div>
      <div style="background:var(--ink);color:#fff;padding:16px;text-align:center">
        <div style="font-size:12px;letter-spacing:.06em;text-transform:uppercase;opacity:.75">Prélevé en confirmant</div>
        <div class="money" style="font-size:34px;font-weight:800;margin-top:2px">${mt}</div>
      </div></div>`;
    carte.replaceWith(...d.childNodes);
    const sub = pad.querySelector('.sub'); if (sub) sub.textContent = 'Un geste : vous confirmez la prestation et son paiement.';
    const bt = pad.querySelector('[data-act="confirm-done"]'); if (bt) bt.innerHTML = '✓ Confirmer et payer <span class="money" style="white-space:nowrap">' + mt + '</span>';
    /* Défaut d'aujourd'hui, corrigé au passage : la phrase des 48 h est un flex, ses mots gras deviennent des colonnes. */
    const p48 = [...pad.querySelectorAll('p.mini')].find((x) => /48/.test(x.textContent)); if (p48) { p48.style.display = 'block'; p48.innerHTML = 'Sans réponse sous <b>48&nbsp;h</b>, c’est validé et payé automatiquement (rappel avant). <b>Signaler un problème</b> suspend le prélèvement.'; }

  });
  await capture(p, '1-valider-APRES.png');
  await p.close();

  console.log('2 — la trace dans la console');
  p = await ouvrir(b, 900);
  await p.evaluate(() => {
    window.__setFB({ auth: { currentUser: { uid: 'a', email: 'contact@ti-services.fr' } }, db: {}, f: { doc: () => ({}), onSnapshot: () => function () {}, setDoc: () => Promise.resolve(), updateDoc: () => Promise.resolve(), getDoc: () => Promise.resolve({ exists: () => false, data: () => ({}) }) }, fn: { httpsCallable: () => () => new Promise(() => {}) }, functions: {} });
    const S = window.__S; S.lang = 'fr'; S.onboarded = true; S.persona = 'admin'; S.mission = null; S.account = { name: 'Admin', email: 'contact@ti-services.fr', uid: 'a', role: 'admin' };
    S.adminReqs = [window.__reqPourConsole('r1', { status: 'paid', clientUid: 'g', clientName: 'Guillaume Brin', providerName: 'Lydie Antoine', service: 'menage', serviceName: 'Ménage', total: 105, orderNo: 'TS-K7P-4QXM', when: 'lun. 28 déc.', slot: '09:00', createdAt: Date.now() - 2 * 86400000 })];
    S.adminReqsLus = true; S.adminLedger = []; S.adminClients = []; S.adminArtisans = []; S.adminBookings = []; S.adminArtsLoaded = true; S.adminClisLoaded = true;
    S.admin = { view: 'home', cmdQ: 'k7p' }; S._fold = { 'a-cmd-cherche': true, 'cmd-ouvre-r1': true }; window.__render();
  });
  await p.waitForTimeout(800);
  await p.evaluate(() => {
    const carte = document.querySelector('#cmdSearchResults .cmd-carte'); const tete = carte.querySelector('.cmd-tete');
    const d = document.createElement('div');
    d.innerHTML = `<div data-maquette="trace" style="margin-top:10px;padding:11px 12px;border-radius:12px;background:var(--teal-wash);border:1px solid var(--hair)">
      <div class="row" style="gap:8px;align-items:center"><b style="font-size:13px;color:var(--teal-deep)">✓ Validée et payée par le client</b></div>
      <div class="mini" style="margin-top:5px;display:grid;grid-template-columns:auto 1fr;gap:3px 10px">
        <span style="color:var(--muted)">Qui</span><span>Guillaume Brin (compte g@x.fr)</span>
        <span style="color:var(--muted)">Quand</span><span style="white-space:nowrap">29/12/2026 à 18:42</span>
        <span style="color:var(--muted)">Geste</span><span>« Confirmer et payer 105,00 € »</span>
        <span style="color:var(--muted)">Montant</span><span class="money" style="white-space:nowrap">105,00 € · Visa •••• 4242</span>
        <span style="color:var(--muted)">Paiement</span><span class="money" style="white-space:nowrap">tr_m6QjziMu… (Mollie)</span></div></div>`;
    const bloc = d.firstElementChild; const fiche = carte.querySelector('[data-fold^="cmd-diff-"]');
    let ancre = fiche; while (ancre && ancre.parentElement !== carte) ancre = ancre.parentElement; carte.insertBefore(bloc, ancre || null);
    bloc.scrollIntoView({ block: 'center' }); window.__traceOk = !!document.querySelector('[data-maquette="trace"]');
  });
  await p.waitForTimeout(350); await p.screenshot({ path: path.join(SORTIE, '2-console-trace.png'), fullPage: false }); console.log('  2-console-trace.png');
  await p.close();

  console.log('3 — l’adresse et la photo de l’entrée');
  p = await ouvrir(b);
  await client(p, MISSION('draft'), 'adresse'); await capture(p, '3-adresse-AVANT.png');
  await p.evaluate((img) => {
    const acc = document.querySelector('[data-af="access"]').closest('.field');
    const d = document.createElement('div');
    d.innerHTML = `<div class="field" data-maquette="photo-entree" style="margin:14px 0 0"><label>📷 Photo de l’entrée (portail, porte)</label>
      <div style="position:relative;border-radius:14px;overflow:hidden;border:1px solid var(--hair);aspect-ratio:16/10;background:#eee"><img src="${img}" alt="" style="width:100%;height:100%;object-fit:contain;display:block"></div>
      <div class="row" style="gap:8px;margin-top:8px"><button class="btn ghost sm" style="width:auto;padding:8px 12px">Changer la photo</button><button class="btn ghost sm" style="width:auto;padding:8px 12px">Retirer</button></div>
      <p class="mini" style="margin-top:6px">Montrée au prestataire, pour sonner à la bonne porte.</p></div>`;
    acc.after(...d.childNodes);
  }, PORTAIL);
  await capture(p, '3-adresse-APRES.png');
  await p.close();

  console.log('4 — la dernière étape de la commande');
  p = await ouvrir(b);
  await client(p, MISSION('draft'), 'payer'); await capture(p, '4-commande-AVANT.png');
  await p.evaluate((img) => {
    const recap = document.querySelector('#view .pad .card');
    const d = document.createElement('div');
    d.innerHTML = `<div class="card" data-maquette="sur-place" style="padding:15px;margin-top:12px">
      <div class="row" style="gap:12px;align-items:center"><img src="${img}" alt="" style="width:64px;height:44px;object-fit:cover;border-radius:8px;flex:none"><div style="min-width:0"><b style="font-size:14px">Maison</b><div class="mini">Villa Les Hibiscus, Lorient</div></div></div>
      <div class="field" style="margin:12px 0 0"><label>Qui accueille le prestataire&nbsp;?</label><input class="txt" value="Guillaume" placeholder="Prénom" autocapitalize="words"></div></div>`;
    recap.after(...d.childNodes);
  }, PORTAIL);
  await capture(p, '4-commande-APRES.png');
  await p.close();

  console.log('5 — ce que voit le prestataire');
  p = await ouvrir(b);
  await p.evaluate((m) => {
    const S = window.__S; S.lang = 'fr'; S.onboarded = true; S.guest = false; S.demoMode = false; S.persona = 'pro';
    S.account = { name: 'Lydie Antoine', email: 'l@x.fr', uid: 'l', role: 'pro' }; S.proStatus = 'approved'; S.mission = Object.assign(m, { providerUid: 'l' }); S.proNav = 'missions';
    window.__render(); window.scrollTo(0, 0);
  }, MISSION('accepted'));
  await capture(p, '5-prestataire-AVANT.png');
  await p.evaluate((img) => {
    const acces = [...document.querySelectorAll('#view .card')].find((c) => /Infos d'accès/.test(c.textContent));
    const d = document.createElement('div');
    d.innerHTML = `<div class="card" data-maquette="entree-pro" style="padding:14px;margin-top:12px">
      <div class="row between" style="align-items:center"><b style="font-size:14px">Sur place : Guillaume</b></div>
      <img src="${img}" alt="Entrée" style="width:100%;aspect-ratio:16/10;object-fit:contain;border-radius:12px;margin-top:10px;display:block;background:#eee">
      <div class="mini" style="margin-top:6px;color:var(--muted)">Entrée photographiée par le client</div></div>`;
    (acces || document.querySelector('#view .pad .card')).before(...d.childNodes);
  }, PORTAIL);
  await capture(p, '5-prestataire-APRES.png');
  await b.close();
})();
