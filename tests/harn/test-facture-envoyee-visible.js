/* UNE FACTURE ENVOYÉE AU CLIENT SE VOIT CHEZ SON PRESTATAIRE (l'éditeur, 30/11/2026).
   Cas réel : prestation reprise, la cliente valide, débit par mandat, facture envoyée
   par e-mail — et « Factures par artisan » ne la montrait pas, faute de rapprochement
   Mollie. La facture PARAÎT ; les COMPTES restent calqués sur Mollie.
   A. la carte de la prestataire (une seule facture, pas encore encaissée) est là ;
   B. sa facture est dans « Factures prestations », signalée « hors comptes » ;
   C. le document s'ouvre, sans « Rembourser » (rien d'encaissé à rendre) ;
   D. les comptes n'additionnent que l'encaissé (justificatif, facture de commission) ;
   E. contrôle : une écriture SANS numéro de facture ni encaissement reste absente,
      une facture encaissée garde son « Rembourser ». */
const fs = require('fs'), path = require('path');
const { chromium } = require('playwright-core');
const RACINE = path.resolve(__dirname, '..', '..');
const o = { headless: true }; if (fs.existsSync('/opt/pw-browsers/chromium')) o.executablePath = '/opt/pw-browsers/chromium';
let f = 0; const ok = (c, l) => { if (c) console.log('  ✓ ' + l); else { f++; console.log('  ✗ ÉCHEC : ' + l); } };
(async () => {
  const b = await chromium.launch(o);
  const p = await b.newPage({ viewport: { width: 390, height: 1400 } });
  const errs = []; p.on('pageerror', (e) => errs.push(e.message));
  await p.route('**/*', (r) => /gstatic|googleapis|firebase|cloudfunctions|google\.com/.test(r.request().url()) ? r.abort() : r.continue());
  await p.goto('file://' + path.join(RACINE, 'tests/harn/app.html'));
  await p.waitForFunction(() => window.__S && window.__render && window.__setFB);
  await p.addStyleTag({ content: '.stage{display:block!important}.pad{opacity:1!important;animation:none!important}' });
  const scene = (fact) => p.evaluate((fact) => {
    window.__setFB({ auth: { currentUser: { uid: 'adm', email: 'contact@ti-services.fr' } }, db: {},
      f: { doc: () => ({}), setDoc: () => Promise.resolve(), collection: () => ({}), onSnapshot: () => (() => {}) },
      fn: { httpsCallable: () => () => new Promise(() => {}) }, functions: {} });
    document.body.classList.add('standalone');
    const sp = document.getElementById('splash'); if (sp) sp.style.display = 'none';
    const S = window.__S;
    S.lang = 'fr'; S.onboarded = true; S.demoMode = false; S.persona = 'admin'; S.mission = null;
    S.account = { name: 'Admin', email: 'contact@ti-services.fr', uid: 'adm', role: 'admin' };
    const AUJ = new Date().toISOString().slice(0, 10);
    const ent = (reqId, uid, nom, invNo, base, enc, extra) => Object.assign({ reqId, providerUid: uid, providerName: nom,
      service: 'menage', serviceName: 'Ménage', clientName: 'Cécile', dateISO: AUJ, grossTotal: base, base,
      commissionPct: 20, commissionAmount: base * 0.2, netAmount: base * 0.8, invNo, mollieEncaisse: enc,
      molliePaymentId: 'tr_' + reqId, mollieVerifie: true, mollieStatus: enc ? 'paid' : 'canceled', unit: 'h', hours: 4, rate: base / 4 }, extra || {});
    S.adminLedger = [
      ent('r1', 'pro1', 'Laure', '2026-0101', 100, true),
      ent('r1b', 'pro1', 'Laure', '2026-0102', 50, false),
      ent('rk', 'karla', 'Karla', '2026-0110', 112, false, { mollieVerifie: false }),
      ent('rx', 'pro3', 'Fantôme', '', 80, false)];
    S.adminArtisans = [{ id: 'pro1', uid: 'pro1', name: 'Laure', siret: '1', type: 'entreprise', history: [] },
      { id: 'karla', uid: 'karla', name: 'Karla', siret: '2', type: 'entreprise', history: [] }];
    S.admin = { view: 'fact', sel: null, fact: fact };
    S._fold = { 'f-art': true, 'f-acc': true };
    let leve = ''; try { window.__render(); } catch (e) { leve = e.message || String(e); }
    const v = document.getElementById('view');
    const T = (el) => (el ? el.textContent : '').replace(/\s+/g, ' ');
    const carte = (id) => { const bt = v.querySelector('[data-adm="fact-mandat:' + id + '"]'); return bt ? T(bt.closest('.card')) : null; };
    return { leve, txt: T(v), karla: carte('karla'), laure: carte('pro1'), fantome: carte('pro3'),
      attente: Array.from(v.querySelectorAll('[data-fact-attente]')).map((e) => e.getAttribute('data-fact-attente')),
      docs: Array.from(v.querySelectorAll('[data-adm^="fact-doc"]')).map((e) => e.getAttribute('data-adm')),
      doc: !!v.querySelector('#invoiceDoc') };
  }, fact);

  console.log('A — la carte de la prestataire');
  const A = await scene({});
  ok(!A.leve, 'la console se dessine' + (A.leve ? ' (' + A.leve + ')' : ''));
  ok(!!A.karla, 'Karla est dans « Factures par artisan »');
  ok(!!A.karla && /1 facture envoyée pas encore encaissée par Mollie, hors comptes/.test(A.karla), 'sa carte dit « 1 facture envoyée pas encore encaissée par Mollie, hors comptes »');
  ok(!!A.karla && /CA 0,00/.test(A.karla), 'et rien n’est additionné à son CA (' + (A.karla || '').slice(0, 80) + ')');

  console.log('B — sa facture de prestation');
  const B = await scene({ art: 'karla', mode: 'mandat' });
  ok(B.docs.length === 1 && /2026-0110/.test(B.docs[0] || ''), 'la facture 2026-0110 est listée (' + B.docs.join(',') + ')');
  ok(B.attente.indexOf('2026-0110') >= 0 && /hors comptes/.test(B.txt), 'signalée pas encore encaissée, hors comptes');

  console.log('C — le document');
  const C = await scene({ art: 'karla', mode: 'doc', inv: '2026-0110' });
  ok(C.doc && /2026-0110/.test(C.txt) && /112,00/.test(C.txt), 'il s’ouvre, avec son numéro et son montant');
  ok(!/Rembourser le client/.test(C.txt) && /hors comptes/.test(C.txt), 'sans « Rembourser », avec le bandeau hors comptes');
  ok(/Saint-Barthélemy/.test(C.txt) && !/Saint-Barthélemy, Saint-Barthélemy/.test(C.txt), 'lieu du client sans quartier : « Saint-Barthélemy » une seule fois');

  console.log('D — les comptes restent calqués sur Mollie');
  const D = await scene({ art: 'pro1', mode: 'comm' });
  ok(D.doc && /Total commission \(1 mission\)/.test(D.txt) && /20,00/.test(D.txt), 'facture de commission de Laure : 1 mission, 20,00 €');
  ok(!/2026-0102|50,00/.test(D.txt.replace(/150,00/g, '')), 'la facture non encaissée n’y figure pas');
  ok(!!A.laure && /1 mission/.test(A.laure) && /CA 100,00/.test(A.laure) && /1 facture envoyée/.test(A.laure), 'carte de Laure : CA 100,00 (encaissé seul) + 1 facture en attente');
  ok(/Commissions encaissées \(produit\) ?20,00/.test(A.txt), 'justificatif : commissions 20,00 € seulement (' + ((A.txt.match(/Commissions encaiss.{0,40}/) || [''])[0]) + ')');

  console.log('E — contrôles');
  ok(A.fantome === null, 'une écriture sans facture ni encaissement reste absente');
  const E = await scene({ art: 'pro1', mode: 'doc', inv: '2026-0101' });
  ok(/Rembourser le client/.test(E.txt), 'une facture encaissée garde « Rembourser le client »');
  ok(!errs.length, 'aucune erreur JS' + (errs.length ? ' : ' + errs.slice(0, 2).join(' | ') : ''));
  await b.close();
  console.log(f ? f + ' ÉCHEC(S)' : 'TOUT EST VERT');
  process.exit(f ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
