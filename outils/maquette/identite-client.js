/* MAQUETTE — L'IDENTITÉ DU CLIENT (l'éditeur, 21/12/2026 : « c'est quand même
 * problématique de ne pas avoir les identités des clients »). Une fiche s'appelait
 * « sugillan0806 » : le champ « Prénom & nom » accepte tout ce qui dépasse une lettre, et
 * la facture du client porte ce nom-là.
 *
 * 1. INSCRIPTION — AVANT : le formulaire d'aujourd'hui. APRÈS : « Prénom » et « Nom » en
 *    deux champs, refus d'un pseudonyme ; variante avec le téléphone facultatif.
 * 2. COMPTES DÉJÀ CRÉÉS — une feuille, une seule fois, à la première commande confirmée :
 *    « Votre nom, pour vos factures ».
 * Aucun code de l'app n'est modifié : on remplace les champs dans l'écran rendu.
 *
 *   RACINE=/home/user/alize-prototype node outils/maquette/identite-client.js
 */
const fs = require('fs'), path = require('path');
const { chromium } = require('playwright-core');
const RACINE = process.env.RACINE || '/home/user/alize-work';
const SORTIE = process.env.SORTIE || '/tmp/claude-0/s/529643745096/scratchpad/maquettes';
const o = { headless: true }; if (fs.existsSync('/opt/pw-browsers/chromium')) o.executablePath = '/opt/pw-browsers/chromium';

async function ouvrir(b, haut) {
  const p = await b.newPage({ viewport: { width: 390, height: haut || 1100 }, deviceScaleFactor: 2 });
  await p.route('**/*', (r) => /gstatic|googleapis|firebase|cloudfunctions|google\.com/.test(r.request().url()) ? r.abort() : r.continue());
  await p.goto('file://' + path.join(RACINE, 'tests/harn/app.html'));
  await p.waitForFunction(() => window.__S && window.__render);
  await p.addStyleTag({ content: '.stage{display:block!important}.pad{opacity:1!important;animation:none!important}' });
  await p.waitForTimeout(300);
  return p;
}
const inscription = (p) => p.evaluate(() => {
  document.body.classList.add('standalone'); try { localStorage.setItem('ti_installee', '1'); } catch (_) {} const sp = document.getElementById('splash'); if (sp) sp.style.display = 'none';
  const br = document.querySelector('aside.brief'); if (br) br.style.display = 'none';
  const S = window.__S; S.lang = 'fr'; S.onboarded = false; S.guest = false; S.demoMode = false; S.persona = 'client';
  S.account = null; S.authView = 'signup'; S.onbStep = 1;
  S.clientForm = { name: '', email: '', zone: 'Gustavia', password: '', password2: '', photo: '' }; window.__render();
  const c = document.querySelector('[data-cf="name"]'); if (c) c.closest('.card').scrollIntoView({ block: 'start' }); window.scrollBy(0, -10);
});
const remplacer = (p, html) => p.evaluate((html) => {
  const champ = document.querySelector('[data-cf="name"]').closest('.field');
  const d = document.createElement('div'); d.innerHTML = html; champ.replaceWith(...d.childNodes);
}, html);
const NOM = (prenom, nom, erreur) => `
  <div class="row" style="gap:10px;align-items:flex-start">
    <div class="field" style="flex:1;min-width:0${erreur ? ';margin-bottom:6px' : ''}"><label>Prénom</label><input class="txt" value="${prenom}" placeholder="Prénom"${erreur ? ' style="border-color:var(--coral-deep)"' : ''}></div>
    <div class="field" style="flex:1;min-width:0${erreur ? ';margin-bottom:6px' : ''}"><label>Nom</label><input class="txt" value="${nom}" placeholder="Nom"></div>
  </div>
  ${erreur ? '<p class="mini" style="margin:0 0 16px;color:var(--coral-deep);font-weight:650;line-height:1.45">Indiquez votre vrai prénom : il figure sur vos factures.</p>' : ''}`;
const TEL = `<div class="field"><label>Téléphone <span style="color:var(--muted);font-weight:500">(facultatif)</span></label><input class="txt" placeholder="+590 690 00 00 00"><p class="mini" style="margin-top:5px">Pour que le prestataire puisse vous joindre le jour du rendez-vous.</p></div>`;
const clip = (p) => p.evaluate(() => { const c = document.querySelector('.card .photo-pick, .card [data-cf="email"]').closest('.card'); const r = c.getBoundingClientRect();
  return { x: 0, y: Math.max(0, r.top - 70), width: 390, height: Math.min(1050, r.height + 80) }; });

(async () => {
  fs.mkdirSync(SORTIE, { recursive: true });
  const b = await chromium.launch(o);
  // 1. Inscription
  let p = await ouvrir(b); await inscription(p);
  await p.screenshot({ path: path.join(SORTIE, '1-avant-inscription.png'), clip: await clip(p) });
  await remplacer(p, NOM('', '', false));
  await p.screenshot({ path: path.join(SORTIE, '1-apres-inscription.png'), clip: await clip(p) });
  await p.close(); p = await ouvrir(b); await inscription(p);
  await remplacer(p, NOM('sugillan0806', '', true));
  await p.screenshot({ path: path.join(SORTIE, '1-apres-inscription-refus.png'), clip: await clip(p) });
  await p.close(); p = await ouvrir(b); await inscription(p);
  await remplacer(p, NOM('', '', false) + TEL);
  await p.screenshot({ path: path.join(SORTIE, '1-variante-avec-telephone.png'), clip: await clip(p) });
  await p.close();
  // 2. Compte déjà créé : la feuille, une fois, à la première commande confirmée.
  p = await ouvrir(b, 844);
  await p.evaluate(() => {
    document.body.classList.add('standalone'); const sp = document.getElementById('splash'); if (sp) sp.style.display = 'none';
    const S = window.__S; S.lang = 'fr'; S.onboarded = true; S.guest = false; S.demoMode = false; S.persona = 'client'; S.authView = null;
    S.account = { name: 'sugillan0806', email: 'sugillan0806@exemple.fr', uid: 'g1', role: 'client' };
    S.clientNav = 'home'; S.mission = null; S.draft = window.__newMission ? window.__newMission('menage') : null; if (S.draft) { S.draft.svcName = 'Ménage'; S.draft.svc = 'menage'; } window.__render();
    const w = document.createElement('div'); w.className = 'sheet-back';
    w.innerHTML = `<div class="sheet" style="padding:16px 18px calc(18px + env(safe-area-inset-bottom))">
      <div class="h-hello" style="font-size:20px;margin-top:4px">Votre prénom et votre nom</div>
      <p class="mini" style="margin-top:6px;line-height:1.5">Ils figurent sur vos factures. Le prestataire ne voit que votre prénom.</p>
      <div class="row" style="gap:10px;margin-top:14px;align-items:flex-start">
        <div class="field" style="flex:1;min-width:0"><label>Prénom</label><input class="txt" value="Guillaume"></div>
        <div class="field" style="flex:1;min-width:0"><label>Nom</label><input class="txt" value="" placeholder="Nom"></div></div>
      <button class="btn primary" style="margin-top:6px">Enregistrer et confirmer</button></div>`;
    document.body.appendChild(w);
  });
  await p.waitForTimeout(400);
  await p.screenshot({ path: path.join(SORTIE, '2-apres-nom-a-la-commande.png') });
  // 2 bis. La même feuille avec le téléphone (Google ne le donne pas).
  await p.evaluate(() => {
    const sh = document.querySelector('.sheet'); const bt = sh.querySelector('.btn.primary');
    const d = document.createElement('div');
    d.innerHTML = `<div class="field" style="margin-top:2px"><label>Téléphone</label><div class="row" style="gap:8px"><select class="txt" style="flex:0 0 96px"><option>+590</option></select><input class="txt" style="flex:1;min-width:0" placeholder="690 00 00 00"></div><p class="mini" style="margin-top:5px">Pour que le prestataire puisse vous joindre le jour du rendez-vous.</p></div>`;
    sh.insertBefore(d.firstChild, bt);
    sh.querySelector('p.mini').textContent = 'Vos prénom et nom figurent sur vos factures. Le prestataire ne voit que votre prénom.';
    sh.querySelector('.h-hello').textContent = 'Vos coordonnées';
  });
  await p.waitForTimeout(200);
  await p.screenshot({ path: path.join(SORTIE, '2-variante-avec-telephone.png') });
  await p.close();
  // 3. Le profil : « Prénom & nom » devient deux champs, pour tous les comptes.
  p = await ouvrir(b, 900);
  const profil = () => p.evaluate(() => {
    document.body.classList.add('standalone'); const sp = document.getElementById('splash'); if (sp) sp.style.display = 'none';
    const S = window.__S; S.lang = 'fr'; S.onboarded = true; S.guest = false; S.demoMode = false; S.persona = 'client'; S.authView = null;
    S.account = { name: 'Guillaume', email: 'guillaume@exemple.fr', uid: 'g1', role: 'client', zone: 'Gustavia', phone: '' };
    S.clientNav = 'account'; S.mission = null; S.draft = null;
    S.profileForm = { name: 'Guillaume', email: 'guillaume@exemple.fr', phone: '', zone: 'Gustavia', photo: '' }; window.__render(); window.scrollTo(0, 0); });
  await profil(); await p.waitForTimeout(300);
  await p.screenshot({ path: path.join(SORTIE, '3-avant-profil.png'), clip: { x: 0, y: 0, width: 390, height: 860 } });
  await p.evaluate(() => {
    const champ = document.querySelector('[data-pf2="name"]').closest('.field');
    const d = document.createElement('div');
    d.innerHTML = `<div class="row" style="gap:10px;align-items:flex-start">
      <div class="field" style="flex:1;min-width:0"><label>Prénom</label><input class="txt" value="Guillaume" placeholder="Prénom"></div>
      <div class="field" style="flex:1;min-width:0"><label>Nom</label><input class="txt" value="" placeholder="Nom"></div></div>`;
    champ.replaceWith(...d.childNodes);
    const sub = document.querySelector('.pad .sub'); if (sub) sub.textContent = 'Vos prénom et nom figurent sur vos factures. L’e-mail sert d’identifiant de connexion.';
  });
  await p.waitForTimeout(200);
  await p.screenshot({ path: path.join(SORTIE, '3-apres-profil.png'), clip: { x: 0, y: 0, width: 390, height: 860 } });
  await b.close();
  console.log('maquettes : ' + SORTIE);
})().catch((e) => { console.error(e); process.exit(1); });
