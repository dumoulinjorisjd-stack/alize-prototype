/* VERSEMENTS BLOQUÉS : QUI, QUAND, ET CE QUI EST REMBOURSÉ (l'éditeur, 30/11/2026).
   Deux ménages de Cécile chez Karla (25 et 30 nov.) donnaient deux lignes identiques,
   lues comme un doublon ; et « Rembourser » visait l'empreinte annulée d'une commande
   reprise, réglée par son second paiement.
   Les Cloud Functions sont EXÉCUTÉES (Firebase et Mollie simulés en mémoire), pas lues.
   A. les règles pures ; B. refundOrder rembourse le second paiement d'une commande
   reprise, et la sort des versements ; C. un geste commercial la laisse due (contrôle) ;
   D. payoutRetry : chaque ligne dit le client et la date, « Ménage » sans « Prestation · »,
   et une commande remboursée « non faite » auparavant n'y revient pas ;
   E. la console affiche qui et quand. */
const fs = require('fs'), path = require('path');
const RACINE = path.resolve(__dirname, '..', '..');
let f = 0; const ok = (c, l) => { if (c) console.log('  ✓ ' + l); else { f++; console.log('  ✗ ÉCHEC : ' + l); } };
const IRR = require(path.join(RACINE, 'functions', 'versement-irroutable.js'));

console.log('A — les règles');
ok(typeof IRR.rembourseeNonFaite === 'function' && IRR.rembourseeNonFaite([{ motif: 'non_faite', montant: 112 }], 112), 'rendue en totalité comme non faite : rien à verser');
ok(typeof IRR.rembourseeNonFaite === 'function' && !IRR.rembourseeNonFaite([{ motif: 'geste', montant: 112 }], 112), 'geste commercial : le prestataire garde sa part');
ok(typeof IRR.rembourseeNonFaite === 'function' && !IRR.rembourseeNonFaite([{ motif: 'non_faite', montant: 50 }], 112) && !IRR.rembourseeNonFaite([{ motif: 'non_faite', montant: 112 }], 0), 'partiel, ou montant inconnu : on ne conclut rien');
const pr = typeof IRR.paiementARembourser === 'function' ? IRR.paiementARembourser : () => null;
ok((pr({ id: 'tr_e', statut: 'canceled' }, { id: 'tr_m', statut: 'paid' }) || {}).id === 'tr_m', 'empreinte annulée, second payé : on rembourse le second');
ok((pr({ id: 'tr_e', statut: 'paid' }, { id: 'tr_m', statut: 'paid' }) || {}).id === 'tr_e', 'empreinte débitée : on la rembourse d’abord (contrôle)');

const { FX, col, MOLLIE, appeler } = require('./fonctions-simulees.js').charger(RACINE);

const commande = (id, o) => { col('requests')[id] = Object.assign({ clientUid: 'cec', clientName: 'Cécile', providerUid: 'karla', providerName: 'Karla Barbosa',
  service: 'menage', serviceName: 'Ménage', status: 'paid', commissionSettled: true }, o);
  col('ledger')[id] = { type: 'commission', reqId: id, grossTotal: 112, base: 112, netAmount: 106.4, commissionAmount: 5.6, providerUid: 'karla', providerName: 'Karla Barbosa',
    clientName: 'Cécile', serviceName: 'Ménage', invNo: o.saleInvoiceNo, molliePayout: o.molliePayout, complementPayout: o.complementPayout }; };

(async () => {
  console.log('B — rembourser une commande reprise (second paiement)');
  MOLLIE.payments.tr_e2 = { id: 'tr_e2', status: 'canceled', amount: { value: '112.00' } };
  MOLLIE.payments.tr_m2 = { id: 'tr_m2', status: 'paid', amount: { value: '112.00' } };
  commande('r2', { saleInvoiceNo: '2026-D-0002', molliePaymentId: 'tr_e2', molliePayout: 'sans-objet', complementPaymentId: 'tr_m2', complementStatus: 'paye',
    complementMotif: 'hors-session', complementAmount: 112, complementPayout: 'unrouted', complementNet: 106.4, dateISO: '2026-11-25', doneProAt: Date.parse('2026-11-30T14:00:00-04:00') });
  const B = await appeler('refundOrder', { reqId: 'r2', motif: 'non_faite' });
  ok(!B.e && MOLLIE.refunds.length === 1 && MOLLIE.refunds[0].payment === 'tr_m2' && MOLLIE.refunds[0].amount === '112.00',
    'Mollie rembourse 112,00 € sur le SECOND paiement (' + (B.e || JSON.stringify(MOLLIE.refunds)) + ')');
  ok(col('requests').r2.complementPayout === 'sans-objet' && col('ledger').r2.complementPayout === 'sans-objet', 'son versement passe « sans-objet », demande ET registre (' + col('requests').r2.complementPayout + ')');

  console.log('C — un geste commercial laisse le versement dû (contrôle)');
  MOLLIE.payments.tr_e3 = { id: 'tr_e3', status: 'canceled', amount: { value: '112.00' } };
  MOLLIE.payments.tr_m3 = { id: 'tr_m3', status: 'paid', amount: { value: '112.00' } };
  commande('r3', { saleInvoiceNo: '2026-D-0003', molliePaymentId: 'tr_e3', molliePayout: 'sans-objet', complementPaymentId: 'tr_m3', complementStatus: 'paye',
    complementMotif: 'hors-session', complementAmount: 112, complementPayout: 'unrouted', complementNet: 106.4, dateISO: '2026-11-26' });
  const C = await appeler('refundOrder', { reqId: 'r3', motif: 'geste' });
  ok(!C.e && col('requests').r3.complementPayout === 'unrouted', 'remboursé en geste : la part de Karla reste due (' + (C.e || col('requests').r3.complementPayout) + ')');
  delete col('requests').r3; delete col('ledger').r3;

  console.log('D — l’inventaire des versements bloqués');
  MOLLIE.payments.tr_e1 = { id: 'tr_e1', status: 'paid', amount: { value: '112.00' } };
  commande('r1', { saleInvoiceNo: '2026-D-0001', molliePaymentId: 'tr_e1', molliePayout: 'unrouted', molliePayoutNet: 106.4, dateISO: '2026-11-25', doneProAt: Date.parse('2026-11-25T12:00:00-04:00') });
  MOLLIE.payments.tr_e4 = { id: 'tr_e4', status: 'canceled', amount: { value: '112.00' } };
  MOLLIE.payments.tr_m4 = { id: 'tr_m4', status: 'paid', amount: { value: '112.00' } };
  commande('r4', { saleInvoiceNo: '2026-D-0004', molliePaymentId: 'tr_e4', molliePayout: 'sans-objet', complementPaymentId: 'tr_m4', complementStatus: 'paye',
    complementMotif: 'hors-session', complementAmount: 112, complementPayout: 'unrouted', complementNet: 106.4, dateISO: '2026-11-30', doneProAt: Date.parse('2026-11-30T14:00:00-04:00') });
  // r5 : remboursée « non faite » AVANT ce lot (versement resté « unrouted »).
  MOLLIE.payments.tr_e5 = { id: 'tr_e5', status: 'paid', amount: { value: '112.00' } };
  commande('r5', { saleInvoiceNo: '2026-D-0005', molliePaymentId: 'tr_e5', molliePayout: 'unrouted', molliePayoutNet: 106.4, dateISO: '2026-11-20',
    refundedTotal: 112, refunds: [{ montant: 112, motif: 'non_faite' }] });
  col('requests').r2.complementPayout = 'unrouted'; col('ledger').r2.complementPayout = 'unrouted';   // r2 aussi : déjà remboursée
  const D = await appeler('payoutRetry', { action: 'list' });
  const L = (D.r && D.r.bloques) || [];
  const l1 = L.find((x) => x.reqId === 'r1') || {}, l4 = L.find((x) => x.reqId === 'c~r4') || {};
  ok(!D.e && l1.clientName === 'Cécile' && l1.datePresta === '2026-11-25', 'ligne D-0001 : Cécile, prestation du 2026-11-25 (' + (D.e || JSON.stringify({ c: l1.clientName, d: l1.datePresta })) + ')');
  ok(l4.clientName === 'Cécile' && l4.datePresta === '2026-11-30', 'ligne D-0004 (second paiement) : Cécile, 2026-11-30 (' + JSON.stringify({ c: l4.clientName, d: l4.datePresta }) + ')');
  ok(l4.serviceName === 'Ménage', 'la prestation portée par le second paiement s’appelle « Ménage » (« ' + l4.serviceName + ' »)');
  ok(!L.some((x) => /r5|r2/.test(x.reqId)), 'remboursées « non faite » (avant ce lot, ou par lui) : absentes de la liste (' + L.map((x) => x.reqId).join(',') + ')');
  ok(col('requests').r5.molliePayout === 'sans-objet' && col('ledger').r5.molliePayout === 'sans-objet' && D.r && D.r.rembourses >= 1, 'r5 rangée « sans-objet » des deux côtés, et comptée (' + (D.r && D.r.rembourses) + ')');

  console.log('E — la console');
  const { chromium } = require('playwright-core');
  const o = { headless: true }; if (fs.existsSync('/opt/pw-browsers/chromium')) o.executablePath = '/opt/pw-browsers/chromium';
  const b = await chromium.launch(o);
  const p = await (await b.newContext({ viewport: { width: 390, height: 2000 }, serviceWorkers: 'block' })).newPage();
  const errs = []; p.on('pageerror', (e) => errs.push(e.message));
  await p.route('**/*', (r) => /gstatic|googleapis|firebase|cloudfunctions|google\.com/.test(r.request().url()) ? r.abort() : r.continue());
  await p.goto('file://' + path.join(RACINE, 'tests', 'harn', 'app.html')); await p.waitForFunction(() => window.__S && window.__render);
  const ecran = (list) => p.evaluate((list) => { const S = window.__S; S.onboarded = true; S.guest = false; S.persona = 'admin'; S.lang = 'fr'; S.demoMode = false; S.mission = null;
    S.admin = { view: 'fact', sel: null, fact: null, factQ: '' }; S._fold = { 'f-vers': true }; S.adminOrph = { loaded: false, list: [] };
    S.adminVers = { loaded: true, list, rembourses: 1 }; S.adminLedger = []; window.__render();
    const v = document.getElementById('view');
    return { qui: [...v.querySelectorAll('[data-vers-qui]')].map((e) => e.textContent.trim()), remb: (v.querySelector('[data-vers-rembourses]') || {}).textContent || '' }; }, list);
  const E = await ecran(L);
  // Comme sa voisine « empreintes expirées », la ligne paraît quand il ne reste rien à verser.
  const E0 = await ecran([]);
  ok(E.qui.indexOf('Cécile · prestation du 25 nov. 2026') >= 0 && E.qui.indexOf('Cécile · prestation du 30 nov. 2026') >= 0, 'chaque ligne dit qui et quand (' + E.qui.join(' | ') + ')');
  ok(/1 commande remboursée en totalité comme non faite/.test(E0.remb), 'et la carte dit ce qu’elle a rangé');
  ok(!errs.length, 'aucune erreur JS' + (errs.length ? ' : ' + errs.slice(0, 2).join(' | ') : ''));
  await b.close();
  console.log(f ? f + ' ÉCHEC(S)' : 'TOUT EST VERT');
  process.exit(f ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
