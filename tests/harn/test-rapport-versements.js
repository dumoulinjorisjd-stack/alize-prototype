/* LE RAPPORT DU MATIN DIT LA MÊME CHOSE QUE LA CONSOLE (l'éditeur, 02/12/2026).
   « Versements artisan à régulariser » appelait « supplément » le ménage du 30 nov. de
   Cécile (prestation entière, réglée par le second paiement), ne datait rien, affichait
   112,00 € (payé par la cliente) sur une ligne et 106,40 € (dû à Karla) sur l'autre, et
   conseillait de « re-router » des paiements que Mollie ne versera jamais.
   La tâche planifiée est EXÉCUTÉE (Firebase et Mollie simulés) ; on lit l'e-mail écrit.
   A. la règle du geste ; B. le ménage du 25 (empreinte, aucun compte Mollie) ;
   C. le ménage du 30 (second paiement) ; D. un refus passager se retente (contrôle) ;
   E. le paragraphe ne conseille plus de re-router. */
const path = require('path');
const RACINE = path.resolve(__dirname, '..', '..');
let f = 0; const ok = (c, l) => { if (c) console.log('  ✓ ' + l); else { f++; console.log('  ✗ ÉCHEC : ' + l); } };
const IRR = require(path.join(RACINE, 'functions', 'versement-irroutable.js'));

console.log('A — le geste, selon la cause');
const G = typeof IRR.gesteVersement === 'function' ? IRR.gesteVersement : () => ({});
ok(G({ issue: 'no_org' }).geste === 'main', 'aucun compte Mollie au paiement : à virer à la main');
ok(G({ motif: 'HTTP 404, Payment not found' }).geste === 'main', '« Payment not found » : à virer à la main');
ok(G({ issue: 'liaison_posterieure' }).geste === 'main', 'compte relié après le paiement : à virer à la main');
ok(G({ motif: 'HTTP 503, Service Unavailable' }).geste === 'reessayer', 'un refus passager : à réessayer (contrôle)');

const { col, planifie } = require('./fonctions-simulees.js').charger(RACINE);
const base = { clientUid: 'cec', clientName: 'Cécile', providerUid: 'karla', providerName: 'Karla Barbosa', service: 'menage', serviceName: 'Ménage', status: 'paid', total: 112 };
col('requests').r1 = Object.assign({}, base, { molliePayout: 'unrouted', molliePayoutIssue: 'no_org', dateISO: '2026-11-25', doneProAt: Date.parse('2026-11-25T12:00:00-04:00') });
col('ledger').r1 = { netAmount: 106.4, grossTotal: 112 };
col('requests').r2 = Object.assign({}, base, { molliePayout: 'sans-objet', complementPayout: 'unrouted', complementMotif: 'hors-session', complementAmount: 112, complementNet: 106.4,
  complementPayoutMotif: 'HTTP 404, Payment not found', dateISO: '2026-11-25', doneProAt: Date.parse('2026-11-30T14:00:00-04:00') });
col('requests').r3 = Object.assign({}, base, { clientName: 'Joris', providerName: 'Laureguyon', total: 28, molliePayout: 'unrouted', molliePayoutNet: 25.2, molliePayoutMotif: 'HTTP 503, Service Unavailable', dateISO: '2026-11-10' });

(async () => {
  const R = await planifie('paymentReconciliation');
  const mails = Object.values(col('mail'));
  const html = (mails[0] && mails[0].message && mails[0].message.html) || (mails[0] && mails[0].html) || '';
  const sec = (html.split('<h3>').find((x) => /Versements prestataires à régulariser/.test(x)) || '');
  const li = sec.split('<li>').slice(1);
  const de = (id) => (li.find((x) => x.indexOf('<code>' + id + '</code>') >= 0) || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  ok(!R.e && mails.length === 1 && li.length === 3, 'l’e-mail part, avec 3 versements (' + (R.e || mails.length + ' e-mail, ' + li.length + ' lignes') + ')');
  console.log('B — le ménage du 25 (empreinte)');
  const b = de('r1');
  ok(/Ménage du 25 novembre 2026/.test(b) && /106,40 € dû au prestataire/.test(b) && !/112,00/.test(b), 'daté, net dû 106,40 € (« ' + b.slice(0, 90) + ' »)');
  ok(/aucun compte Mollie connecté au moment du paiement/.test(b) && /à virer à la main/.test(b), 'cause et geste : à virer à la main');
  console.log('C — le ménage du 30 (second paiement)');
  const c = de('r2');
  ok(/Ménage du 30 novembre 2026/.test(c) && !/supplément|Prestation ·/i.test(c), '« Ménage du 30 novembre 2026 », plus de « supplément » (« ' + c.slice(0, 90) + ' »)');
  ok(/106,40 € dû au prestataire/.test(c) && /Payment not found/.test(c) && /à virer à la main/.test(c), 'net 106,40 €, Payment not found : à virer à la main');
  console.log('D — un refus passager (contrôle)');
  const d = de('r3');
  ok(/25,20 € dû/.test(d) && /à réessayer depuis la console/.test(d), 'il se retente (« ' + d.slice(0, 120) + ' »)');
  console.log('E — le paragraphe');
  ok(!/re-router/.test(sec) && /Je l.ai versé à la main/.test(sec), 'plus de « re-router », le geste de la console est nommé');
  console.log(f ? f + ' ÉCHEC(S)' : 'TOUT EST VERT');
  process.exit(f ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
