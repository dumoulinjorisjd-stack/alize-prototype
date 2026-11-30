/* « SAINT-BARTHÉLEMY EN DOUBLE » (l'éditeur, 30/11/2026). La ligne « lieu » du client
   sur une facture : quartier connu → « Gustavia, Saint-Barthélemy » ; inconnu →
   « Saint-Barthélemy » seul (ni doublon, ni virgule orpheline). Mesuré sur la facture
   du PRESTATAIRE (la console l'est dans test-facture-envoyee-visible.js), et le nom du
   client y est désormais échappé.
   A. sans quartier ; B. avec quartier (contrôle) ; C. nom de client piégé → texte. */
const fs = require('fs'), path = require('path');
const { chromium } = require('playwright-core');
const RACINE = path.resolve(__dirname, '..', '..');
const o = { headless: true }; if (fs.existsSync('/opt/pw-browsers/chromium')) o.executablePath = '/opt/pw-browsers/chromium';
let f = 0; const ok = (c, l) => { if (c) console.log('  ✓ ' + l); else { f++; console.log('  ✗ ÉCHEC : ' + l); } };
(async () => {
  const b = await chromium.launch(o);
  const p = await b.newPage({ viewport: { width: 390, height: 1300 } });
  const errs = []; p.on('pageerror', (e) => errs.push(e.message));
  await p.route('**/*', (r) => /gstatic|googleapis|firebase|cloudfunctions|google\.com/.test(r.request().url()) ? r.abort() : r.continue());
  await p.goto('file://' + path.join(RACINE, 'tests/harn/app.html'));
  await p.waitForFunction(() => window.__S && window.__render);
  const facture = (h) => p.evaluate(async (h) => {
    const S = window.__S; S.lang = 'fr'; S.onboarded = true; S.demoMode = false; S.guest = false; S.persona = 'pro'; S.proStatus = 'approved';
    S.proHistory = [Object.assign({ id: 'h1', dateISO: '2026-11-25', svc: 'menage', client: 'Cécile', duration: 4, unit: 'h', rate: 28, amount: 112, commPct: 20, commission: 22.4, net: 89.6, invNo: '2026-0110', paidVia: 'carte' }, h)];
    S.invoiceId = 'h1';
    let leve = ''; try { window.__render(); } catch (e) { leve = e.message || String(e); }
    await new Promise((r) => setTimeout(r, 50));
    const d = document.querySelector('#invoiceDoc'); const l = document.querySelector('[data-lieu-client]');
    return { leve, doc: !!d, txt: d ? d.textContent.replace(/\s+/g, ' ') : '', lieu: l ? l.textContent.trim() : null, img: d ? d.querySelectorAll('img[src="x"]').length : -1,
      pwn: !!window.__pwn, nom: d ? (d.textContent.match(/<img[^>]*>/) || [''])[0] : '' };
  }, h);
  console.log('A — quartier inconnu');
  const A = await facture({ clientFull: 'Cécile Exemple', clientZone: '' });
  ok(A.doc && !A.leve, 'la facture du prestataire s’ouvre' + (A.leve ? ' (' + A.leve + ')' : ''));
  ok(A.lieu === 'Saint-Barthélemy', 'lieu : « Saint-Barthélemy » seul (« ' + A.lieu + ' »)');
  console.log('B — quartier connu (contrôle)');
  const B = await facture({ clientFull: 'Cécile Exemple', clientZone: 'Gustavia' });
  ok(/Gustavia, Saint-Barthélemy/.test(B.txt) && !/Saint-Barthélemy, Saint-Barthélemy/.test(B.txt), 'lieu : « Gustavia, Saint-Barthélemy »');
  console.log('C — nom de client piégé');
  const C = await facture({ clientFull: '<img src=x onerror=window.__pwn=1>', clientZone: '' });
  ok(C.img === 0 && !C.pwn && /<img/.test(C.nom), 'affiché comme du texte, rien n’est exécuté');
  ok(!errs.length, 'aucune erreur JS' + (errs.length ? ' : ' + errs.slice(0, 2).join(' | ') : ''));
  await b.close();
  console.log(f ? f + ' ÉCHEC(S)' : 'TOUT EST VERT');
  process.exit(f ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
