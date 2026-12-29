/**
 * Cloud Functions Ti-Services.
 *
 * notifyAdminNewArtisan : à chaque nouveau dossier artisan « en attente »,
 * envoie une notification push (FCM Web Push) à tous les appareils de l'admin
 * enregistrés dans la collection `adminTokens` — même application fermée.
 *
 * Déploiement :
 *   cd functions && npm install
 *   firebase deploy --only functions
 * (nécessite le plan Blaze, déjà activé.)
 */
const {onDocumentCreated, onDocumentUpdated, onDocumentWritten, onDocumentDeleted, onDocumentUpdatedWithAuthContext} = require('firebase-functions/v2/firestore');
const {onRequest, onCall, HttpsError} = require('firebase-functions/v2/https');
const {onSchedule} = require('firebase-functions/v2/scheduler');
const {setGlobalOptions} = require('firebase-functions/v2');
const {defineSecret} = require('firebase-functions/params');
const crypto = require('crypto');
const {initializeApp} = require('firebase-admin/app');
const {getFirestore, FieldValue, Timestamp} = require('firebase-admin/firestore');
const {getMessaging} = require('firebase-admin/messaging');
const {getAuth} = require('firebase-admin/auth');

initializeApp();
setGlobalOptions({region: 'europe-west1', maxInstances: 5});

/* ============================================================================
 * E-MAIL — envoi RÉEL et observable (SMTP Infomaniak).
 *
 * Historique : toutes les fonctions écrivaient dans la collection Firestore
 * `mail` en comptant sur l'extension « Trigger Email from Firestore » pour
 * l'envoi. Si l'extension n'est pas installée / mal configurée (SMTP absent),
 * les messages s'empilent et RIEN ne part, sans erreur visible.
 *
 * Désormais : si le secret SMTP_PASS est défini, on envoie directement en SMTP
 * via la boîte contact@ti-services.fr (Infomaniak) et on journalise le résultat.
 * En cas d'échec — ou si le secret est absent — on retombe sur la collection
 * `mail` pour ne rien perdre. Pour activer :
 *   1) firebase functions:secrets:set SMTP_PASS   (= mot de passe de la boîte
 *      contact@ti-services.fr, ou un mot de passe d'application Infomaniak) ;
 *   2) redéployer les fonctions.
 * ==========================================================================*/
const SMTP_PASS = defineSecret('SMTP_PASS');
const SMTP_HOST = 'mail.infomaniak.com';
const SMTP_PORT = 465; // SSL/TLS
const MAIL_FROM_EMAIL = 'contact@ti-services.fr';
const MAIL_FROM_NAME = 'Ti-Services';
// Copie cachée systématique à Ti-Services. Un envoi SMTP ne laisse AUCUNE trace côté
// expéditeur — le dossier « Messages envoyés » d'une boîte n'est alimenté que par ce
// qu'on y dépose explicitement, et un serveur qui remet un message ne le fait pas.
// Cette copie tient donc lieu de journal : elle arrive dans la boîte de réception de
// contact@ti-services.fr (un filtre permet d'en faire un dossier dédié).
// Mettre à '' pour la désactiver.
const MAIL_BCC = 'contact@ti-services.fr';

// Les mots de passe d'application (Infomaniak, Google…) s'affichent souvent en
// groupes séparés par des espaces ; on retire tout espace au cas où il aurait été
// collé tel quel — un mot de passe d'application ne contient jamais d'espace.
function smtpPass() { return (process.env.SMTP_PASS || '').replace(/\s+/g, ''); }

let _mailTx = null;
function mailTransport() {
  const pass = smtpPass();
  if (!pass) return null;
  if (_mailTx) return _mailTx;
  const nodemailer = require('nodemailer');
  _mailTx = nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: true,
    auth: {user: MAIL_FROM_EMAIL, pass},
  });
  return _mailTx;
}

// Enveloppe pour la file d'attente : même copie cachée que l'envoi direct.
function withBcc(to, message) {
  const d = {to, message};
  if (MAIL_BCC && String(to).toLowerCase() !== MAIL_BCC) d.bcc = MAIL_BCC;
  return d;
}
// ============================================================================
// CHARTE E-MAIL — aucun message ne part « nu ». Les gabarits soignés (bienvenue,
// invitation…) portent déjà la charte complète (repérable à leur logo cid:tilogo) ;
// tout autre HTML est enveloppé ici dans le même écrin : bandeau dégradé, logo,
// nom Ti-Services, carte blanche, pied C.C.S. Branché DANS sendMail pour couvrir
// aussi les e-mails futurs.
let _tiLogoBuf;
function tiLogoAttachment() {
  if (_tiLogoBuf === undefined) {
    try { _tiLogoBuf = require('fs').readFileSync(require('path').join(__dirname, 'mail-logo.png')); } catch (_) { _tiLogoBuf = null; }
  }
  return _tiLogoBuf ? {filename: 'ti-services.png', content: _tiLogoBuf, cid: 'tilogo'} : null;
}
/* UN SEUL BOUTON, ET C'EST L'ENVELOPPE QUI LE DESSINE.
   Relevé en production (21/09/2026, capture) : l'e-mail « Un document pour être payé »
   arrivait avec DEUX « Ouvrir Ti-Services », l'un sous le texte, l'autre sous « Une
   question ? Répondez à cet e-mail » — de deux oranges différents, et menant à deux
   endroits différents (la page des missions pour l'un, la racine pour l'autre). Deux
   invitations à cliquer ne valent pas mieux qu'une : elles font hésiter, et celle qui
   mène au bon endroit n'est pas celle qu'on remarque.
   LA CAUSE N'EST PAS CET E-MAIL-LÀ. L'enveloppe pose son bouton SANS CONDITION, donc
   quiconque écrit un corps avec son propre bouton en obtient deux — c'est arrivé une
   fois, cela se reproduirait. Le corps DÉCLARE donc sa destination (`message.cta`) et
   l'enveloppe la dessine, une fois, dans la forme de la charte. Sans déclaration, le
   bouton par défaut ramène à l'application, comme avant.
   ET UN FILET : si un corps dessine quand même un bouton (une ancre en
   `display:inline-block`), l'enveloppe n'en ajoute pas un second. Un lien ORDINAIRE dans
   une phrase — « le détail est sur ti-services.fr » — n'est pas un bouton et ne compte
   pas : il ne se voit pas comme une action. */
function corpsPorteUnBouton(html) {
  return /<a\b[^>]*style="[^"]*display:\s*inline-block/i.test(String(html || ''));
}
/* DEUX MONDES, DEUX COULEURS — ET L'ENVELOPPE NE CONNAISSAIT QUE L'UN (23/09/2026).
   « Nous avions déterminé un code couleur pour les mails destinés au prestataire et un
   code couleur pour les clients ; j'ai l'impression que ce n'est pas respecté. » Exact,
   et la cause tient à l'endroit où la décision est prise : le gabarit de BIENVENUE sait à
   qui il écrit (`isPro`) et vire au teal pour un prestataire ; l'enveloppe COMMUNE, elle,
   était corail en dur. Or c'est elle qui habille tout le reste — attestation validée,
   métier validé, document réclamé par Mollie, nouvelle demande de mission : des messages
   qui ne partent QU'À des prestataires, et qui arrivaient tous dans la couleur du client.
   La couleur se décide donc AU MÊME ENDROIT que l'habillage, une fois pour toutes. */
const MAIL_COULEURS = {
  client: { c1: '#FF6A5B', c2: '#FF9F54' },
  pro: { c1: '#0FA896', c2: '#14C2A8' },
};
/* LA COULEUR SE LIT ICI, ELLE NE SE RECOPIE PAS. Six gabarits portent leur propre
   enveloppe (bienvenue, invitation, relance Mollie, profil validé, mot de passe) et
   chacun réécrivait ses hexadécimaux à la main : l'invitation avait fini avec un
   bandeau sarcelle et un logotype corail, dans le même e-mail. */
function mailPalette(pro) {
  const C = pro ? MAIL_COULEURS.pro : MAIL_COULEURS.client;
  return { c1: C.c1, c2: C.c2, btn: C.c1, dot: C.c1 };
}
/* LE BOUTON ET LE PIED SE LISENT ICI AUSSI — MÊME LEÇON QUE LA COULEUR (05/10/2026).
   « Il faut que les e-mails soient à la charte graphique des e-mails habituels. » Mesuré
   avant d'écrire : les six gabarits autonomes rendaient TROIS boutons différents pour la
   même action — 14 px / 12-26 / rayon 11 dans l'enveloppe commune, 15 px / 13-30 /
   rayon 12 dans la bienvenue, l'invitation et le mot de passe, 14 px / 11-24 dans la
   relance et le profil validé — et la relance Mollie n'avait ni le corps à 15 px, ni le
   pied crème au filet, ni la mention « Service édité par C.C.S ». La couleur avait déjà
   été ramenée à une source unique ; la FORME ne l'était pas, et elle a dérivé de la même
   façon, pour la même raison. On ne corrige donc pas six recopies, on retire ce qu'elles
   recopiaient : la charte, ce sont les e-mails ORDINAIRES, donc l'enveloppe commune — les
   écarts s'alignent sur elle, jamais l'inverse. */
/* DEUX RANGS, UNE SEULE FORME. `second` est le bouton de SECOND RANG — contour, fond
   blanc : il accompagne une action principale sans lui disputer le regard. Il gardait
   deux habits à lui, un corail d'alerte dans un e-mail sarcelle et un ambre assorti au
   bandeau « SOUS RÉSERVE », chacun avec sa taille et son rembourrage. La couleur y
   semblait porter un sens ; elle n'en portait pas — le sens est DANS le bloc qui entoure
   le bouton (le cadre, le bandeau, le texte), et il reste exactement où il est. Un
   bouton de la marque ne dit pas « tout va bien », il dit « c'est ici qu'on clique ».
   Les mêmes mesures que le premier rang : ce qui change est le rang, pas la géométrie. */
function mailBouton(href, label, pro, second) {
  const C = mailPalette(pro);
  const peau = second
    ? 'background:#ffffff;border:1.5px solid ' + C.c1 + ';color:' + C.c1
    : 'background:' + C.btn + ';color:#ffffff';
  return '<a href="' + escHtmlS(href) + '" style="display:inline-block;' + peau +
    ';text-decoration:none;font-weight:700;font-size:14px;padding:12px 26px;border-radius:11px">' +
    escHtmlS(label) + '</a>';
}
/* Le pied signe « L'équipe Ti-Services » et nomme l'éditeur. Deux ouvertures, et ni
   l'une ni l'autre n'est une dérive : `salut` est la formule de politesse qui précède la
   signature (« À très vite, »), une ATTENTION que quatre gabarits portaient déjà et
   qu'on ne retire pas en uniformisant ; `ajout` porte ce qu'UN gabarit doit dire en plus
   — l'adresse postale de la relance, qui est une mention commerciale et ne se perd pas
   en chemin. On unifie l'ALLURE, on n'efface pas ce que quelqu'un a mis là. */
function mailPied(salut, ajout) {
  return '<tr><td style="padding:16px 30px;border-top:1px solid #efeae4;background:#FBF7F4">' +
    '<div style="font-size:12px;color:#8a8494;line-height:1.6">' + (salut ? salut + '<br>' : '') +
    'L\'équipe Ti-Services<br>' +
    '<span style="color:#b0aab8">Service édité par C.C.S, Construction Conseils et Services, SAS · Saint-Barthélemy</span>' +
    (ajout ? '<br><span style="color:#b0aab8">' + ajout + '</span>' : '') +
    '</div></td></tr>';
}
function tiCharteHtml(inner, cta, pro) {
  const C = mailPalette(pro);
  // Le pied signe déjà « L'équipe Ti-Services » : on retire la signature du corps
  // brut pour ne pas la voir deux fois.
  const body = String(inner || '').replace(/<p>(?:À très vite,\s*<br\s*\/?>\s*)?L'équipe Ti-Services\s*\.?<\/p>\s*$/, '');
  const url = (cta && cta.url) ? String(cta.url) : APP_URL.replace(/\/$/, '');
  const label = (cta && cta.label) ? String(cta.label) : 'Ouvrir Ti-Services';
  const bouton = corpsPorteUnBouton(body) ? '' :
    '<tr><td align="center" style="padding:14px 30px 26px">' + mailBouton(url, label, pro) + '</td></tr>';
  return '' +
  '<div style="margin:0;padding:0;background:#FBF7F4;font-family:-apple-system,\'Segoe UI\',Roboto,Helvetica,Arial,sans-serif;color:#231E33">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#FBF7F4;padding:24px 12px">' +
      '<tr><td align="center">' +
        '<table role="presentation" width="520" cellpadding="0" cellspacing="0" style="max-width:520px;width:100%;background:#ffffff;border-radius:18px;overflow:hidden">' +
          '<tr><td style="height:6px;background:linear-gradient(90deg,' + C.c1 + ',' + C.c2 + ')"></td></tr>' +
          '<tr><td align="center" style="padding:26px 30px 4px">' +
            '<img src="cid:tilogo" width="60" height="60" alt="Ti-Services" style="display:block;border-radius:16px;margin:0 auto 10px">' +
            '<div style="font-size:24px;font-weight:800;letter-spacing:-.02em"><span style="color:' + C.c1 + '">Ti</span><span style="color:#231E33">-Services</span></div>' +
            '<div style="font-size:12px;color:#8a8494;margin-top:2px">Services à la demande · Saint-Barthélemy</div>' +
          '</td></tr>' +
          '<tr><td style="padding:14px 30px 6px"><div style="font-size:15px;line-height:1.6;color:#4a4556">' + body + '</div></td></tr>' +
          bouton +
          mailPied() +
        '</table>' +
      '</td></tr>' +
    '</table>' +
  '</div>';
}
function tiCharteMessage(message, pro) {
  if (!message || !message.html) return message;
  let m = message;
  if (m.html.indexOf('cid:tilogo') < 0) m = Object.assign({}, m, {html: tiCharteHtml(m.html, m.cta, pro)});
  // `cta` a servi à l'enveloppe : il n'a rien à faire dans le document mis en file, que
  // l'extension d'envoi lit champ par champ.
  if (m.cta || typeof m.pro === 'boolean') { m = Object.assign({}, m); delete m.cta; delete m.pro; }
  // Le logo doit accompagner tout gabarit qui le référence (y compris ceux qui
  // avaient oublié la pièce jointe : l'image apparaissait cassée).
  const deja = (Array.isArray(m.attachments) ? m.attachments : []).some((a) => a && a.cid === 'tilogo');
  if (!deja) {
    const lg = tiLogoAttachment();
    if (lg) m = Object.assign({}, m, {attachments: (Array.isArray(m.attachments) ? m.attachments : []).concat([lg])});
  }
  return m;
}
/* QUI EST LE DESTINATAIRE ? On le DEMANDE, on ne le fait pas déclarer par les vingt
   appels — le vingt-et-unième oublierait, et l'on retrouverait un e-mail de prestataire
   en corail sans que personne ne s'en aperçoive. Une lecture par envoi, sur un champ
   indexé, pour quelques centaines d'e-mails par mois : le prix est nul devant une charte
   qui tient toute seule. Le résultat est retenu le temps de vie de l'instance.
   UN APPELANT QUI SAIT PEUT LE DIRE (`message.pro`) — l'invitation part chez quelqu'un
   qui n'a pas encore de fiche, aucune lecture ne le trouverait. Et en cas de doute ou de
   panne, on retombe sur le corail, c'est-à-dire sur ce qui se faisait avant. */
const _proParMail = new Map();
async function _destinataireEstPro(db, to) {
  const mail = String(to || '').trim().toLowerCase();
  if (!mail) return false;
  if (_proParMail.has(mail)) return _proParMail.get(mail);
  let pro = false;
  try {
    const q = await db.collection('artisans').where('email', '==', mail).limit(1).get();
    pro = !q.empty;
  } catch (e) { console.warn('destinataireEstPro', e); }
  _proParMail.set(mail, pro);
  return pro;
}
async function sendMail(db, to, message) {
  const pro = (message && typeof message.pro === 'boolean')
    ? message.pro : await _destinataireEstPro(db, to);
  message = tiCharteMessage(message, pro);
  const tx = mailTransport();
  if (tx) {
    try {
      const info = await tx.sendMail({
        from: '"' + MAIL_FROM_NAME + '" <' + MAIL_FROM_EMAIL + '>',
        to,
        // Pas de copie quand le destinataire EST déjà Ti-Services : inutile de recevoir
        // deux fois ses propres notifications d'administration.
        bcc: (MAIL_BCC && String(to).toLowerCase() !== MAIL_BCC) ? MAIL_BCC : undefined,
        subject: message.subject,
        html: message.html,
        attachments: (Array.isArray(message.attachments) && message.attachments.length) ? message.attachments : undefined,
      });
      console.log('[mail] envoyé à ' + to + ' (id=' + (info && info.messageId || '?') + '), ' + message.subject);
      return true;
    } catch (e) {
      console.error('[mail] échec SMTP → ' + to + ' : ' + (e && e.message));
      try { await db.collection('mail').add(withBcc(to, message)); } catch (_) {}
      return false;
    }
  }
  console.warn('[mail] SMTP_PASS absent, message mis en file `mail` pour ' + to +
    ' (rien ne partira sans l\'extension Trigger Email OU le secret SMTP_PASS).');
  await db.collection('mail').add(withBcc(to, message));
  return false;
}

// Métiers pouvant se pratiquer au domicile du client OU chez le prestataire (salon).
const CAN_ON_SITE = ['sport', 'coach', 'natation', 'pilates', 'yoga', 'massage', 'coiffure', 'beaute'];
// Métiers facturés « par personne » (cours de sport, massages) : le prix (donc l'assiette
// de commission) est multiplié par le nombre de participants.
const NEEDS_PEOPLE = ['sport', 'coach', 'natation', 'pilates', 'yoga', 'massage'];
function peopleCount(svc, p) { return NEEDS_PEOPLE.indexOf(svc) >= 0 ? Math.max(1, Math.min(20, Number(p) || 1)) : 1; }
// Un artisan est-il éligible à une demande selon le LIEU ? Un « domicile seul » ne reçoit
// pas les demandes « salon », et inversement. Mode absent ('both' par défaut) => tout voir.
function siteOk(artisan, svc, locMode) {
  if (CAN_ON_SITE.indexOf(svc) < 0) return true;
  const sm = (artisan && artisan.siteMode) || 'both';
  if (sm === 'both') return true;
  return sm === (locMode || 'domicile');
}
// DISPONIBILITÉS : un artisan ne reçoit une demande que si elle tombe sur un créneau coché
// (jour + matin/après-midi/soir). Grille absente => disponible partout (défaut H24 / 7j).
// Doit rester identique au calcul côté client (index.html : availOk).
function slotToMin(s) { const p = (s || '0:0').split(':'); return (+p[0]) * 60 + (+p[1] || 0); }
function slotBlockAt(min) { min = ((min % 1440) + 1440) % 1440; return min < 360 ? 'n' : (min < 720 ? 'm' : (min < 1080 ? 'a' : 's')); }
function windowBlocks(startMin, flex) { const end = startMin + Math.max(0, Number(flex) || 0); const set = {}; for (let t = startMin; t <= end; t += 30) set[slotBlockAt(t)] = 1; set[slotBlockAt(end)] = 1; return Object.keys(set); }
function dowKey(dateISO) { const q = (dateISO || '').split('-'); if (q.length < 3) return null; const d = new Date(Date.UTC(+q[0], (+q[1]) - 1, +q[2])); return ['dim', 'lun', 'mar', 'mer', 'jeu', 'ven', 'sam'][d.getUTCDay()]; }
// Interrupteur « Hors ligne » du prestataire. Il annonce « Activez pour recevoir des
// missions » et n'était lu NULLE PART — ni ici, ni dans le flux de l'application : il
// coupait à 19 h et continuait de recevoir tout. On compare à `false` et jamais à
// « pas vrai » : une fiche qui n'a pas encore ce champ est EN LIGNE, sinon tout le parc
// existant deviendrait invisible à la première mise en ligne. Une demande ADRESSÉE à un
// prestataire précis passe quand même — le client l'a choisi, il déclinera s'il le veut.
function enLigne(v) { return v !== false; }

/* A-T-IL DÉJÀ RÉPONDU NON À CETTE DEMANDE ? 'a-refuse' | 'a-passe' | ''. */
function dejaRepondu(dd, r, reqId, uid) {
  const u = String(uid || '');
  if (u) {
    if (String((r && r.declinedBy) || '') === u) return 'a-refuse';
    const h = (r && Array.isArray(r.refusHisto)) ? r.refusHisto : [];
    if (h.some((x) => x && String(x.uid || '') === u)) return 'a-refuse';
  }
  const sk = dd && dd.skippedAt && typeof dd.skippedAt === 'object' ? dd.skippedAt : null;
  if (reqId && sk && sk[reqId]) return 'a-passe';
  return '';
}

/* POURQUOI CE PRESTATAIRE N'EST-IL PAS PRÉVENU D'UNE DEMANDE OUVERTE ? Une seule porte,
   lue par la diffusion elle-même ET par la console (« Non prévenus », l'éditeur,
   20/11/2026) : deux réponses écrites chacune de son côté finiraient par ne plus dire la
   même chose. '' = il est prévenu. Dans l'ordre où la diffusion écarte. */
function motifNonPrevenu(dd, r, svc, regMet, reqId, uid) {
  const c = (dd && dd.cats) || [];
  if (svc && c.indexOf(svc) < 0) return 'metier';
  /* IL A DÉJÀ DIT NON À CETTE DEMANDE : on n'insiste pas (l'éditeur, 20/11/2026 : « si
     le prestataire refuse, on ne doit pas pouvoir relancer »). Passée dans son fil
     (`skippedAt`), ou refusée quand elle lui était adressée (`declinedBy`, `refusHisto`). */
  const rep = dejaRepondu(dd, r, reqId, uid);
  if (rep) return rep;
  if (!siteOk(dd, svc, r.locationMode)) return 'lieu';
  if (!CATP.recoitLAleatoire(dd, svc, regMet)) return CATP.catalogueProprePose(dd, svc, regMet) ? 'carte' : 'hors-grille';
  if (!availOk(dd.avail, r)) return 'indisponible';
  if (!enLigne(dd.online)) return 'hors-ligne';
  return '';
}
function availOk(avail, r) {
  if (!avail || typeof avail !== 'object') return true;
  if (r.slotFlex === 'week') { for (const d in avail) { const rw = avail[d]; if (rw && (rw.n || rw.m || rw.a || rw.s)) return true; } return false; }
  const dk = dowKey(r.dateISO); if (!dk || !avail[dk]) return true; const row = avail[dk];
  if (r.slotFlex === 'day') return !!(row.n || row.m || row.a || row.s);
  const startMin = /^\d{1,2}:\d{2}$/.test(r.slot || '') ? slotToMin(r.slot) : 720;
  const bs = windowBlocks(startMin, r.slotFlex); for (let i = 0; i < bs.length; i++) if (row[bs[i]]) return true; return false;
}

/* ============================================================================
 * MOLLIE CONNECT — activation des paiements artisans + versement automatique.
 *
 * PRINCIPE (vérifié sur la doc Mollie « Connect for Marketplaces ») :
 *  1) L'artisan s'onboarde une fois via le parcours hébergé Mollie (OAuth). Mollie
 *     vérifie son identité + IBAN (obligation DSP2/LCB-FT) et nous renvoie l'id de
 *     son organisation connectée (mollieOrgId), stocké sur sa fiche `artisans`.
 *  2) À chaque prestation réglée, on crée une « route » sur le paiement Mollie qui
 *     verse le NET (commission déjà déduite) à l'organisation de l'artisan ; le
 *     reste demeure sur le solde Ti-Services = notre commission. Le pourcentage
 *     vit chez NOUS (barème de fidélité) : Mollie applique le montant qu'on envoie,
 *     donc changer la commission d'un artisan ne demande AUCUNE config chez Mollie.
 *
 * ÉTAT : le code ci-dessous est prêt mais INERTE tant que les secrets ne sont pas
 * configurés (compte Mollie Connect à ouvrir). Sans secret, process.env.MOLLIE_* est
 * indéfini → mollie*Configured() renvoie false → tout est un no-op sûr. Pour ACTIVER
 * (après ouverture du compte Mollie Connect) :
 *   1) firebase functions:secrets:set MOLLIE_CLIENT_ID
 *      firebase functions:secrets:set MOLLIE_CLIENT_SECRET
 *      firebase functions:secrets:set MOLLIE_ACCESS_TOKEN   (jeton d'organisation plateforme)
 *   2) déclarer ces secrets sur les fonctions concernées, ex. :
 *      onRequest({secrets:['MOLLIE_CLIENT_ID','MOLLIE_CLIENT_SECRET']}, ...)  (start/return)
 *      settleCommission → {secrets:['MOLLIE_ACCESS_TOKEN']}
 *   NB : ne PAS déclarer un secret inexistant, sinon le déploiement échoue — c'est
 *   pourquoi les déclarations `secrets` sont volontairement absentes tant que Mollie
 *   n'est pas ouvert.
 * ========================================================================== */
const MOLLIE_AUTHORIZE = 'https://my.mollie.com/oauth2/authorize';
const MOLLIE_TOKEN = 'https://api.mollie.com/oauth2/tokens';
const MOLLIE_API = 'https://api.mollie.com/v2';
// Retour OAuth : DOIT pointer vers la fonction (pas l'hébergement) et matcher
// l'URL enregistrée dans l'app Mollie Connect. Retour app : domaine prod canonique.
const MOLLIE_RETURN_URL = 'https://europe-west1-t-service-prod.cloudfunctions.net/mollieOnboardingReturn';
const MOLLIE_APP_RETURN = 'https://ti-services.fr';
const APP_URL = process.env.APP_URL || 'https://ti-services.fr';
/* LES PERMISSIONS DEMANDÉES, ÉCRITES UNE FOIS. Deux départs mènent au même endroit — le
 * lien d'autorisation d'un prestataire qui a DÉJÀ un compte Mollie, et le client link qui
 * lui en crée un — et les deux doivent demander exactement les mêmes droits. Deux listes
 * finiraient par diverger, et un prestataire inscrit par l'une n'aurait pas les droits que
 * l'autre suppose : les versements s'arrêteraient sans que rien ne le dise. */
const MOLLIE_SCOPES = ['onboarding.read', 'onboarding.write', 'organizations.read',
  'payments.read', 'payments.write', 'profiles.read'];
function mollieOAuthConfigured() { return !!(process.env.MOLLIE_CLIENT_ID && process.env.MOLLIE_CLIENT_SECRET); }
function mollieApiConfigured() { return !!process.env.MOLLIE_ACCESS_TOKEN; }
/* UN CLIENT LINK NE VIT PAS TOUJOURS. Mollie le périme au bout de TRENTE JOURS, et un lien
 * périmé rouvre exactement l'écran cassé que tout ce travail existe pour supprimer — le
 * prestataire presse son bouton et n'arrive nulle part. On garde donc deux jours de marge,
 * et au-delà on en refabrique un plutôt que de servir une adresse morte. */
const CLIENT_LINK_JOURS = 28;
function clientLinkFrais(at, maintenant) {
  const t = Number(at);
  if (!(t > 0)) return false;            // sans date, on ne sait pas : on refait.
  return (maintenant - t) < CLIENT_LINK_JOURS * 24 * 60 * 60 * 1000;
}
// SIGNATURE DU `state` OAUTH (anti-détournement de liaison). Le state = uid de l'artisan +
// expiration, signés par HMAC avec le secret Mollie. Seule la fonction AUTHENTIFIÉE
// (mollieOnboardingLink) peut en produire un valide → un tiers ne peut PAS lier son compte
// Mollie à la fiche d'un autre artisan en forgeant un uid. Le retour rejette tout state
// non signé par nous.
function signMollieState(uid) {
  const exp = Date.now() + 30 * 60 * 1000;   // valable 30 minutes
  const payload = String(uid) + '.' + exp;
  const sig = crypto.createHmac('sha256', process.env.MOLLIE_CLIENT_SECRET || '').update(payload).digest('base64url');
  return payload + '.' + sig;
}
function verifyMollieState(state) {
  try {
    const parts = String(state || '').split('.');
    if (parts.length !== 3) return null;
    const uid = parts[0], exp = parts[1], sig = parts[2];
    if (!uid || !/^\d+$/.test(exp) || Date.now() > Number(exp)) return null;   // absent / malformé / expiré
    const expected = crypto.createHmac('sha256', process.env.MOLLIE_CLIENT_SECRET || '').update(uid + '.' + exp).digest('base64url');
    const a = Buffer.from(sig), b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;    // signature invalide
    return uid;
  } catch (_) { return null; }
}

// Crée une route de versement du NET vers l'organisation Mollie de l'artisan, en
// gardant la commission sur le solde plateforme. No-op tant que Mollie n'est pas
// configuré ou que le paiement n'a pas d'identifiant Mollie (paiements simulés).
// Motif du dernier refus de routage, relevé juste après l'appel (le versement se joue
// dans un seul fil : pas de course possible).
let _routeMotif = '';
function routeMotif() { return _routeMotif; }
/* LA CAUSE D'UN REFUS, EN TROIS MOTS. `no_org` : pas de compte Mollie ; `route_failed` :
   refus à retenter ; `liaison_posterieure` : le compte a été relié APRÈS le paiement, et
   Mollie ne versera JAMAIS (voir versement-irroutable.js). C'est la seule porte qui
   écrit cette cause : les rattrapages la LISENT pour savoir s'ils doivent retenter. */
function issueDuRefus(orgId) {
  if (!orgId) return 'no_org';
  return IRR.refusDefinitif(routeMotif()) ? IRR.ISSUE_LIAISON : 'route_failed';
}
/* La fiche du prestataire d'une demande, lue UNE fois : l'organisation Mollie ET
   l'IBAN qu'il a saisi (pour le virement à la main quand Mollie ne versera pas). */
async function ficheArtisan(db, r) {
  if (!r || !r.providerUid) return {};
  try { return (await db.collection('artisans').doc(r.providerUid).get()).data() || {}; } catch (_) { return {}; }
}
async function mollieRouteNet(molliePaymentId, orgId, netAmount, label) {
  _routeMotif = '';
  if (!mollieApiConfigured() || !molliePaymentId || !orgId || !(netAmount > 0)) {
    _routeMotif = !molliePaymentId ? 'aucun paiement Mollie sur la demande'
      : !orgId ? 'aucune organisation Mollie pour ce prestataire'
        : !(netAmount > 0) ? 'net à verser nul' : 'Mollie non configuré';
    return false;
  }
  try {
    const res = await fetch(MOLLIE_API + '/payments/' + encodeURIComponent(molliePaymentId) + '/routes', {
      method: 'POST',
      headers: {'Authorization': 'Bearer ' + process.env.MOLLIE_ACCESS_TOKEN, 'Content-Type': 'application/json'},
      body: JSON.stringify({
        amount: {currency: 'EUR', value: netAmount.toFixed(2)},
        description: (label || 'Prestation Ti-Services').toString().slice(0, 100),
        destination: {type: 'organization', organizationId: orgId},
      }),
    });
    if (!res.ok) {
      // LA RAISON DU REFUS, CONSERVÉE. « routage refusé par Mollie » n'apprend rien et
      // laisse chercher à l'aveugle — on a déjà perdu des jours ainsi sur la carte
      // bancaire. Mollie explique son refus : on garde son explication.
      const txt = await res.text();
      let motif = '';
      try { const j = JSON.parse(txt); motif = j.detail || j.title || ''; } catch (_) { motif = (txt || '').slice(0, 200); }
      console.warn('mollieRouteNet HTTP', res.status, txt);
      _routeMotif = 'HTTP ' + res.status + (motif ? (', ' + String(motif).slice(0, 220)) : '');
      return false;
    }
    _routeMotif = '';
    return true;
  } catch (e) { console.warn('mollieRouteNet', e); _routeMotif = String((e && e.message) || e).slice(0, 220); return false; }
}
/**
 * mollieChargeComplement : encaisse un SUPPLÉMENT au-delà de l'empreinte — heures
 * déclarées en plus, coup de pouce ajouté après la commande, pourboire. Une empreinte
 * bancaire ne se relève JAMAIS : sans ce second paiement, ces sommes figuraient sur la
 * facture du client sans être prélevées, et l'artisan attendait un versement impossible.
 *
 * Chemin normal : la carte du client est déjà mémorisée (mandat Mollie créé lors du
 * premier paiement) → on prélève DIRECTEMENT, sans rien lui redemander.
 * Repli : aucun mandat valide, ou refus → on crée un paiement classique et on renvoie
 * son lien, à faire suivre au client. On ne verse jamais à l'artisan ce qui n'a pas
 * été encaissé : le versement du supplément n'a lieu qu'au webhook « paid ».
 */
/* ══ LE MANDAT QUI PEUT PORTER DE L'ARGENT — UNE SEULE PORTE ═══════════════════════
 * La question « ce client a-t-il un moyen de paiement utilisable ? » se posait à DEUX
 * endroits avec deux réponses possibles : ici (prélèvement hors session, qui exige
 * `valid`) et dans `clientCard` (affichage, qui accepte `pending` pour ne pas annoncer
 * « aucune carte » à quelqu'un qui vient de la valider). Les deux ont raison pour LEUR
 * question, et c'est précisément pourquoi il faut les nommer : celle-ci décide de
 * l'ARGENT, celle de `clientCard` décide de ce qui S'AFFICHE.
 *
 * On rend donc l'état TEL QUEL — `valid`, `pending`, ou rien — et c'est
 * `commandeCouverture` qui en tire une décision. Une lecture qui filtrerait elle-même
 * ne saurait plus distinguer « aucune carte » de « enregistrement en cours ».
 *
 * NE LÈVE JAMAIS, et ne crée RIEN : un client Mollie se crée au moment où quelqu'un
 * enregistre une carte, jamais en lisant (règle du 21/09/2026 — le simple affichage d'un
 * écran laissait un nom et une adresse chez notre prestataire de paiement). */
async function mandatDuClient(db, uid) {
  const out = {customerId: '', mandat: null, lu: false};
  if (!uid || !mollieApiConfigured()) return out;
  try { out.customerId = String((await db.collection('users').doc(uid).get()).get('mollieCustomerId') || ''); } catch (_) {}
  if (!out.customerId) { out.lu = true; return out; }   // pas de client Mollie : lecture faite, rien à porter
  try {
    const r = await mollieApi('/customers/' + encodeURIComponent(out.customerId) + '/mandates?limit=50', 'GET');
    if (!r.ok) return out;                               // Mollie n'a pas répondu : on NE SAIT PAS (lu reste faux)
    out.lu = true;
    const arr = (r.data && r.data._embedded && r.data._embedded.mandates) || [];
    const utiles = arr.filter((m) => m && ['valid', 'pending'].indexOf(m.status) >= 0);
    // Un mandat valide prime sur un mandat en attente ; à état égal, le plus récent.
    utiles.sort((a, b) => (a.status === b.status
      ? String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      : (a.status === 'valid' ? -1 : 1)));
    const m = utiles[0];
    if (m) {
      const d = m.details || {};
      out.mandat = {id: String(m.id || ''), statut: String(m.status || ''),
        exp: String(d.cardExpiryDate || '').slice(0, 7),
        brand: String(d.cardLabel || 'Carte'), last4: String(d.cardNumber || '').slice(-4)};
    }
  } catch (e) { console.warn('mandatDuClient', e); }
  return out;
}

async function mollieChargeComplement(db, reqId, clientUid, amount, label, plafond) {
  const out = {ok: false, direct: false, paymentId: '', checkoutUrl: '', reason: ''};
  if (!mollieApiConfigured() || !(amount > 0) || !reqId) { out.reason = 'inactif'; return out; }
  /* ══ LE PLAFOND EST EXIGÉ, ET IL VIENT D'UNE AUTRE SOURCE QUE LE MONTANT ═══════════
   * Un prélèvement hors session n'a ni écran ni 3-D Secure : c'est son principe, et c'est
   * ce qui le rend dangereux. Jusqu'ici cette fonction n'avait pour toute garde que
   * `amount > 0` — elle faisait entièrement CONFIANCE à son appelant pour un geste qui
   * déplace de l'argent sans que personne ne voie rien.
   *
   * L'EMPREINTE JOUAIT CE RÔLE À LA BANQUE : `min(solde, autorisé)`, jamais plus que la
   * somme consentie à la commande. En cessant de s'appuyer sur elle, on perd ce plafond
   * matériel — il faut donc l'écrire.
   *
   * ET IL EST EXIGÉ, PAS FACULTATIF. Optionnel, un appelant écrit demain l'oublierait et
   * n'en aurait aucun, en silence. Il doit par ailleurs venir d'une source DIFFÉRENTE du
   * montant : le total validé face à un solde calculé, une assiette face à un
   * pourcentage. Un plafond recopié du montant qu'il borne ne prouve rien. */
  const max = Number(plafond);
  if (!(isFinite(max) && max > 0)) {
    out.reason = 'plafond-absent';
    console.warn('mollieChargeComplement SANS plafond reqId=' + reqId + ' : refusé, rien n\'a été prélevé');
    return out;
  }
  if (amount > max + 0.009) {
    out.reason = 'plafond';
    console.warn('mollieChargeComplement au-delà du plafond reqId=' + reqId + ' ' + round2(amount) + ' € > ' + round2(max) + ' € : refusé');
    return out;
  }
  // La porte unique : c'est elle qui sait quel mandat peut porter de l'argent.
  const M = await mandatDuClient(db, clientUid);
  const customerId = M.customerId;
  const app = APP_URL.replace(/\/$/, '');
  const body = {
    amount: {currency: 'EUR', value: round2(amount).toFixed(2)},
    description: (label || 'Ti-Services · supplément').toString().slice(0, 100),
    webhookUrl: 'https://europe-west1-t-service-prod.cloudfunctions.net/mollieWebhook',
    metadata: {reqId: reqId, clientUid: clientUid, kind: 'complement', produit: PRODUIT},
  };
  if (customerId) {
    // « pending » ne peut rien porter : seul un mandat VALIDE prélève hors session.
    const mandateId = (M.mandat && M.mandat.statut === 'valid') ? M.mandat.id : '';
    if (mandateId) {
      const rec = await mollieApi('/payments', 'POST',
        Object.assign({customerId: customerId, sequenceType: 'recurring', mandateId: mandateId}, body));
      if (rec.ok && rec.data && rec.data.id) {
        out.ok = true; out.direct = true; out.paymentId = rec.data.id;
        out.reason = 'direct:' + (rec.data.status || '');
        return out;
      }
      console.warn('mollieChargeComplement direct refusé reqId=' + reqId);
    }
  }
  const one = await mollieApi('/payments', 'POST', Object.assign(
    {redirectUrl: app + '/?paid=' + encodeURIComponent(reqId), method: 'creditcard'},
    customerId ? {customerId: customerId} : {}, body));
  if (one.ok && one.data && one.data.id) {
    out.ok = true; out.paymentId = one.data.id;
    out.checkoutUrl = (one.data._links && one.data._links.checkout && one.data._links.checkout.href) || '';
    out.reason = 'lien';
    return out;
  }
  out.reason = 'echec';
  return out;
}
// Commission due sur un SUPPLÉMENT encaissé : celle du pourboire qu'il transporte, figée
// dans `complementCommission` au règlement de la prestation. Repli (suppléments réglés
// avant cette règle) : recalcul au taux figé de la prestation — jamais plus que le
// supplément lui-même. Sans elle, le supplément était reversé EN ENTIER : les frais
// bancaires de ce second paiement restaient à la charge de Ti-Services, et la route
// portait 100 % du paiement.
function commissionDuComplement(r, montant) {
  r = r || {};
  let com;
  if (r.complementCommission != null) com = round2(Number(r.complementCommission) || 0);
  else {
    const tip = Math.max(0, round2(Number(r.tip) || 0));
    const pct = Number(r.commissionPct) || 0;
    com = round2(Math.min(tip, montant) * pct / 100);
  }
  return Math.max(0, Math.min(com, montant));
}
/* ══ OÙ VIENT L'ARGENT D'UN RÈGLEMENT, ET OÙ LA COMMISSION EST RETENUE ═══════════════
 * « On part sur cette solution. » Décision de l'éditeur, le 23/10/2026, après mesure :
 * la fenêtre d'une empreinte dépend de la CARTE du client — sept jours sur une Visa,
 * trente sur une Mastercard — pendant que l'horizon de réservation va de trente jours à
 * un an. Sur une sortie réservée à quinze jours, l'empreinte est morte le jour venu. Le
 * mandat, lui, n'a pas de durée propre : il vit jusqu'à la date d'expiration de la carte.
 *
 * TROIS DÉFAUTS MESURÉS, QUE CE NOYAU FERME ENSEMBLE.
 *
 * 1. L'EXPIRATION SE PERDAIT EN SILENCE. Quand le statut n'était plus « authorized », la
 *    capture échouait, `captureOk` restait faux — donc AUCUN versement — et le supplément
 *    valait ZÉRO, parce que `capte` était posé AVANT de connaître le statut. Aucun
 *    courriel, aucune marque : le prestataire n'était pas payé et personne ne le savait.
 *    Le rattrapage quotidien ne le voyait pas non plus : il ne cherche que
 *    `molliePayout == 'unrouted'`, jamais écrit dans ce cas.
 *
 * 2. ON ROUTAIT PLUS QUE LE PAIEMENT NE PORTAIT. `mollieRouteNet` pose une route SUR UN
 *    PAIEMENT ; or le net se calculait sur `capte`, qui inclut les arrhes — lesquelles
 *    vivent sur un AUTRE paiement. Mission à 100 € avec 50 € d'arrhes : capture de 50 €,
 *    et l'on demandait à Mollie de router 80 € sur un paiement de 50 €. Le commentaire
 *    jurait « on ne verse JAMAIS plus que ce qui a été encaissé sur ce paiement » ; le
 *    code le contredisait, et le versement partait en régularisation manuelle. Ici chaque
 *    jambe porte un net qui ne dépasse jamais son propre paiement : c'est l'invariant.
 *
 * 3. LA COMMISSION ÉTAIT RETENUE LÀ OÙ L'ARGENT N'ÉTAIT PAS. Elle se retient désormais là
 *    où il arrive, jambe après jambe, et la somme des nets retombe TOUJOURS sur
 *    `brut − commission` : le prestataire touche la même chose quel que soit le découpage.
 *
 * LE NOYAU NE CONNAÎT NI MOLLIE NI FIRESTORE, ET NE LIT PAS L'HEURE : les statuts, les
 * montants et la commission lui sont DONNÉS. C'est ce qui permet d'éprouver « l'empreinte
 * a expiré » sans attendre sept jours, et ce qui garantit que deux exécutions rendent le
 * même découpage — donc que le registre et le versement racontent la même histoire. */
const REGLEMENT_MOTIFS = ['rien-a-prendre', 'empreinte', 'empreinte-partielle', 'hors-session', 'deja-regle'];
function reglementDecider(e) {
  e = e || {};
  const gross = Math.max(0, round2(e.gross));
  // Les arrhes ne peuvent pas dépasser le total : au-delà, ce n'est plus un acompte.
  const arrhes = Math.min(gross, Math.max(0, round2(e.arrhes)));
  const emp = (e.empreinte && typeof e.empreinte === 'object') ? e.empreinte : {};
  const empMontant = Math.max(0, round2(emp.montant));
  const statut = String(emp.statut || '');
  const du = round2(Math.max(0, gross - arrhes));          // ce qui reste à encaisser
  /* CE QUE L'EMPREINTE PEUT PORTER. « authorized » : elle tient, on capture — jamais plus
     que la somme autorisée, parce que c'est le PLAFOND CONSENTI par le client à la
     commande. « paid » : la capture a déjà eu lieu. Tout le reste — expired, canceled,
     failed, open, pending, ou un statut qu'on ne reconnaît pas — ne porte RIEN : on ne
     devine pas qu'une empreinte morte pourrait encore payer. */
  const capturable = (statut === 'authorized');
  const dejaPaye = (statut === 'paid') || emp.capturee === true;
  const surEmpreinte = (capturable || dejaPaye) ? round2(Math.min(du, empMontant)) : 0;
  const aCapturer = capturable ? surEmpreinte : 0;
  const horsSession = round2(Math.max(0, du - surEmpreinte));
  /* LA COMMISSION SE RETIENT LÀ OÙ L'ARGENT ARRIVE, et jamais plus que la jambe ne porte.
     L'ordre — arrhes, empreinte, hors session — est arbitraire mais FIXE, et il place le
     plus de commission possible sur la jambe la plus ancienne : son net à router est
     d'autant plus petit, et c'est elle qui risque le plus d'être déjà réglée chez Mollie. */
  /* ON NE PLAFONNE PAS LA COMMISSION AU BRUT EN SILENCE. Plafonnée, elle se retenait
     toujours en entier et `commissionNonRetenue` ne pouvait STRUCTURELLEMENT jamais valoir
     autre chose que zéro — une sortie écrite qu'aucune branche n'atteint. On retient donc
     ce que les jambes portent, et ce qui dépasse est RENDU : une commission plus grosse
     que l'encaissement est un défaut de calcul en amont, qui doit se voir. */
  const comTotale = Math.max(0, round2(e.commissionTotale));
  let reste = comTotale;
  const prendre = (jambe) => { const c = round2(Math.min(reste, jambe)); reste = round2(reste - c); return c; };
  const comArrhes = prendre(arrhes);
  const comEmpreinte = prendre(surEmpreinte);
  const comHorsSession = prendre(horsSession);
  const motif = (du <= 0) ? 'rien-a-prendre'
    : (horsSession <= 0) ? ((dejaPaye && !capturable) ? 'deja-regle' : 'empreinte')
      : (surEmpreinte > 0 ? 'empreinte-partielle' : 'hors-session');
  return {
    du: du, aCapturer: aCapturer, surEmpreinte: surEmpreinte, horsSession: horsSession,
    commissionArrhes: comArrhes, commissionEmpreinte: comEmpreinte, commissionHorsSession: comHorsSession,
    netArrhes: round2(arrhes - comArrhes),
    netEmpreinte: round2(surEmpreinte - comEmpreinte),
    netHorsSession: round2(horsSession - comHorsSession),
    // Une commission plus grosse que tout l'encaissement ne se retient pas dans le vide :
    // ce qui reste est RENDU, pour que l'appelant le dise au lieu de le perdre.
    commissionNonRetenue: reste,
    // L'empreinte existait et ne porte plus rien : c'est le cas qui se perdait en silence.
    empreinteMorte: (!capturable && !dejaPaye && empMontant > 0),
    motif: motif,
  };
}
/* ══ CE QUI COUVRE UNE COMMANDE, ET CE QU'ON DEMANDE AU CLIENT MAINTENANT ══════════
 * « L'enregistrement de la carte à la commande » (23/10/2026). Jusqu'ici la carte ne
 * s'enregistrait que depuis le Profil, donc FACULTATIVEMENT : la plupart des clients
 * n'avaient aucun mandat, et le filet posé au lot précédent — prélever le solde hors
 * session quand l'empreinte est morte — retombait alors sur un LIEN DE PAIEMENT qu'il
 * faut envoyer au client et attendre. Le prestataire, lui, a déjà travaillé.
 *
 * MOLLIE NE COMBINE PAS LES DEUX, ET C'EST MESURÉ — déjà payé en production, consigné
 * dans `createClientPayment` : une empreinte (`captureMode:'manual'`) demandée en même
 * temps qu'un premier paiement (`sequenceType:'first'`) ouvrait un écran de règlement
 * VIDE, au tout premier paiement d'un client, donc au pire moment. Il faut donc CHOISIR
 * lequel des deux gestes la commande demande. Un seul écran, jamais deux : doubler le
 * 3-D Secure à l'instant de la commande se paierait en commandes abandonnées.
 *
 * LE CHOIX EST CELUI QUI PORTE : sans moyen mémorisé on enregistre la carte (0,00 € +
 * 3-D Secure, aucun débit, aucune empreinte), parce que le mandat est le seul des deux
 * qui soit encore vivant le jour de la prestation. Avec un mandat valide on pose
 * l'empreinte comme avant — elle ne coûte rien de plus, et le mandat reste le filet.
 *
 * UN MANDAT « PENDING » NE COUVRE RIEN, et ce n'est pas une prudence : `mollieChargeComplement`
 * exige `valid` — « pending » ne peut rien porter. Mais c'est un enregistrement EN COURS :
 * on ne le redemande pas, on attend. Confondre les deux ferait, au choix, renvoyer le
 * client saisir une carte qu'il vient de valider, ou compter sur un mandat qui ne
 * prélèvera rien.
 *
 * UNE CARTE QUI EXPIRE AVANT LA PRESTATION NE COUVRE PAS. C'est la seule durée que le
 * mandat possède (Mollie la rend dans `details.cardExpiryDate`, que `carteDeMandat` lit
 * déjà). Une réservation à trois mois sur une carte qui expire dans deux ne sera pas
 * prélevable le jour venu : on le dit À LA COMMANDE, quand le client peut encore en
 * donner une autre, et non à la fin, devant un prestataire qui a travaillé.
 *
 * NOYAU PUR : ni horloge, ni réseau, ni base. Le mois de la prestation et l'état du
 * mandat se REÇOIVENT — c'est ce qui permet d'éprouver « carte expirée en mars » sans
 * attendre mars. */
const COUVERTURE_MOTIFS = ['empreinte', 'mandat', 'mandat-en-cours', 'carte-expiree', 'sans-moyen', 'carte-refusee'];
const COUVERTURE_GESTES = ['rien', 'empreinte', 'carte', 'attendre'];
/* AAAA-MM, comparés comme du texte : une carte vit JUSQU'À LA FIN de son mois
 * d'expiration, donc elle est morte seulement si ce mois est STRICTEMENT antérieur à
 * celui de la prestation. Un mois absent ou mal formé ne conclut RIEN — on ne déclare
 * pas une carte expirée sur une valeur qu'on n'a pas su lire. */
function moisAAMM(v) {
  const m = /^(\d{4})-(\d{2})/.exec(String(v || ''));
  return m ? (m[1] + '-' + m[2]) : '';
}
function carteExpireAvant(expCarte, moisPrestation) {
  const a = moisAAMM(expCarte); const b = moisAAMM(moisPrestation);
  if (!a || !b) return false;
  return a < b;
}
function commandeCouverture(e) {
  e = e || {};
  const emp = String((e.empreinte && e.empreinte.statut) || '');
  const man = (e.mandat && typeof e.mandat === 'object') ? e.mandat : {};
  const statut = String(man.statut || '');
  const expiree = carteExpireAvant(man.exp, e.moisPrestation);
  // L'empreinte DÉJÀ autorisée passe en premier : les fonds sont retenus, il n'y a plus
  // rien à demander pour cette commande. Qu'elle meure ensuite est l'affaire du
  // règlement (`reglementDecider`), qui sait repartir sur le mandat.
  if (emp === 'authorized' || emp === 'paid') {
    return {couvert: true, par: 'empreinte', geste: 'rien', motif: 'empreinte', carteExpire: expiree};
  }
  if (statut === 'valid' && !expiree) {
    return {couvert: true, par: 'mandat', geste: 'empreinte', motif: 'mandat', carteExpire: false};
  }
  if (statut === 'pending' && !expiree) {
    return {couvert: false, par: 'rien', geste: 'attendre', motif: 'mandat-en-cours', carteExpire: false};
  }
  /* LA BANQUE A REFUSÉ L'ENREGISTREMENT À 0,00 € POUR CETTE COMMANDE (l'éditeur,
   * 23/11/2026 : « on fait l'empreinte du montant réel au refus de la banque »). Une
   * cliente, 3-D Secure passé, carte refusée « pour une raison inconnue » : redemander
   * le même enregistrement la remettait devant le même refus, et sa commande restait
   * « à finaliser ». On pose l'empreinte du montant réel, que sa banque peut accepter.
   * Sans mandat derrière : si l'empreinte meurt avant la fin, le solde partira en lien
   * de paiement. Seul un REFUS (« failed ») ouvre ce repli — un abandon (« canceled »,
   * « expired ») redemande l'enregistrement, qui reste le geste qui porte. */
  /* UNE COMMANDE RÉCURRENTE N'A PAS CE REPLI (l'éditeur, 25/11/2026 : « au moment du
   * paiement il faut l'obliger à cliquer "enregistrer ma carte" »). Une empreinte meurt
   * en sept à trente jours ; les passages suivants n'auraient rien pour être prélevés.
   * On redemande donc l'enregistrement, avec une autre carte s'il le faut. */
  if (e.enregistrementRefuse === true && e.recurrente !== true) {
    return {couvert: false, par: 'empreinte', geste: 'empreinte', motif: 'carte-refusee', carteExpire: expiree};
  }
  if (expiree && (statut === 'valid' || statut === 'pending')) {
    return {couvert: false, par: 'rien', geste: 'carte', motif: 'carte-expiree', carteExpire: true};
  }
  return {couvert: false, par: 'rien', geste: 'carte', motif: 'sans-moyen', carteExpire: false};
}

/* ══ CE QUI RESTE QUAND L'EMPREINTE MEURT ═══════════════════════════════════════════
 * Le rapport du matin mettait toutes les empreintes qui vieillissent dans le MÊME seau.
 * Or elles n'appellent pas le même geste : derrière certaines il y a une carte
 * enregistrée — le solde se prélèvera tout seul, hors session — et derrière d'autres il
 * n'y a RIEN : si l'autorisation expire, il faudra envoyer un lien de paiement et
 * attendre, pendant que le prestataire a déjà travaillé.
 *
 * ON NE RÉÉCRIT PAS LA RÈGLE, ON LA REJOUE. « Ce mandat couvrira-t-il le jour venu ? »
 * est la question de la commande, et `commandeCouverture` y répond déjà — carte expirant
 * avant la prestation comprise. On l'appelle avec une empreinte VIDE, ce qui est
 * exactement l'hypothèse posée : « si elle meurt, que reste-t-il ? ». Une seconde règle
 * écrite ici finirait par ne plus dire la même chose que l'écran de commande.
 *
 * SILENCE N'EST PAS RÉPONSE. Mollie peut ne pas répondre, et le rapport ne range alors
 * la commande ni parmi les couvertes (on promettrait un filet qui n'existe peut-être
 * pas) ni parmi celles à relancer (on ferait courir après un client qui a sa carte
 * enregistrée). Elle a son seau, et le rapport le dit. */
const EMPREINTE_SEAUX = ['couverte', 'attente', 'relancer', 'inconnu'];
function empreinteSeau(e) {
  e = e || {};
  if (!e.lu) return 'inconnu';
  const c = commandeCouverture({empreinte: {statut: ''}, mandat: e.mandat, moisPrestation: e.moisPrestation});
  if (c.motif === 'mandat') return 'couverte';
  if (c.motif === 'mandat-en-cours') return 'attente';
  return 'relancer';
}

// Vérifie l'onboarding RÉEL de l'organisation liée au jeton d'accès fourni. Avoir
// une organisation connectée ne suffit PAS : Mollie doit avoir vérifié l'identité et
// le compte bancaire (statut « completed » + capable de recevoir paiements ET
// règlements). Renvoie {ok, status}. FAIL-SAFE : toute erreur => ok=false — on
// préfère BLOQUER (l'artisan ne peut pas accepter / être réglé) que verser dans le vide.
async function mollieOnboardingReady(accessToken) {
  try {
    const res = await fetch(MOLLIE_API + '/onboarding/me', {headers: {'Authorization': 'Bearer ' + accessToken}});
    if (!res.ok) { console.warn('mollieOnboardingReady HTTP', res.status); return {ok: false, status: 'error', dashboard: ''}; }
    const ob = await res.json();
    const status = ob.status || 'in-review';
    const canPay = ob.canReceivePayments !== false;
    const canSettle = ob.canReceiveSettlements !== false;
    // Lien de complétion hébergé par Mollie (pour finir le dossier : identité, IBAN…).
    const dashboard = (ob._links && ob._links.dashboard && ob._links.dashboard.href) || '';
    // On remonte AUSSI les deux capacités séparément : Mollie autorise souvent à encaisser
    // avant d'avoir fini de vérifier le dossier, et son tableau de bord le dit à l'artisan
    // (« vous pouvez commencer à accepter des paiements »). Sans cette nuance, la console
    // affichait « en examen » en face d'un artisan à qui Mollie disait le contraire.
    return {ok: status === 'completed' && canPay && canSettle, status: status, dashboard: dashboard,
      canPay: canPay, canSettle: canSettle};
  } catch (e) { console.warn('mollieOnboardingReady', e); return {ok: false, status: 'error', dashboard: '', canPay: false, canSettle: false}; }
}
/* ══ CE QU'ON PEUT DÉCLARER À MOLLIE À LA PLACE D'UN PRESTATAIRE ══════════════════════
 * « Il faut que, depuis la console, une fois toutes les informations données par le
 * prestataire dans son profil, on puisse quasiment d'un bouton l'enregistrer sur Mollie.
 * Ou en tout cas, faire le plus de choses possible pour que lui n'ait plus qu'un bouton
 * à cliquer. » — l'éditeur, le 24/10/2026.
 *
 * MESURÉ AVANT D'ÉCRIRE. L'écran d'activation envoie le prestataire sur
 * `my.mollie.com/oauth2/authorize`, qui AUTORISE une organisation existante. Celui qui
 * n'en a pas n'a donc rien à autoriser : l'écran s'affiche, « Connecter » reste gris, et
 * aucun champ ne se remplit. Relevé sur une prestataire le 24/10 — sa fiche console
 * disait « Jamais commencé », et l'écran de consentement était le PREMIER qu'elle voyait.
 * Le guide pas à pas existe et donne ses informations à copier, mais copier-coller chez
 * Mollie reste créer un compte chez Mollie.
 *
 * LE CLIENT LINK CRÉE L'ORGANISATION À SA PLACE, pré-remplie, et les permissions sont
 * accordées automatiquement. La spécification vient du code publié par Mollie
 * (mollie-api-php : CreateClientLinkRequest, Data/Owner, Data/OwnerAddress), et depuis le
 * 30/10/2026 `docs.mollie.com` est ATTEIGNABLE : elle la confirme et lève l'inconnue qui
 * était consignée ici.
 *
 * ET IL RELIE AUSSI UNE ORGANISATION QUI EXISTE DÉJÀ. C'est la première phrase de
 * l'endpoint, mot pour mot : « Link a NEW OR EXISTING organization to your OAuth
 * application, in effect creating a new client. » Le mécanisme se lit dans la description
 * de `owner.locale` : « the LOGIN screen, if applicable. For the consent screen, the
 * preferred language of the LOGGED IN merchant will be used » — donc qui a déjà un compte
 * s'y connecte, et c'est SON organisation qui se relie. La crainte écrite ici le 25/10 —
 * un second compte créé par erreur — n'est donc PAS fondée pour cette voie, et le bouton
 * « j'ai déjà un compte » reste utile par un autre motif : il va droit au consentement
 * sans passer par un écran de création prérempli.
 *
 * CE QUE LA DOCUMENTATION NE DIT TOUJOURS PAS, et qu'on ne suppose pas : ce qui arrive
 * quand l'adresse qu'on pré-remplit (`owner.email`, tirée de SA fiche Ti-Services) n'est
 * pas celle de son compte Mollie. Elle est muette, et c'est la seule porte par laquelle
 * un second compte pourrait encore naître.
 *
 * CE NOYAU NE PARLE À PERSONNE. Il reçoit la fiche du prestataire et le pays CONFIRMÉ,
 * il rend ce qu'on peut déclarer et ce qui manque. Ni horloge, ni réseau, ni base.
 *
 * LE PAYS SE REÇOIT, IL NE SE DEVINE PAS. C'est une déclaration faite à un établissement
 * de paiement, et à la place de quelqu'un d'autre. Saint-Barthélemy est `BL` et la liste
 * de Mollie ne le propose pas ; ses entreprises sont françaises (SIRET, IBAN FR). Lequel
 * envoyer n'est pas à nous de le supposer : la console le montre, un humain confirme.
 * C'est la même règle qui fait refuser « Saint-Marin » à qui cherchait Saint-Martin.
 *
 * CE QUE LE CLIENT LINK NE PEUT PAS PORTER, et qu'il ne faut pas croire prérempli : le
 * site web, la description de l'activité et l'IBAN n'existent PAS dans sa charge utile
 * (relevé dans CreateClientLinkRequest : `owner`, `name`, `address`, `registrationNumber`,
 * `vatNumber`, et rien d'autre). Mollie les demandera sur ses propres écrans — c'est ce que
 * le guide pas à pas continue de servir, et c'est pourquoi on ne le retire pas.
 * `vatNumber` est le seul champ possible qu'on laisse vide : AUCUNE fiche du parc ne porte
 * de numéro de TVA (relevé : zéro occurrence), et en inventer un serait une fausse
 * déclaration à un établissement de paiement.
 *
 * ET ON N'ENVOIE QUE CE DONT ON EST SÛR. Un SIRET qui n'a pas ses quatorze chiffres n'est
 * pas un numéro d'enregistrement : il est OMIS, pas tronqué. Une adresse d'où l'on ne
 * sait pas extraire un code postal ne part pas découpée au hasard : seul le pays part, et
 * Mollie demandera le reste sur ses propres écrans — un champ vide se corrige, un champ
 * faux se découvre au contrôle d'identité, des jours plus tard. */
const LIEN_MANQUES = ['email', 'nom', 'entreprise', 'pays'];
/* Le prénom et le nom se séparent au PREMIER espace : « Marie-Lou Cagan » donne
 * « Marie-Lou » et « Cagan ». Un seul mot ne fait pas un couple prénom/nom — on ne
 * découpe pas ce qui n'a qu'une pièce, et le manque se dit. */
function lienNomCoupe(v) {
  const mots = String(v == null ? '' : v).trim().split(/\s+/).filter(Boolean);
  if (mots.length < 2) return null;
  return {givenName: mots[0], familyName: mots.slice(1).join(' ')};
}
/* UN NUMÉRO EN E.164, OU RIEN. Mollie affiche « +31 6 00000000 » sur un dossier qu'on
 * vient de préparer : c'est SA valeur par défaut, pas la nôtre — on n'envoyait aucun
 * téléphone, au motif que « nos numéros ne sont pas garantis dans ce format ». C'était
 * vrai du champ BRUT, et faux de ce qu'on sait en faire : `waIntl` normalise déjà pour
 * WhatsApp, et connaît même le préfixe des Antilles.
 *
 * ELLE SE TROMPAIT POURTANT SUR LES FIXES, ET C'EST MESURÉ : « 0590 27 62 18 » rendait
 * « +33 590 27 62 18 » — l'indicatif de la métropole sur un numéro de Saint-Barthélemy,
 * dont le pays est +590. Les mobiles (0690, 0691) étaient justes, les fixes non : on
 * n'envoie pas de WhatsApp à un fixe, le défaut ne s'était jamais vu.
 *
 * UNE SEULE RÈGLE POUR LES DEUX USAGES. `waIntl` l'appelle désormais au lieu d'en porter
 * une seconde — deux normalisations finiraient par ne plus rendre le même numéro. Et ce
 * qu'on ne sait pas mettre en forme ne part pas : un numéro faux déclaré à un
 * établissement de paiement se découvre au contrôle, comme une identité inversée. */
/* CE QU'EST LE SECOND PAIEMENT D'UNE PRESTATION, dit depuis ce qu'on a RETENU.
   `hors-session` : l'empreinte avait expiré, ce paiement porte la prestation entière —
   l'appeler « Supplément » fait lire deux dettes là où il y en a une.
   Rien de retenu (prestation d'avant le 27/10/2026) : on ne devine pas, on dit le seul
   fait dont on soit sûr — c'est un second paiement. */
/* LE LIBELLÉ D'UNE LIGNE « SECOND PAIEMENT » DES VERSEMENTS (l'éditeur, 30/11/2026). Quand
   le second paiement porte TOUTE la prestation (empreinte expirée, commande reprise), la
   ligne est la prestation elle-même : « Ménage », pas « Prestation · Ménage », qui se
   lisait comme un doublon de la ligne voisine. Un supplément garde son mot. */
function libelleVersementComplement(r) {
  r = r || {};
  const svc = String(r.serviceName || r.service || 'Prestation');
  return String(r.complementMotif || '') === 'hors-session' ? svc : (complementLibelle(r.complementMotif) + ' · ' + svc);
}
function complementLibelle(motif) {
  const m = String(motif || '');
  if (m === 'hors-session') return 'Prestation';
  if (m === 'empreinte-partielle') return 'Supplément';
  return 'Second paiement';
}
const TEL_PREFIXES_590 = ['590', '690', '691'];
function telE164(phone) {
  let d = String(phone == null ? '' : phone).replace(/[^\d+]/g, '');
  const avaitPlus = d.charAt(0) === '+';
  d = d.replace(/\D/g, '');
  if (d.indexOf('00') === 0) d = d.slice(2);
  else if (!avaitPlus && d.charAt(0) === '0') {
    const reste = d.slice(1);
    const pays = TEL_PREFIXES_590.some(function (k) { return reste.indexOf(k) === 0; }) ? '590' : '33';
    d = pays + reste;
  }
  return d.length >= 8 ? ('+' + d) : '';
}
/* UN CODE POSTAL FRANÇAIS FAIT CINQ CHIFFRES, et c'est la seule chose qu'on sache
 * reconnaître à coup sûr dans une adresse écrite d'un seul tenant. Ce qui le précède est
 * la voie, ce qui le suit la commune. Sans lui on ne rend RIEN : « Gustavia » seul n'est
 * ni une rue ni un code, et le ranger dans un champ serait inventer. */
/* CE QUE LA FICHE PORTE NE SE JETTE PAS. Un premier jet rendait `null` dès qu'aucun code
 * postal à cinq chiffres ne se lisait — et la voie ET la commune partaient avec lui, alors
 * qu'elles sont écrites dans la fiche. Relevé le 25/10/2026 sur une fiche de production :
 * « Voie —, Code postal —, Commune — » pour une adresse pourtant remplie. À Saint-Barthélemy
 * une adresse s'écrit « Gustavia » ou « Quartier de Lorient », sans code postal : le cas
 * ORDINAIRE du parc tombait dans la branche vide.
 * ON NE DEVINE RIEN POUR AUTANT : le code postal de l'île (97133) n'est pas ajouté — c'est
 * une déclaration à un établissement de paiement, et un code postal supposé est une donnée
 * fausse. Le texte part comme VOIE, tel qu'il a été saisi, et Mollie demande le reste. */
function lienAdresseDecoupee(v) {
  const txt = String(v == null ? '' : v).trim();
  const m = /(^|[^0-9])(\d{5})([^0-9]|$)/.exec(txt);
  if (!m) return txt ? {streetAndNumber: txt} : null;
  const i = txt.indexOf(m[2]);
  const avant = txt.slice(0, i).replace(/[\s,;-]+$/, '').trim();
  const apres = txt.slice(i + 5).replace(/^[\s,;-]+/, '').trim();
  const out = {};
  if (avant) out.streetAndNumber = avant;
  out.postalCode = m[2];
  if (apres) out.city = apres;
  return out;
}
function clientLinkProposition(fiche, pays, locale) {
  const f = (fiche && typeof fiche === 'object') ? fiche : {};
  const manques = [];
  /* L'ADRESSE MOLLIE N'EST PAS L'ADRESSE DU COMPTE. `artisans.email` est celle à
   * laquelle NOUS écrivons (relances, avis de mission) ; celle-ci part à Mollie et
   * decide de quelle organisation se relie — la doc dit « the LOGIN screen », donc
   * c'est par elle qu'il se reconnaît s'il a déjà un compte. Elles coïncident presque
   * toujours, et quand elles diffèrent la console confirme la seconde SANS toucher à la
   * première : écraser l'adresse du compte le couperait de nos envois. */
  const email = String(f.mollieEmail || f.email || '').trim();
  if (!email || email.indexOf('@') < 1) manques.push('email');
  // L'identité LÉGALE d'abord : c'est elle qui figure au registre, et c'est elle que
  // Mollie vérifiera. Le nom d'usage ne sert que si l'autre manque. Les deux champs sont
  // ceux que la fiche `artisans` écrit vraiment (`legalName`, `name`) — relevés, pas
  // supposés : un nom lu dans un champ qui n'existe pas rendrait « nom manquant » sur
  // toutes les fiches du parc.
  const nomSource = String(f.legalName == null ? '' : f.legalName).trim() || String(f.name == null ? '' : f.name).trim();
  /* LE NOM DE L'ENTREPRISE N'EST PAS LE NOM D'UNE PERSONNE, et Mollie ouvre un compte sur
   * une PERSONNE. Mesuré le 25/10/2026 : l'inscription prestataire ne demande qu'un seul
   * champ, « nom / raison sociale », recopié tel quel dans `name`, `legalName` et
   * `users.name` — il n'existe donc AUCUN prénom nulle part dans le parc. « CCS » ne se
   * coupe pas en deux, et ce n'était pas une lecture fautive : la donnée n'était pas là.
   * `repName` est ce champ qui manquait. À défaut, on garde la règle d'hier — chez un
   * prestataire inscrit en PARTICULIER, « nom / raison sociale » EST son nom. */
  /* ET L'ORDRE D'UN NOM NE SE DEVINE PAS. Relevé le 25/10/2026 sur une fiche de
   * production : « Courcot Laura » — le nom de famille d'abord, comme on l'écrit sur un
   * registre. Le découpage au premier espace déclarait donc « Courcot » comme prénom.
   * Ce n'est pas un détail d'affichage : Mollie vérifie cette identité pièce en main, et
   * une inversion se découvre des jours plus tard, au contrôle. Les deux moitiés se
   * SAISISSENT donc séparément quand on les connaît ; le découpage ne reste qu'un point
   * de départ, montré avant d'être envoyé et corrigible. */
  const rGiven = String(f.repGiven == null ? '' : f.repGiven).trim();
  const rFamily = String(f.repFamily == null ? '' : f.repFamily).trim();
  const coupe = (rGiven && rFamily) ? {givenName: rGiven, familyName: rFamily} : lienNomCoupe(nomSource);
  if (!coupe) manques.push('nom');
  if (!nomSource) manques.push('entreprise');
  const pay = String(pays == null ? '' : pays).trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(pay)) manques.push('pays');
  const charge = {
    owner: {email: email, givenName: coupe ? coupe.givenName : '', familyName: coupe ? coupe.familyName : '',
      locale: String(locale == null ? '' : locale).trim() || 'fr_FR'},
    name: nomSource,
    address: Object.assign({country: pay}, lienAdresseDecoupee(f.address) || {}),
  };
  const siret = String(f.siret == null ? '' : f.siret).replace(/\D/g, '');
  if (siret.length === 14) charge.registrationNumber = siret;
  /* LE TÉLÉPHONE N'EXISTE PAS DANS CETTE API, ET IL FAISAIT REFUSER TOUT L'APPEL.
   * Relevé le 29/10/2026 sur la console : « Non-existent body parameter "owner.phone"
   * for this API call. Did you mean: "owner.email"? » — Mollie refuse la requête
   * ENTIÈRE sur un champ qu'il ne connaît pas, donc aucun compte ne pouvait se préparer
   * pour un prestataire dont la fiche porte un numéro, c'est-à-dire le cas ORDINAIRE.
   * ET IL N'Y A NULLE PART OÙ LE METTRE : la forme vient du code PUBLIÉ par Mollie
   * (@mollie/api-client, binders/client-links/parameters.d.ts). `Owner` y vaut
   * `PickRequired<Address, 'email'|'givenName'|'familyName'> & { locale? }` — un PICK,
   * donc quatre champs et rien d'autre — et l'objet `Address` global de Mollie ne porte
   * AUCUN téléphone, à aucun niveau. Son indice (« did you mean owner.email ») est
   * trompeur : l'adresse électronique part déjà, deux lignes plus haut. Ce n'est donc
   * pas un champ à déplacer, c'est un champ à ne pas envoyer ; Mollie demande le
   * numéro sur ses propres écrans, où la prestataire le saisit elle-même.
   * LE REFUS ÉTAIT MUET SUR L'AUTRE CHEMIN, et c'est ce qui l'a laissé vivre : dans
   * `mollieOnboardingLink`, un lien périmé qu'on refait tombe sur un `console.warn` et
   * repart sur l'autorisation — le prestataire voyait l'écran d'hier, personne ne
   * voyait le motif. Seule la console, qui REND le refus de Mollie, l'a dit. */
  /* ET ON DIT SI LE NOM A ÉTÉ SAISI OU DEVINÉ. La règle de `lienNomCoupe` la posait
   * — « le découpage ne reste qu'un point de départ, montré avant d'être envoyé » — et
   * la console ne pouvait pas la tenir : elle recevait deux moitiés sans savoir laquelle
   * des deux sources les avait produites. Un découpage deviné pré-remplissait donc les
   * champs, le bouton « Créer chez Mollie » s'allumait, et l'identité partait inversée
   * chez un établissement qui la vérifie pièce en main. */
  return {pret: manques.length === 0, manques: manques, charge: charge,
    nomDevine: !(rGiven && rFamily) && !!coupe};
}
/* CE QUE LE CLIENT LINK NE PORTE PAS, ET QU'ON PEUT POSER ENSUITE.
 *
 * `CreateClientLinkRequest` ne transporte que l'organisation : propriétaire, raison sociale,
 * adresse, numéro d'enregistrement. Restaient donc à la charge de la prestataire le SITE,
 * la DESCRIPTION de l'activité et la CATÉGORIE — les étapes 1, 2 et 3 du guide, celles
 * qu'elle recopiait à la main. L'Onboarding API les accepte, et elle les accepte avec SON
 * jeton à elle, obtenu au retour de l'autorisation.
 *
 * LA FORME VIENT DU CODE PUBLIÉ PAR MOLLIE (@mollie/api-client, binders/onboarding/
 * parameters.d.ts), comme celle du client link : `docs.mollie.com` est refusé par le
 * mandataire de cette session, et les sources secondaires se contredisent sur les noms des
 * champs (`url` ou `website`, `categoryCode` ou `businessCategory`). On ne devine pas une
 * charge utile qui part chez un établissement de paiement.
 *
 * `7299` EST « PERSONAL SERVICES », pris dans la liste FERMÉE que Mollie publie au même
 * endroit — ce n'est pas un code inventé, et c'est exactement ce que le guide fait choisir
 * à la main (« Services à la personne »).
 *
 * LA DESCRIPTION NE NOMME PAS LES MÉTIERS, et c'est une décision. Le serveur ne sait pas
 * les nommer : `a.cats` ne porte que des identifiants, et la table des libellés vit dans le
 * client (plus les métiers créés depuis la console). La recopier ici, ce serait organiser
 * la divergence. La phrase dit donc ce qui est vrai pour tous — c'est d'ailleurs celle que
 * le guide propose déjà quand les métiers ne sont pas connus — et la prestataire peut la
 * changer dans son tableau de bord : Mollie n'écrase JAMAIS ce qu'un marchand a saisi.
 *
 * ON N'ENVOIE QUE CE QUI MANQUE. Ni téléphone (E.164 strict, et nos numéros ne sont pas
 * garantis dans ce format : un refus pour un champ que personne ne lui demande serait un
 * mauvais marché), ni `organization` (le client link l'a déjà posée). Quatre champs. */
// LE SITE QU'ON DÉCLARE À MOLLIE. C'est le nôtre : la page publique de Ti-Services fait
// office de vitrine de l'activité, et c'est déjà ce que le guide fait copier-coller.
const TI_SITE = 'https://ti-services.fr';
const ONBOARDING_CATEGORIE = 7299;
const ONBOARDING_DESC = 'Services à la personne à domicile à Saint-Barthélemy, ' +
  'prestations réservées et réglées en ligne via la plateforme Ti-Services.';
function onboardingProfil(fiche, site) {
  const f = fiche || {};
  const nom = String(f.name == null ? '' : f.name).trim() ||
    String(f.legalName == null ? '' : f.legalName).trim();
  const url = String(site == null ? '' : site).trim();
  // L'ADRESSE EST JUGÉE, PAS SUPPOSÉE : Mollie exige http(s) et refuse une URL contenant
  // un @. Ce qu'on ne reconnaît pas ne part pas — un champ refusé ferait refuser le tout.
  const urlOk = url.indexOf('https://') === 0 && url.indexOf('@') < 0 && url.length < 200;
  const profile = {description: ONBOARDING_DESC, categoryCode: ONBOARDING_CATEGORIE};
  if (urlOk) profile.url = url;
  if (nom) profile.name = nom.slice(0, 100);
  return {profile: profile};
}

/* LE LIEN FINAL SE COMPOSE AU DERNIER MOMENT, jamais à la création. Le `state` est signé
 * et ne vit que TRENTE MINUTES (`signMollieState`) : un lien mémorisé sur la fiche avec sa
 * requête déjà écrite serait périmé avant que le prestataire l'ouvre — et l'on aurait
 * reconstruit, sous un bouton neuf, l'écran gris qui a ouvert ce chantier. On ne garde
 * donc que l'ADRESSE NUE rendue par Mollie, et l'on y accroche un état frais à chaque
 * appui. La forme de la requête vient du code publié par Mollie
 * (mollie-api-php : Resources/ClientLink::getRedirectUrl).
 *
 * ET LE RETOUR EST CELUI QUI EXISTE : la requête ne porte PAS de `redirect_uri` — Mollie
 * emploie celle enregistrée dans l'app Connect, c'est-à-dire `MOLLIE_RETURN_URL`. Les deux
 * chemins reviennent donc sur le MÊME `mollieOnboardingReturn`, qui lit le `state` et relie
 * la fiche : rien de neuf à câbler, et rien de neuf à casser. */
function mollieLienClient(href, uid, prompt) {
  return String(href) +
    '?client_id=' + encodeURIComponent(process.env.MOLLIE_CLIENT_ID || '') +
    '&state=' + encodeURIComponent(signMollieState(uid)) +
    '&scope=' + encodeURIComponent(MOLLIE_SCOPES.join(' ')) +
    '&approval_prompt=' + (prompt === 'force' ? 'force' : 'auto');
}
/* Crée le client link chez Mollie. Rend {ok, href, id, raison} et NE LÈVE JAMAIS : un refus
 * doit retomber proprement sur le lien d'autorisation d'aujourd'hui, qui continue de
 * marcher pour qui a déjà un compte.
 * CE QUI REFUSAIT, ET CE QUE MOLLIE A RÉPONDU LE 25/10/2026 : « Not all required
 * permissions (clients.write) for accessing this resource were granted. » Ni « inconnu »,
 * ni « réservé aux partenaires » — une PERMISSION manquante sur le jeton présenté. La
 * requête est comprise et la ressource existe pour nous.
 * D'OÙ UN SECOND JETON, ET NON UN REMPLACEMENT DU PREMIER. Le tableau de bord ne porte
 * `clients.write` que sur un « jeton d'accès avancé » ; or `MOLLIE_ACCESS_TOKEN` est une
 * clé de PROFIL, et c'est elle qui range chaque paiement sur le profil Ti-services plutôt
 * que sur celui d'Archipel BTP (voir « DEUX PRODUITS SUR LE MÊME COMPTE MOLLIE »). La
 * remplacer par un jeton d'organisation ferait refuser les paiements, faute de `profileId`
 * dans leurs charges utiles — mesuré, il n'y en a aucun. `MOLLIE_CLIENTS_TOKEN` ne sert
 * donc QU'ICI, ne porte que `clients.read` / `clients.write`, et son absence laisse le
 * comportement d'hier : rien de ce qui touche l'argent ne dépend de lui.
 * LE MOTIF EST RENDU TEL QUEL pour que la console le dise — un « ça n'a pas marché »
 * n'apprend rien et laisse chercher, alors qu'un motif se porte à Mollie. */
async function mollieCreerClientLink(charge) {
  const r = await mollieApi('/client-links', 'POST', charge, process.env.MOLLIE_CLIENTS_TOKEN || '');
  if (!r.ok) {
    const det = (r.data && (r.data.detail || r.data.title)) || ('HTTP ' + (r.status || '?'));
    console.warn('mollieCreerClientLink refusé :', det);
    return {ok: false, href: '', id: '', raison: String(det).slice(0, 220)};
  }
  const href = (r.data && r.data._links && r.data._links.clientLink && r.data._links.clientLink.href) || '';
  const id = String((r.data && r.data.id) || '');
  if (!href) return {ok: false, href: '', id: id, raison: 'réponse sans lien'};
  return {ok: true, href: href, id: id, raison: ''};
}

/* POSE LE PROFIL CHEZ MOLLIE, AVEC LE JETON DE LA PRESTATAIRE. Ne LÈVE jamais : ce
 * rattrapage est un confort, il n'a pas le droit de casser le retour d'autorisation, qui
 * est le moment où son compte se relie. Un refus se journalise et la prestataire retrouve
 * le guide, qui n'a pas bougé.
 * LE JETON EST LE SIEN, et c'est ce qui rend l'appel possible : `/onboarding/me` désigne
 * l'organisation du jeton présenté. Avec le nôtre, « me » serait Ti-Services. */
async function mollieSoumettreProfil(accessToken, charge) {
  if (!accessToken || !charge) return {ok: false, raison: 'jeton ou charge manquant'};
  try {
    const res = await fetch(MOLLIE_API + '/onboarding/me', {
      method: 'POST',
      headers: {'Authorization': 'Bearer ' + accessToken, 'Content-Type': 'application/json'},
      body: JSON.stringify(charge),
    });
    if (!res.ok) {
      const txt = await res.text();
      console.warn('mollieSoumettreProfil', res.status, (txt || '').slice(0, 300));
      return {ok: false, raison: 'HTTP ' + res.status};
    }
    return {ok: true, raison: ''};
  } catch (e) { console.warn('mollieSoumettreProfil throw', e); return {ok: false, raison: String(e)}; }
}

// FRAIS MOLLIE RÉELS d'un paiement. Mollie expose `settlementAmount` = ce qu'il verse
// vraiment après ses frais ; le frais exact = amount − settlementAmount. On enregistre ce
// frais + le revenu net RÉEL de Ti-Services (commission − frais) sur le registre et la
// demande. `settlementAmount` n'est parfois connu qu'au règlement (différé) : dans ce cas
// on ne fait rien, le balayage quotidien re-tentera. No-op si Mollie non configuré /
// paiement simulé. NB : n'affecte NI le versement à l'artisan NI le débit du client
// (déjà exacts) — c'est de la comptabilité interne (marge réelle Ti-Services).
// LES COMPTES SE CALQUENT SUR MOLLIE, PAS SUR CE QUE L'APPLICATION CROIT. On interroge le
// paiement chez Mollie et on inscrit son ÉTAT RÉEL au registre :
//   • `mollieStatus` — ce que Mollie répond (paid, authorized, expired, failed, canceled…) ;
//   • `mollieEncaisse` — vrai UNIQUEMENT si Mollie dit « paid ». C'est ce champ, et lui
//     seul, qui fait entrer une prestation dans la comptabilité. Une empreinte simplement
//     autorisée (essai, mission jamais capturée) porte un identifiant de paiement mais
//     n'a jamais débité personne : elle ne doit pas peser dans les comptes ;
//   • `mollieMontantPaye` — la somme RÉELLEMENT capturée (jamais l'autorisation) ;
//   • `mollieFee` / `netTiServices` — dès que Mollie connaît son règlement (1 à 2 jours).
// Renvoie true quand l'état a pu être relevé.
// LECTURE DU REGISTRE — SANS INDEX COMPOSITE. La requête « type == commission ORDER BY
// settledAt » réclame un index composite que le projet ne déclare pas : elle échouait donc
// systématiquement (FAILED_PRECONDITION), silencieusement là où elle était sous try/catch —
// et le rapprochement Mollie ne s'est jamais fait. On trie sur un seul champ (index
// automatique) et on filtre le type en mémoire : même résultat, aucun index à créer,
// aucune attente de construction.
/* « A DÉJÀ TRAVAILLÉ AU PRIX DE LA GRILLE SUR CE MÉTIER » (l'éditeur, 20/11/2026).
   Posé seulement si, à cet instant, aucune carte personnelle n'est en service sur ce
   métier : sinon la mission s'est faite à SES prix, pas aux nôtres. */
async function noterGrilleTravaillee(db, uid, svc) {
  if (!uid || !svc) return false;
  const ref = db.collection('artisans').doc(String(uid));
  const snap = await ref.get();
  if (!snap.exists) return false;
  const a = snap.data() || {};
  if (a.grilleTravaillee && a.grilleTravaillee[svc] === true) return false;
  const REG = await reglagesCatalogueServeur(db);
  if (CATP.catalogueProprePose(a, svc, REG.metier[svc])) return false;
  const patch = {}; patch[svc] = true;
  await ref.set({grilleTravaillee: patch}, {merge: true});
  return true;
}
/* LE RATTRAPAGE DES MISSIONS PASSÉES : chaque écriture du registre (non écartée) dit
   qu'un prestataire a été réglé sur un métier. Idempotent ; lancé par le rapprochement
   quotidien et par « Rapprocher avec Mollie ». */
async function rattraperGrilleTravaillee(db) {
  const vus = new Set(); let poses = 0;
  for (const d of await lireRegistre(db)) {
    const e = d.data() || {};
    if (e.exclu || !e.providerUid || !e.service) continue;
    const k = e.providerUid + '|' + e.service;
    if (vus.has(k)) continue;
    vus.add(k);
    try { if (await noterGrilleTravaillee(db, e.providerUid, e.service)) poses++; } catch (_) {}
  }
  if (poses) console.log('grilleTravaillee : ' + poses + ' métier(s) noté(s) comme travaillé(s) au prix de la grille.');
  return poses;
}
/* CE QUE MOLLIE A PU ENCAISSER : la prestation, ET l'indemnité d'annulation (écriture
   `<demande>-annulation`, type « cancel-fee »). La console compte les deux dans le
   bilan dès que Mollie dit « paid » ; le rapprochement, lui, ne relevait que les
   prestations : une indemnité restait « hors comptes » pour toujours (relevé le
   23/11/2026). Les lectures qui parlent de MISSIONS (grille travaillée) gardent les
   seules prestations : une annulation n'est pas une mission faite au prix de la grille. */
const REGISTRE_ENCAISSABLE = ['commission', 'cancel-fee'];
async function lireRegistre(db, n, types) {
  const T = Array.isArray(types) && types.length ? types : ['commission'];
  const snap = await db.collection('ledger').orderBy('settledAt', 'desc').limit(n || 300).get();
  return snap.docs.filter((d) => T.indexOf((d.data() || {}).type || 'commission') >= 0);
}
async function recordMollieFee(db, reqId, molliePaymentId, commission) {
  if (!mollieApiConfigured()) return false;
  try {
    /* LES DEUX PAIEMENTS, PAS LE PREMIER SEUL (ENC.encaissement). Quand l'empreinte a
       expiré, toute la prestation passe par le second paiement (le mandat) : ne lire que
       l'empreinte laissait la mission « jamais encaissée », hors des comptes et de la
       facture de commission, alors que le client avait payé. Relevé le 20/11/2026.
       ON NE DEVINE PAS : si Mollie ne répond pas sur l'un des deux, on n'écrit rien et le
       rapprochement suivant reprendra — un état à moitié lu se lirait comme un état. */
    let secondId = '';
    /* L'écriture d'une indemnité d'annulation s'appelle « <demande>-annulation » : AUCUNE
       demande ne porte ce nom. On ne recopie donc les frais sur la demande que si elle
       existe — sans quoi un `set(merge)` CRÉERAIT une fausse demande. */
    let demandeExiste = false;
    try {
      const rq = await db.collection('requests').doc(reqId).get();
      demandeExiste = rq.exists;
      if (rq.exists) secondId = String((rq.data() || {}).complementPaymentId || '');
    } catch (_) {}
    if (secondId === molliePaymentId) secondId = '';
    if (!molliePaymentId && !secondId) return false;
    let d = null; let d2 = null;
    if (molliePaymentId) {
      const p = await mollieApi('/payments/' + encodeURIComponent(molliePaymentId), 'GET');
      if (!p.ok || !p.data) return false;
      d = p.data;
    }
    if (secondId) {
      const p2 = await mollieApi('/payments/' + encodeURIComponent(secondId), 'GET');
      if (!p2.ok || !p2.data) return false;
      d2 = p2.data;
    }
    const E = ENC.encaissement(d, d2);
    const patch = {
      mollieStatus: String((d && d.status) || (d2 && d2.status) || ''),
      mollieEncaisse: E.encaisse,
      mollieEncaissePar: E.par,
      mollieMontantPaye: E.montantPaye,
      mollieVerifieAt: FieldValue.serverTimestamp(),
    };
    if (secondId) patch.mollieSecondStatus = String((d2 && d2.status) || '');
    if (E.frais != null) {
      patch.mollieFee = E.frais;
      patch.mollieSettlementAmount = E.reglement;
      patch.netTiServices = round2((Number(commission) || 0) - E.frais);
    }
    await db.collection('ledger').doc(reqId).set(patch, {merge: true});
    if (patch.mollieFee != null && demandeExiste) {
      try { await db.collection('requests').doc(reqId).set({mollieFee: patch.mollieFee, netTiServices: patch.netTiServices}, {merge: true}); } catch (_) {}
    }
    return true;
  } catch (e) { console.warn('recordMollieFee', e); return false; }
}
// Prévient l'ARTISAN (push + e-mail) quand son compte de paiement Mollie n'est pas
// validé et requiert son action (dossier refusé / informations manquantes), ou quand un
// versement n'a pas pu lui être fait. `reason` : 'needs-data' | 'route_failed' | 'no_org'.
//
// RÈGLE, ET ELLE EST SIMPLE : ON N'ALERTE LE PRESTATAIRE QUE S'IL A UNE ACTION À FAIRE.
// Un versement retenu parce que Mollie termine son contrôle de sécurité — celui qui se
// déclenche à la première transaction — n'appelle AUCUN geste de sa part. L'en avertir,
// c'est l'inquiéter pour rien, l'envoyer chercher une démarche qui n'existe pas, et surtout
// lui apprendre à ignorer nos notifications. Le jour où l'une d'elles comptera vraiment, il
// ne la lira plus. L'administrateur, lui, est prévenu dans tous les cas : un versement
// bloqué est NOTRE problème tant que le prestataire n'y peut rien.
// ON NE RÉCLAME PAS UNE PIÈCE SUR LA FOI D'UN SOUVENIR (21/09/2026).
// « Assure-toi que ce qui est envoyé pour les documents réclamés par Mollie soit vrai,
// sinon on croit qu'il reste quelque chose à faire alors que ce n'est pas vrai. »
// Le message « Mollie a besoin d'un justificatif » se décidait sur `mollieOnboardingStatus`
// — un champ ÉCRIT lors d'une lecture précédente. Sur le chemin d'un versement qui échoue,
// ce souvenir peut dater : le prestataire a pu compléter son dossier entre-temps, et on
// l'envoyait alors chercher une démarche qui n'existe plus. Une notification qui se trompe
// une fois s'ignore toutes les fois d'après.
// ON REDEMANDE DONC À MOLLIE AU MOMENT D'ÉCRIRE (`syncArtisanMollie` relit `/onboarding/me`
// et remet la fiche à jour au passage). `dejaFrais` évite l'aller-retour — et la récursion —
// quand l'appelant vient de le faire.
// ET SI L'ON NE PEUT PAS VÉRIFIER, ON N'AFFIRME RIEN : jeton absent, secrets non déclarés,
// Mollie injoignable — on se tait plutôt que de répéter un souvenir. L'administrateur, lui,
// est prévenu dans tous les cas ; un versement bloqué reste NOTRE problème.
// ENFIN ON NE RÉPÈTE PAS : le même motif ne repart pas deux fois de suite, ni avant sept
// jours. Trois missions qui échouent le même matin envoyaient trois fois le même e-mail.
const MOLLIE_RELANCE_MS = 7 * 86400 * 1000;
async function notifyArtisanMollieProblem(db, uid, reason, dejaFrais) {
  let ad = {};
  try { ad = (await db.collection('artisans').doc(uid).get()).data() || {}; } catch (_) {}
  let onb = ad.mollieOnboardingStatus || '';
  let verifie = dejaFrais === true;
  // Le motif qui parle du DOSSIER doit être vérifié ; « aucun compte connecté » se lit sur
  // notre propre fiche et n'a rien à demander à Mollie.
  if (!verifie && reason !== 'no_org') {
    try {
      const frais = await syncArtisanMollie(db, uid);
      if (frais && frais.status) { onb = frais.status; verifie = true; }
    } catch (e) { console.warn('notifyArtisanMollieProblem resync', uid, e); }
  }
  // Les deux seuls cas où il a la main : Mollie réclame une pièce, ou aucun compte n'est
  // connecté. Un « route_failed » sans demande de Mollie ne le concerne pas.
  const manquePiece = (reason === 'needs-data') || (reason === 'route_failed' && onb === 'needs-data');
  const pasDeCompte = (reason === 'no_org');
  if (manquePiece && !verifie) {
    console.log('Alerte Mollie NON envoyée à ' + uid + ' (' + reason + ') : impossible de vérifier auprès de Mollie, on n’affirme rien');
    return;
  }
  if (!manquePiece && !pasDeCompte) {
    console.log('Alerte Mollie NON envoyée à ' + uid + ' (' + reason + ', onboarding « ' + (onb || 'inconnu') + ' ») : rien à faire de son côté');
    return;
  }
  const motif = manquePiece ? 'needs-data' : 'no_org';
  /* PAS DE COMPTE : ON DIT LA SOMME, PAR UN SEUL CANAL (l'éditeur, 07/11/2026). « Connectez
     votre compte de paiement » sans chiffre est une démarche ; « 85,00 € vous attendent »
     est de l'argent à soi. La notification pour qui l'a activée, l'e-mail pour les autres,
     jamais les deux — et c'est le noyau qui décide (une heure entre deux envois, sept
     jours sur un montant inchangé). La somme est d'abord écrite sur la fiche : c'est elle
     que l'écran d'accueil affiche, et c'est la même que celle du message. */
  if (pasDeCompte) {
    const net = await majNetMisDeCote(db, uid);
    let email = '', tokens = [], name = '';
    try {
      const ud = (await db.collection('users').doc(uid).get()).data() || {};
      email = ud.email || ''; tokens = ud.pushTokens || []; name = (ud.name || '').toString().slice(0, 60);
    } catch (_) {}
    const dec = ARGENT.rappelArgentDecider({net, aPush: tokens.length > 0, aMail: !!email,
      dernierNet: ad.mollieArgentDitNet, dernierAt: ad.mollieArgentDitAt, now: Date.now()});
    if (!dec.envoyer) { console.log('Argent mis de côté NON dit à ' + uid + ' : ' + dec.raison + ' (' + net + ' €)'); return; }
    try { await db.collection('artisans').doc(uid).set({mollieArgentDitNet: net, mollieArgentDitAt: Date.now(), mollieIssueNotified: motif, mollieIssueNotifiedAt: Date.now()}, {merge: true}); } catch (_) {}
    const T = ARGENT.rappelArgentTextes(net);
    if (dec.canal === 'push') {
      try {
        await getMessaging().sendEachForMulticast({
          tokens,
          data: {title: T.titre, body: T.corps, url: './?open=missions'},
          webpush: {fcmOptions: {link: '/?open=missions'}, headers: {Urgency: 'high'}},
        });
      } catch (e) { console.warn('argent mis de côté push', e); }
    } else {
      // Le même courriel que la relance du lundi : une seule mise en page, un seul ton.
      const attachments = [];
      try {
        const logo = require('fs').readFileSync(require('path').join(__dirname, 'mail-logo.png'));
        attachments.push({filename: 'ti-services.png', content: logo, cid: 'tilogo'});
      } catch (_) {}
      try {
        await sendMail(db, email, {subject: T.montant + ' t’attendent sur Ti-Services',
          html: mollieReminderHtml(name, Number(ad.mollieRelances) || 1, 'paiements', T.montant), attachments});
      } catch (e) { console.warn('argent mis de côté mail', e); }
    }
    return;
  }
  // Déjà dit, et rien n'a changé depuis.
  const vu = Number(ad.mollieIssueNotifiedAt) || 0;
  if (ad.mollieIssueNotified === motif && vu && (Date.now() - vu) < MOLLIE_RELANCE_MS) {
    console.log('Alerte Mollie NON envoyée à ' + uid + ' (' + motif + ') : déjà dit il y a moins de sept jours');
    return;
  }
  try { await db.collection('artisans').doc(uid).set({mollieIssueNotified: motif, mollieIssueNotifiedAt: Date.now()}, {merge: true}); } catch (_) {}
  let email = '', tokens = [], name = '';
  try {
    const u = await db.collection('users').doc(uid).get();
    const ud = u.data() || {};
    email = ud.email || ''; tokens = ud.pushTokens || []; name = (ud.name || '').toString().slice(0, 60);
  } catch (_) {}
  const link = APP_URL.replace(/\/$/, '') + '/?open=missions';
  // Un titre qui dit l'action, un corps qui dit laquelle. Rien d'autre.
  const titre = pasDeCompte ? 'Ti-Services · Une action pour être payé' : 'Ti-Services · Un document pour être payé';
  const corps = pasDeCompte
    ? 'Connectez votre compte de paiement pour recevoir vos gains, quelques minutes, une seule fois.'
    : 'Mollie a besoin d\'un justificatif pour ouvrir vos virements. Ouvrez l\'app pour le fournir.';
  if (tokens.length) {
    try {
      await getMessaging().sendEachForMulticast({
        tokens,
        data: {title: titre, body: corps, url: './?open=missions'},
        webpush: {fcmOptions: {link: '/?open=missions'}, headers: {Urgency: 'high'}},
      });
    } catch (e) { console.warn('mollieProblem push', e); }
  }
  if (email) {
    try {
      await sendMail(db, email, {
        subject: titre.replace('Ti-Services · ', ''),
        html: '<p>Bonjour ' + escHtmlS(name || '') + ',</p>'
          + '<p>' + escHtmlS(corps) + '</p>'
          + (manquePiece ? '<p>Mollie vous indique précisément ce qui manque (pièce d\'identité, IBAN…). Vos gains déjà acquis vous restent dus et partiront dès l\'ouverture.</p>' : '')
          + '<p>Une question ? Répondez à cet e-mail.</p>',
        // Le bouton de l'enveloppe mène ICI, et non à la racine : le geste demandé est
        // dans les missions.
        cta: {label: 'Ouvrir Ti-Services', url: link},
      });
    } catch (e) { console.warn('mollieProblem email', e); }
  }
}
// Bonne nouvelle proactive : le compte Mollie de l'artisan vient d'être validé — il peut
// désormais recevoir des missions et être payé automatiquement.
async function notifyArtisanMollieActivated(db, uid) {
  let email = '', tokens = [], name = '';
  try {
    const u = await db.collection('users').doc(uid).get();
    const ud = u.data() || {};
    email = ud.email || ''; tokens = ud.pushTokens || []; name = (ud.name || '').toString().slice(0, 60);
  } catch (_) {}
  if (tokens.length) {
    try {
      await getMessaging().sendEachForMulticast({
        tokens,
        data: {title: 'Ti-Services · Paiements activés 🎉', body: 'Votre compte de paiement est validé, vous pouvez recevoir des missions et être payé automatiquement.', url: './?open=missions'},
        webpush: {fcmOptions: {link: '/?open=missions'}, headers: {Urgency: 'high'}},
      });
    } catch (e) { console.warn('mollieActivated push', e); }
  }
  if (email) {
    try {
      await sendMail(db, email, {
        subject: 'Ti-Services · Vos paiements sont activés 🎉',
        html: '<p>Bonjour ' + escHtmlS(name || '') + ',</p>' +
              '<p>Bonne nouvelle : votre compte de paiement <b>Mollie</b> vient d\'être validé.</p>' +
              '<p>Vous pouvez désormais <b>accepter des missions</b>, et à chaque prestation validée, votre gain net (commission déduite) vous est <b>versé automatiquement</b>, sans aucun virement à faire.</p>' +
              '<p>À très vite,<br>L\'équipe Ti-Services</p>',
      });
    } catch (e) { console.warn('mollieActivated email', e); }
  }
}
// Re-synchronise le statut Mollie d'UN artisan : rafraîchit son jeton, interroge
// l'onboarding réel, met à jour sa fiche, et le prévient (dossier incomplet → alerte ;
// nouvellement actif → bonne nouvelle), chaque notification étant idempotente (drapeaux
// mollieIssueNotified / mollieActiveNotified) pour ne jamais spammer. Renvoie {status,
// active} ou null si rien à faire (pas d'organisation / pas de jeton / erreur). Partagé
// par mollieCheckStatus (app), le webhook Mollie (temps réel) et le balayage planifié.
// RATTRAPAGE DES SUPPLÉMENTS EN ATTENTE. Pourboire, heures déclarées en plus, coup de
// pouce : ces montants dépassent la somme réservée à la commande et se prélèvent à part.
// Sans carte mémorisée, le prélèvement direct est impossible et un lien de paiement est
// envoyé — que le client ne suit pas toujours. Dès qu'une carte est mémorisée (ou lors du
// balayage quotidien), on repasse sur tout ce qui reste dû et on le prélève, sans rien
// redemander. Renvoie le nombre de suppléments réellement encaissés ou relancés.
/* UN REFUS DE LA BANQUE SUR LE PAIEMENT D'UNE COMMANDE (enregistrement à 0 € ou
   empreinte) : on le compte, par identifiant — le webhook et le rattrapage peuvent voir
   le même. Au-delà de RELP.REFUS_CARTE_MAX, la commande ne propose plus de payer. On
   n'écrit jamais sur une demande qui n'existe plus (un set la recréerait). */
async function noterRefusCarte(ref, pay) {
  if (!ref || !pay || pay.status !== 'failed' || !pay.id) return;
  try {
    const s0 = await ref.get();
    if (!s0.exists) return;
    await ref.set({refusCarteIds: FieldValue.arrayUnion(String(pay.id))}, {merge: true});
  } catch (e) { console.warn('noterRefusCarte', e); }
}
async function relancerComplements(db, clientUid) {
  if (!mollieApiConfigured() || !clientUid) return 0;
  // Le mandat VALIDE d'aujourd'hui : c'est lui qui dit si une AUTRE carte a été donnée
  // depuis un refus. Mollie muet : on ne sait pas, donc on ne prélève pas seul.
  const MC = await mandatDuClient(db, clientUid);
  const mandatActuel = (MC.lu && MC.mandat && MC.mandat.statut === 'valid') ? String(MC.mandat.id || '') : '';
  let docs = [];
  try {
    docs = (await db.collection('requests').where('clientUid', '==', clientUid)
      .where('complementStatus', 'in', ['impossible', 'echec', 'a_regler']).get()).docs;
  } catch (e) { console.warn('relancerComplements requête', e); return 0; }
  let n = 0;
  for (const d of docs) {
    const r = d.data() || {};
    const montant = round2(Number(r.complementAmount) || 0);
    if (!(montant > 0.009)) continue;
    /* LE DERNIER PAIEMENT, TEL QUE MOLLIE LE VOIT. Ouvert : un seul lien à la fois.
       Payé (webhook perdu) : surtout ne pas prélever une seconde fois. Mollie muet : on
       ne fait rien de plus ce matin. */
    let lienOuvert = false; let dejaPaye = false;
    if (r.complementPaymentId) {
      try {
        const lp = await mollieApi('/payments/' + encodeURIComponent(String(r.complementPaymentId)), 'GET');
        if (!lp.ok) continue;
        const stp = String((lp.data && lp.data.status) || '');
        lienOuvert = stp === 'open';
        dejaPaye = stp === 'paid';
      } catch (_) { continue; }
    }
    const DEC = RELP.relanceDecider({statut: r.complementStatus, lienOuvert: lienOuvert, dejaPaye: dejaPaye,
      refusBanque: r.complementRefusBanque === true, mandatRefuse: r.complementRefusMandat || '',
      mandatActuel: (r.complementRefusBanque === true && !MC.lu) ? String(r.complementRefusMandat || '') : mandatActuel});
    if (DEC.geste === 'rien') { console.log('Supplément non relancé reqId=' + d.id + ' (' + DEC.motif + ')'); continue; }
    let out;
    try {
      // Le plafond ne peut pas être `montant` lui-même : il vient du TOTAL VALIDÉ de la
      // demande, recalculé ici, donc d'une source indépendante de ce qui a été stocké.
      out = await mollieChargeComplement(db, d.id, clientUid, montant,
        'Ti-Services · supplément · ' + (r.serviceName || r.service || 'prestation'),
        montantsDemande(r).gross);
    } catch (e) { console.warn('relancerComplements', d.id, e); continue; }
    if (!out || !out.ok) continue;                       // on retentera plus tard
    try {
      const suite = {complementStatus: out.direct ? 'en_cours' : 'a_regler',
        complementPaymentId: out.paymentId || '', complementCheckoutUrl: out.checkoutUrl || '',
        complementIssue: ''};
      // Une AUTRE carte : le refus d'hier ne la concerne pas. Refusée à son tour, le
      // webhook le notera de nouveau, sur ce mandat-là.
      if (DEC.motif === 'nouvelle-carte') suite.complementRefusBanque = false;
      await d.ref.update(suite);
    } catch (_) {}
    if (out.direct) n++;
    console.log('Supplément relancé reqId=' + d.id + ' ' + montant + ' €, ' + out.reason);
  }
  return n;
}
/* CE QUI L'ATTEND DÉJÀ, EN EUROS. Depuis qu'accepter n'exige plus Mollie, un
   prestataire peut avoir travaillé, été noté, et ne pas avoir touché un centime : son
   net est sur le solde Ti-Services en attendant son organisation. C'est le seul argument
   qui porte pour lui faire finir son inscription — et c'est un FAIT, pas une relance. */
async function netEnAttente(db, uid) { return (await sommesEnAttente(db, uid)).net; }
async function sommesEnAttente(db, uid) {
  let net = 0; let irroutable = 0;
  try {
    // Les trois jambes de versement (ARGENT.JAMBES) : une mission peut devoir son net
    // par le second paiement ou par les arrhes, pas seulement par l'empreinte. Deux
    // égalités sur des champs distincts : aucun index composite n'est requis.
    const vus = new Map();
    for (const [etat] of ARGENT.JAMBES) {
      const q = await db.collection('requests')
        .where('providerUid', '==', uid).where(etat, '==', 'unrouted').get();
      q.docs.forEach((d) => vus.set(d.id, d.data() || {}));
    }
    net = ARGENT.netMisDeCote(Array.from(vus.values()));
    irroutable = ARGENT.netIrroutable(Array.from(vus.values()));
  } catch (e) { console.warn('netEnAttente', uid, e); }
  return {net: round2(net), irroutable: round2(irroutable)};
}
/* LA SOMME MISE DE CÔTÉ VIT SUR LA FICHE DU PRESTATAIRE (`netMisDeCote`), écrite par le
   serveur seul : c'est ce que son écran d'accueil affiche. Elle est recalculée à chaque
   événement qui la change — un versement qui n'a pas pu partir, un rattrapage réussi —
   et par la relance du lundi, qui la remet d'aplomb si un événement a été manqué. Le
   client ne la calcule JAMAIS de son côté : un téléphone neuf n'a pas toutes les
   missions, et deux chiffres pour le même argent seraient le défaut. */
async function majNetMisDeCote(db, uid) {
  const so = await sommesEnAttente(db, uid);
  try { await db.collection('artisans').doc(uid).set({netMisDeCote: so.net, netIrroutable: so.irroutable}, {merge: true}); } catch (e) { console.warn('majNetMisDeCote', uid, e); }
  return so.net;
}

// RATTRAPAGE DES VERSEMENTS EN ATTENTE. Un artisan peut travailler dès que Mollie
// l'autorise à encaisser ; si ses virements ne sont pas encore ouverts, son net reste sur
// le solde plateforme (jamais perdu, mais pas versé). Dès que Mollie les ouvre, on repasse
// sur tout ce qui l'attendait et on le lui route — sans intervention humaine.
async function rerouteArtisanPayouts(db, uid, orgId) {
  if (!orgId) return 0;
  const n0 = await _rerouteArtisanPayoutsCorps(db, uid, orgId);
  try { await majNetMisDeCote(db, uid); } catch (_) {}
  return n0;
}
async function _rerouteArtisanPayoutsCorps(db, uid, orgId) {
  const q = await db.collection('requests')
    .where('providerUid', '==', uid).where('molliePayout', '==', 'unrouted').get();
  let n = 0;
  for (const d of q.docs) {
    const r = d.data() || {};
    const net = round2(Number(r.molliePayoutNet) || 0);
    if (!r.molliePaymentId || net <= 0) continue;   // net inconnu : régularisation à la main
    // Un refus DÉFINITIF (compte relié après le paiement) ne se retente pas : Mollie a
    // dit que le moment du paiement tranche. Le retenter toutes les quinze minutes
    // n'apprendrait rien et ferait croire à une panne de notre côté.
    if (!IRR.jambeRetentable({issue: r.molliePayoutIssue, motif: r.molliePayoutMotif})) continue;
    let ok = false;
    try {
      ok = await mollieRouteNet(r.molliePaymentId, orgId, net,
        'Ti-Services · ' + (r.serviceName || r.service || 'prestation') + (r.saleInvoiceNo ? (' · ' + r.saleInvoiceNo) : ''));
    } catch (e) { console.warn('rerouteArtisanPayouts', e); }
    if (ok) { try { await d.ref.update({molliePayout: 'routed', molliePayoutIssue: '', molliePayoutMotif: ''}); } catch (_) {}
      try { await db.collection('ledger').doc(d.id).set({molliePayout: 'routed'}, {merge: true}); } catch (_) {} n++; }
    else { try { await d.ref.update({molliePayoutMotif: routeMotif() || '', molliePayoutIssue: issueDuRefus(orgId)}); } catch (_) {} }
  }
  // MÊME RATTRAPAGE POUR LES SUPPLÉMENTS (pourboire, heures en plus, coup de pouce) :
  // encaissés sur un SECOND paiement, ils ont leur propre état de versement
  // (complementPayout) et restaient invisibles de ce rattrapage — un pourboire refusé au
  // routage ne repartait JAMAIS tout seul, même quand Mollie ouvrait les virements.
  const qc = await db.collection('requests')
    .where('providerUid', '==', uid).where('complementPayout', '==', 'unrouted').get();
  for (const d of qc.docs) {
    const r = d.data() || {};
    const montant = round2(Number(r.complementAmount) || 0);
    const net = (r.complementNet != null) ? round2(Number(r.complementNet) || 0)
      : round2(Math.max(0, montant - commissionDuComplement(r, montant)));
    if (!r.complementPaymentId || net <= 0) continue;
    if (!IRR.jambeRetentable({issue: r.complementPayoutIssue, motif: r.complementPayoutMotif})) continue;
    let ok = false;
    try {
      ok = await mollieRouteNet(r.complementPaymentId, orgId, net,
        'Ti-Services · supplément · ' + (r.serviceName || r.service || 'prestation'));
    } catch (e) { console.warn('rerouteArtisanPayouts supplément', e); }
    if (ok) { try { await d.ref.update({complementPayout: 'routed', complementPayoutIssue: '', complementPayoutMotif: ''}); } catch (_) {}
      try { await db.collection('ledger').doc(d.id).set({complementPayout: 'routed'}, {merge: true}); } catch (_) {} n++; }
    else { try { await d.ref.update({complementPayoutMotif: routeMotif() || '', complementPayoutIssue: issueDuRefus(orgId)}); } catch (_) {} }
  }
  if (n) console.log('Versements rattrapés pour ' + uid + ' : ' + n);
  return n;
}
async function syncArtisanMollie(db, uid) {
  if (!mollieOAuthConfigured()) return null;
  const artSnap = await db.collection('artisans').doc(uid).get();
  if (!artSnap.exists) return null;
  const ad = artSnap.data() || {};
  if (!ad.mollieOrgId) return null;
  // GARDE-FOU : la fiche pointe par erreur vers l'organisation Mollie de la PLATEFORME (CCS)
  // — liaison croisée (appareil connecté au compte Mollie de Ti-Services). On NE marque
  // JAMAIS actif et on nettoie la liaison erronée pour forcer une vraie ré-activation.
  const platformOrg = await molliePlatformOrgId();
  if (platformOrg && String(ad.mollieOrgId) === platformOrg) {
    await db.collection('artisans').doc(uid).set({mollieStatus: 'none', mollieOrgId: '', mollieDashboardUrl: '', mollieOnboardingStatus: 'wrong-account'}, {merge: true});
    return {status: 'wrong-account', active: false, dashboard: ''};
  }
  const tokSnap = await db.collection('mollieTokens').doc(uid).get();
  const refresh = tokSnap.exists ? ((tokSnap.data() || {}).refresh || '') : '';
  if (!refresh) return null;
  let tok;
  try {
    const basic = Buffer.from(process.env.MOLLIE_CLIENT_ID + ':' + process.env.MOLLIE_CLIENT_SECRET).toString('base64');
    const tr = await fetch(MOLLIE_TOKEN, {
      method: 'POST',
      headers: {'Authorization': 'Basic ' + basic, 'Content-Type': 'application/x-www-form-urlencoded'},
      body: 'grant_type=refresh_token&refresh_token=' + encodeURIComponent(refresh),
    });
    if (!tr.ok) { console.warn('syncArtisanMollie refresh', tr.status); return null; }
    tok = await tr.json();
  } catch (e) { console.warn('syncArtisanMollie refresh throw', e); return null; }
  // Mollie fait tourner le refresh-token : on garde le nouveau pour la fois suivante.
  if (tok.refresh_token) {
    try { await db.collection('mollieTokens').doc(uid).set({refresh: tok.refresh_token, updatedAt: FieldValue.serverTimestamp()}, {merge: true}); } catch (_) {}
  }
  const ready = await mollieOnboardingReady(tok.access_token);
  const prevStatus = ad.mollieStatus || 'none';
  const prevNotified = ad.mollieIssueNotified || '';
  // Lien vers le compte Mollie de l'artisan (page hébergée : compléter / gérer son dossier).
  // On le conserve pour que l'app puisse TOUJOURS proposer l'accès au compte Mollie.
  const dashboard = ready.dashboard || ad.mollieDashboardUrl || '';
  // PEUT TRAVAILLER : Mollie ouvre l'encaissement AVANT de finir de vérifier le dossier,
  // et cette vérification ne se déclenche qu'après une première transaction. Exiger le
  // dossier validé pour accepter une mission enfermait donc l'artisan dans un cercle :
  // pas de mission → pas de transaction → pas de validation → pas de mission. Dès que
  // Mollie l'autorise à encaisser, il peut travailler ; son net est mis de côté sur le
  // solde plateforme tant que ses virements ne sont pas ouverts, et part tout seul après.
  const peutTravailler = !!(ad.mollieOrgId && ready.canPay === true);
  const upd = {mollieStatus: ready.ok ? 'active' : 'pending', mollieOnboardingStatus: ready.status,
    mollieCanPay: ready.canPay !== false, mollieCanSettle: ready.canSettle !== false,
    mollieCanWork: peutTravailler, mollieDashboardUrl: dashboard};
  // DEPUIS QUAND CE DOSSIER ATTEND-IL ? Sans repère de temps, impossible de distinguer
  // dans la console une vérification qui suit son cours d'un dossier bloqué depuis des
  // semaines — ni de relancer Mollie avec une date. On horodate l'entrée en attente, et
  // on efface le repère à l'activation (le prochain blocage repartira de zéro).
  if (ready.ok) {
    if (ad.mollieSince) { upd.mollieSince = FieldValue.delete(); upd.mollieSinceEstime = FieldValue.delete(); }
  } else if (!ad.mollieSince) {
    upd.mollieSince = Date.now();
    // Le dossier existait AVANT qu'on se mette à compter : la vraie date de départ est
    // antérieure. On le dit plutôt que d'afficher un « depuis 0 jour » mensonger.
    if (prevStatus === 'pending') upd.mollieSinceEstime = true;
  }
  // Ses virements sont ouverts : on rattrape ce qui l'attendait. L'ancienne garde
  // (`=== false`) exigeait une transition observée ICI ; or le retour OAuth écrivait
  // déjà mollieCanSettle:true sans rerouter — la transition était « consommée » et le
  // rattrapage ne se déclenchait plus jamais (idem pour les fiches où le champ était
  // absent : undefined !== false). `!== true` couvre les deux cas, et une fois la fiche
  // à true, on ne repasse plus ici.
  if (ready.canSettle === true && ad.mollieCanSettle !== true) {
    try { await rerouteArtisanPayouts(db, uid, ad.mollieOrgId); } catch (e) { console.warn('reroute', e); }
  }
  if (ready.status === 'needs-data' && prevNotified !== 'needs-data') {
    upd.mollieIssueNotified = 'needs-data';
    upd.mollieIssueNotifiedAt = Date.now();
    // Le statut sort de `/onboarding/me`, lu trois lignes plus haut : rien à revérifier.
    try { await notifyArtisanMollieProblem(db, uid, 'needs-data', true); } catch (_) {}
  } else if (ready.ok) {
    if (prevNotified) { upd.mollieIssueNotified = ''; upd.mollieIssueNotifiedAt = 0; }
    // Transition vers « actif » → on prévient l'artisan (une seule fois).
    if (prevStatus !== 'active' && ad.mollieActiveNotified !== true) {
      upd.mollieActiveNotified = true;
      try { await notifyArtisanMollieActivated(db, uid); } catch (_) {}
    }
  }
  await db.collection('artisans').doc(uid).set(upd, {merge: true});
  return {status: ready.status, active: ready.ok, dashboard: dashboard};
}
/* Appel bas-niveau à l'API Mollie. Renvoie {ok, data|status}.
 * UN JETON PAR USAGE, ET CELUI QUI TOUCHE L'ARGENT NE BOUGE PAS. `jeton` est facultatif :
 * sans lui c'est `MOLLIE_ACCESS_TOKEN`, la clé de profil d'aujourd'hui, et AUCUN des appels
 * existants n'en passe — ils sortent donc inchangés, au caractère près. Il n'existe que
 * pour les client links, voir `mollieCreerClientLink`. */
async function mollieApi(path, method, body, jeton) {
  try {
    const res = await fetch(MOLLIE_API + path, {
      method: method || 'GET',
      headers: {'Authorization': 'Bearer ' + (jeton || process.env.MOLLIE_ACCESS_TOKEN), 'Content-Type': 'application/json'},
      body: body ? JSON.stringify(body) : undefined,
    });
    const txt = await res.text();
    let data = null; try { data = txt ? JSON.parse(txt) : null; } catch (_) {}
    if (!res.ok) { console.warn('mollieApi', method, path, res.status, (txt || '').slice(0, 300)); return {ok: false, status: res.status, data: data}; }
    return {ok: true, data: data};
  } catch (e) { console.warn('mollieApi throw', method, path, e); return {ok: false, error: String(e)}; }
}
// ORGANISATION MOLLIE DE LA PLATEFORME (CCS). Sert de garde-fou anti-liaison croisée :
// si un artisan lance l'onboarding sur un appareil DÉJÀ connecté au compte Mollie de
// Ti-Services/CCS, l'OAuth relie par erreur l'organisation de la PLATEFORME comme compte
// de versement de l'artisan (elle est « complète » → faux « actif » très problématique).
// On refuse ce cas en comparant l'org connectée à celle de la plateforme. C'est aussi la
// destination d'une LIBÉRATION (payoutLiberer). Mémorisé par instance une fois connu ;
// un échec ne se mémorise pas. Renvoie '' si le jeton plateforme n'est pas configuré.
// `/organizations/me` refuse une clé de profil : la configuration prend le relais
// (IRR.orgPlateforme, MOLLIE_PLATFORM_ORG_ID pour la changer sans toucher au code).
let _platformOrgId = null;
async function molliePlatformOrgId() {
  if (_platformOrgId) return _platformOrgId;
  if (!mollieApiConfigured()) return '';
  let depuisMollie = '';
  try {
    const r = await mollieApi('/organizations/me', 'GET');
    depuisMollie = (r.ok && r.data && r.data.id) ? String(r.data.id) : '';
  } catch (_) {}
  const org = IRR.orgPlateforme(depuisMollie, process.env.MOLLIE_PLATFORM_ORG_ID || IRR.ORG_PLATEFORME);
  if (org) _platformOrgId = org;
  return org;
}
/* ============================================================================
 * WHATSAPP BUSINESS CLOUD API — alerte directe à l'artisan (officiel, Meta).
 *
 * POURQUOI : les notifications push (FCM) ne suffisent pas toujours (PWA iOS
 * fermée, jeton expiré). Un message WhatsApp arrive de façon fiable. On l'envoie
 * en PLUS du push, surtout pour les demandes DIRIGÉES (un client redemande un
 * artisan précis) — l'artisan doit être prévenu à coup sûr.
 *
 * ÉTAT : prêt mais INERTE tant que les secrets ne sont pas configurés (même
 * logique que Mollie). Sans secret, whatsAppConfigured() renvoie false → no-op.
 *
 * POUR ACTIVER (compte Meta WhatsApp Business à ouvrir) :
 *   1) Créer un numéro WhatsApp Business + un token permanent + récupérer le
 *      Phone Number ID dans Meta Business Manager (developers.facebook.com).
 *   2) Faire APPROUVER un modèle (template) de message, ex. « nouvelle_demande »,
 *      langue « fr », catégorie UTILITY, avec 2 variables de corps :
 *        {{1}} = intitulé de la prestation, {{2}} = secteur (ou « pour vous »).
 *      Exemple de corps :
 *        « Ti-Services : nouvelle demande {{1}} · {{2}}. Ouvrez l'app pour
 *          accepter avant les autres. »
 *   3) Recueillir l'OPT-IN de l'artisan (case notifWa déjà présente à
 *      l'inscription / réglages) — obligatoire (politique WhatsApp + RGPD).
 *   4) firebase functions:secrets:set WHATSAPP_TOKEN
 *      firebase functions:secrets:set WHATSAPP_PHONE_ID
 *      (optionnel) firebase functions:secrets:set WHATSAPP_TEMPLATE
 *   5) Déclarer les secrets sur la fonction notifyArtisansNewRequest, ex. :
 *        onDocumentCreated({document:'requests/{reqId}',
 *          secrets:['WHATSAPP_TOKEN','WHATSAPP_PHONE_ID','WHATSAPP_TEMPLATE']}, ...)
 *      NB : ne PAS déclarer un secret inexistant (le déploiement échouerait) —
 *      c'est pourquoi la déclaration est absente tant que le compte n'est pas ouvert.
 * ========================================================================== */
const WA_GRAPH = 'https://graph.facebook.com/v20.0';
function whatsAppConfigured() { return !!(process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_ID); }
// Numéro au format international SANS « + » (attendu par l'API). Gère le 0 de
// tête (numéro national) : 0690… → 590690…, sinon indicatif France 33.
// WhatsApp veut les chiffres SANS le « + » ; la règle, elle, est celle de `telE164`.
function waIntl(phone) { return telE164(phone).slice(1); }
// Envoi best-effort d'un message modèle WhatsApp. No-op sûr si non configuré.
async function sendWhatsAppTemplate(toPhone, param1, param2) {
  if (!whatsAppConfigured()) return false;
  const to = waIntl(toPhone);
  if (!to) return false;
  const template = process.env.WHATSAPP_TEMPLATE || 'nouvelle_demande';
  try {
    const res = await fetch(WA_GRAPH + '/' + encodeURIComponent(process.env.WHATSAPP_PHONE_ID) + '/messages', {
      method: 'POST',
      headers: {'Authorization': 'Bearer ' + process.env.WHATSAPP_TOKEN, 'Content-Type': 'application/json'},
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to,
        type: 'template',
        template: {
          name: template,
          language: {code: 'fr'},
          components: [{type: 'body', parameters: [
            {type: 'text', text: (param1 || 'prestation').toString().slice(0, 60)},
            {type: 'text', text: (param2 || 'Saint-Barth').toString().slice(0, 60)},
          ]}],
        },
      }),
    });
    if (!res.ok) { console.warn('sendWhatsAppTemplate HTTP', res.status, await res.text()); return false; }
    return true;
  } catch (e) { console.warn('sendWhatsAppTemplate', e); return false; }
}

exports.notifyAdminNewArtisan = onDocumentCreated({document: 'artisans/{artisanId}', secrets: [SMTP_PASS]}, async (event) => {
  const snap = event.data;
  if (!snap) return;
  const a = snap.data() || {};

  // On n'alerte que pour une candidature réellement en attente de validation.
  if ((a.status || 'attente') !== 'attente') return;

  const db = getFirestore();
  const tokensSnap = await db.collection('adminTokens').get();
  const tokens = tokensSnap.docs.map((d) => d.id).filter(Boolean);
  const name = (a.name || 'Un artisan').toString().slice(0, 80);
  // E-MAIL SYSTÉMATIQUE : une candidature est rare et importante — sans jeton admin
  // enregistré, elle passait totalement inaperçue (aucun repli n'existait).
  // Grille refusée : le souhait tarifaire du candidat est LA matière de la discussion —
  // il doit sauter aux yeux dès l'e-mail, pas se découvrir en ouvrant la fiche.
  let grille = '';
  if (a.acceptsGrille === false) {
    const dn = a.desiredNetRates || {};
    const lignes = Object.keys(dn).map((c) => '<li>' + escHtmlS(c) + ' : <b>' + escHtmlS(String(dn[c])) + ' € net/h</b></li>').join('');
    grille = '<p>⚠️ <b>Il n\'applique pas la grille tarifaire.</b>' + (lignes
      ? ' Prix net souhaité :</p><ul>' + lignes + '</ul>'
      : ' Aucun prix souhaité indiqué.</p>');
  }
  try {
    await sendMail(db, ADMIN_EMAIL, {
      subject: 'Ti-Services · Nouvelle candidature, ' + name + (a.acceptsGrille === false ? ' (hors grille)' : ''),
      html: '<p><b>' + escHtmlS(name) + '</b> souhaite rejoindre Ti-Services.</p>' + grille
        + '<p>Ouvrez la console admin pour examiner le dossier et valider ou refuser.</p>',
    });
  } catch (e) { console.warn('newArtisan mail', e && e.message); }
  if (!tokens.length) {
    console.log('Aucun jeton admin enregistré, e-mail seul.');
    return;
  }
  const message = {
    tokens,
    data: {
      title: 'Console admin · Nouvelle candidature',
      body: name + ' souhaite rejoindre Ti-Services.',
      url: './?open=admin',
    },
    webpush: {
      fcmOptions: {link: '/'},
      headers: {Urgency: 'high'},
    },
  };

  const res = await getMessaging().sendEachForMulticast(message);
  console.log(`Push envoyés : ${res.successCount}/${tokens.length}`);

  // Nettoyage des jetons devenus invalides (appareil désinscrit, etc.).
  const dels = [];
  res.responses.forEach((r, i) => {
    if (!r.success) {
      const code = r.error && r.error.code;
      if (code === 'messaging/registration-token-not-registered' ||
          code === 'messaging/invalid-argument' ||
          code === 'messaging/invalid-registration-token') {
        dels.push(db.collection('adminTokens').doc(tokens[i]).delete());
      }
    }
  });
  if (dels.length) await Promise.all(dels);
});

/**
 * assignFounderSpot : programme « Artisan Fondateur ». Il n'y a plus de quota — est
 * ambassadeur TOUT prestataire dont la fiche est créée avant l'ouverture aux clients.
 * Le champ founder est posé par le serveur, jamais par le client. Après l'ouverture,
 * les nouvelles fiches naissent sans avantage.
 */
exports.assignFounderSpot = onDocumentCreated('artisans/{artisanId}', async (event) => {
  const snap = event.data;
  if (!snap) return;
  try {
    const cur = snap.data() || {};
    // Statut déjà tranché (reprise de fiche, import) : on ne retouche pas.
    if (typeof cur.founder === 'boolean') return;
    const avantOuverture = Date.now() < FOUNDER_LAUNCH_MS;
    await snap.ref.set(avantOuverture
      // founderSince démarre la fenêtre d'avantage ; elle ne court qu'à partir de
      // l'ouverture (cf. founderStartMs), jamais avant.
      ? {founder: true, founderSince: FieldValue.serverTimestamp()}
      : {founder: false}, {merge: true});
  } catch (e) {
    console.error('assignFounderSpot', e);
  }
});

/**
 * notifyArtisansNewRequest : à chaque nouvelle demande client « pending »,
 * notifie par push tous les artisans validés proposant le service demandé
 * (premier arrivé, premier servi). Les jetons sont lus dans users/{uid}.pushTokens.
 */
/**
 * FILET E-MAIL. La notification d'une nouvelle demande ne partait QUE par push. Or le push
 * exige que l'artisan ait installé l'application ET accepté les alertes — sa propre fiche
 * admin le dit quand ce n'est pas le cas : « Aucun appareil notifié — il ne verra pas les
 * demandes ». On s'arrêtait alors sur « aucun jeton enregistré » et RIEN ne partait : le
 * client attendait une réponse qui ne pouvait pas venir. L'e-mail, lui, marche toujours.
 *
 * Il ne part qu'à ceux qui n'ont AUCUN appareil joignable — jamais en double d'un push.
 * Appelé aux DEUX endroits qui diffusent une demande : la création (demandes sans verrou
 * de paiement) et le passage à « pending » (le cas normal, après autorisation de la carte).
 */
const ANTI = require('./anti-abus');
const CATP = require('./catalogue-prestataire');
const DEPASSE = require('./creneau-depasse');
const REPRISE = require('./reprise-commande');
const ARCH = require('./archive-messages');
const DEP = require('./journal-departs');
const PASSE = require('./recherche-passe');
const QUAND = require('./quand-disparu');
const ARGENT = require('./argent-mis-de-cote');
const CSE = require('./complement-sans-etat');
const IRR = require('./versement-irroutable');
const ENC = require('./encaissement');
const CANP = require('./canaux-prevenus');
const RELP = require('./relance-paiement');
const RPT = require('./relance-pointage');
const SERIE = require('./serie-recurrente');
const MF = require('./mentions-facture');
const FS = require('./fiche-sirene');
/* LE COMPTEUR DU JOUR. Un document par clé et par jour dans `quotas` — collection
 * SERVEUR (aucune règle ne l'ouvre, l'Admin SDK passe outre). Transaction : deux demandes
 * simultanées ne peuvent pas lire le même nombre et l'écrire deux fois.
 * EN CAS DE PANNE DU COMPTEUR, ON LAISSE PASSER : un service qui se bloque tout seul
 * parce qu'une écriture a échoué serait pire que le risque qu'il couvre. La trace, elle,
 * part dans le journal. */
async function _quotaJour(db, cle, plafond) {
  const jour = jourStBarth();
  const ref = db.doc('quotas/' + cle + '__' + jour);
  try {
    return await db.runTransaction(async (tx) => {
      const sn = await tx.get(ref);
      const n = sn.exists ? (Number((sn.data() || {}).n) || 0) : 0;
      const d = ANTI.quotaDecide(n, plafond);
      if (d.ok) tx.set(ref, { n: d.n, j: jour, maj: FieldValue.serverTimestamp() }, { merge: true });
      return d;
    });
  } catch (e) {
    console.warn('[quota] ' + cle + ' : ' + (e && e.message));
    return { ok: true, n: 0, plafond: plafond, franchit: false, panne: true };
  }
}
/* PRÉVENIR L'ADMINISTRATEUR, UNE FOIS PAR JOUR ET PAR SUJET. Une alerte qui part à chaque
 * message refusé deviendrait elle-même l'inondation qu'on empêche. */
async function _alerteAbus(db, cle, sujet, texte) {
  try {
    const une = await _quotaJour(db, 'alerte-' + cle, 1);
    if (!une.ok) return;
    await sendMail(db, ADMIN_EMAIL, { subject: 'Ti-Services · ' + sujet,
      html: '<p>' + escHtmlS(texte) + '</p><p style="color:#666;font-size:13px">Alerte envoyée une seule fois par jour. '
        + 'Le plafond protège la réputation du domaine : au-delà, les messages ne partent pas.</p>' });
  } catch (e) { console.warn('alerteAbus', e && e.message); }
}
const EST_PROD = (process.env.GCLOUD_PROJECT || 't-service-prod').indexOf('prod') >= 0;

/* LES JETONS D'UN GROUPE D'ARTISANS, EN RESPECTANT CE QU'ILS ONT CHOISI.
   Le chemin de la CRÉATION faisait ces trois contrôles ; celui de la RÉOUVERTURE lisait
   `pushTokens` et rien d'autre. Or en production TOUTE commande passe par la réouverture
   (elle naît « pending_payment » et ne devient « pending » qu'après l'autorisation de la
   carte) : les trois contrôles ne servaient donc jamais là où ça compte.

   1. LE COMPTE N'EST PLUS ARTISAN (redevenu client) : il recevait encore des
      « nouvelle prestation » tant que sa fiche traînait.
   2. IL A COUPÉ SES NOTIFICATIONS (`notifOn === false`) : son refus était ignoré — et,
      pire, un jeton périmé le faisait compter comme « joignable », donc il ne recevait
      pas non plus l'E-MAIL DE SECOURS. Il n'était prévenu par AUCUN chemin.
   3. DEUX COMPTES SUR UN MÊME TÉLÉPHONE : le jeton appartient à l'appareil, pas au
      compte. Sans consentement enregistré, il revient au dernier qui l'a inscrit
      (`fcmOwners`), sinon un ex-artisan devenu client recevrait les missions de l'autre. */
async function _jetonsArtisans(db, uids) {
  const tokenToUid = {};
  const consent = {};
  await Promise.all((uids || []).map(async (uid) => {
    try {
      const u = await db.collection('users').doc(uid).get();
      const ud = u.data() || {};
      if (ud.role && ud.role !== 'artisan') return;
      if (typeof ud.notifOn === 'boolean') consent[uid] = ud.notifOn;
      (ud.pushTokens || []).forEach((tok) => { tokenToUid[tok] = uid; });
    } catch (_) {}
  }));
  await Promise.all(Object.keys(tokenToUid).map(async (tok) => {
    try {
      const uid = tokenToUid[tok];
      if (consent[uid] === true) return;
      if (consent[uid] === false) { delete tokenToUid[tok]; return; }
      const o = await db.collection('fcmOwners').doc(tok).get();
      const od = o.exists ? (o.data() || {}) : null;
      if (od && od.uid && od.uid !== uid) delete tokenToUid[tok];
    } catch (_) {}
  }));
  return tokenToUid;
}

/* CE QUI EST PARTI, ÉCRIT SUR LA DEMANDE ELLE-MÊME.
   « Rien ne semble être parti. » On ne pouvait pas lui répondre : la diffusion décide en
   silence — garantie refusée, plafond atteint, aucun artisan du métier, personne de
   disponible sur le créneau — et ne laisse qu'une ligne dans les journaux du serveur,
   que la console ne lit pas. Le fait vit désormais SUR LA DEMANDE : combien de
   prestataires visés, combien par notification, combien par e-mail, et la RAISON quand
   personne n'a été prévenu.

   AUCUN NOM, AUCUNE ADRESSE : des nombres et un motif d'une liste fermée. La demande est
   lisible par son client et par les artisans validés — ce qu'on y écrit doit pouvoir
   être lu par eux sans rien révéler de personne.

   LE CHAMP EST RÉSERVÉ AU SERVEUR (`serverKeys` dans les règles) : laissé libre, un
   compte pourrait écrire « 12 prestataires prévenus » sur sa propre demande, et la
   console afficherait ce chiffre comme un fait. */
const DIFFUSION_MOTIFS = ['envoyee', 'sans-garantie', 'plafond-client', 'aucun-artisan',
  'aucun-disponible', 'dirige-introuvable'];
function dateMsServeur(v) {
  if (v == null || v === '') return 0;
  if (v && typeof v.toMillis === 'function') return Number(v.toMillis()) || 0;
  const n = Number(v); return isFinite(n) ? n : 0;
}
const PREVENUS_MAX = 80;
function _uidsPrevenus(info) {
  const l = Array.isArray((info || {}).uids) ? info.uids : [];
  return l.filter((u) => typeof u === 'string' && u && u.length <= 128).slice(0, PREVENUS_MAX);
}
function _canauxBornes(info) {
  const c = (info || {}).canaux;
  if (!c || typeof c !== 'object') return {};
  const out = {};
  Object.keys(c).slice(0, PREVENUS_MAX).forEach((u) => {
    if (u && u.length <= 128 && CANP.CANAUX.indexOf(c[u]) >= 0) out[u] = c[u];
  });
  return Object.keys(out).length ? { canaux: out } : {};
}
async function _noterDiffusion(db, reqId, info) {
  try {
    if (!reqId) return;
    const m = String((info || {}).motif || '');
    await db.collection('requests').doc(reqId).set({
      diffusion: {
        at: FieldValue.serverTimestamp(),
        motif: DIFFUSION_MOTIFS.indexOf(m) >= 0 ? m : 'envoyee',
        cibles: Math.max(0, Math.round(Number((info || {}).cibles) || 0)),
        push: Math.max(0, Math.round(Number((info || {}).push) || 0)),
        mail: Math.max(0, Math.round(Number((info || {}).mail) || 0)),
      },
      /* QUI A ÉTÉ PRÉVENU, ET PAS SEULEMENT COMBIEN. « Est-ce que je peux voir si les
         artisans concernés ont passé la demande ou l'ont refusée ? » — la console ne
         gardait que des NOMBRES : elle ne pouvait donc nommer personne. La liste
         s'ACCUMULE (création, relance, réouverture) : un artisan prévenu une fois l'a
         été, une relance ne l'efface pas. Bornée, comme toute liste écrite ici. */
      ...(_uidsPrevenus(info).length ? { prevenus: FieldValue.arrayUnion(..._uidsPrevenus(info)) } : {}),
      /* ET PAR QUEL CANAL, pour chacun (l'éditeur, 22/11/2026 : « on relance par WhatsApp
         surtout ceux qui reçoivent juste le mail »). Fusionné clé par clé : une relance
         met à jour ceux qu'elle prévient, sans effacer les autres. */
      ..._canauxBornes(info),
    }, { merge: true });
  } catch (e) { console.warn('_noterDiffusion', reqId, e); }
}

async function mailArtisansSansAppareil(db, artById, targetUids, tokenToUid, r, dirigee, suivi) {
  const S = suivi || { mailes: [], plafonnes: [] };
  try {
    const joignables = {};
    Object.keys(tokenToUid || {}).forEach((tok) => { joignables[tokenToUid[tok]] = true; });
    const sansAppareil = (targetUids || []).filter((uid) => !joignables[uid]);
    if (!sansAppareil.length) return 0;
    const svcM = (r.serviceName || 'une prestation').toString().slice(0, 60);
    const zoneM = (r.zone || '').toString().slice(0, 40);
    // Une demande « à tout moment » n'a pas d'heure : les 14:00 de départ du menu grisé
    // ne sont pas un rendez-vous, l'e-mail ne doit pas en annoncer un.
    const soupleM = (r.slotFlex === 'day' || r.slotFlex === 'week');
    const heureM = soupleM ? (r.slotFlex === 'week' ? ', n’importe quel jour de la semaine' : ', à tout moment de la journée')
      : (/^\d{1,2}:\d{2}$/.test(String(r.slot || '')) ? (' à ' + r.slot) : '');
    const quandM = ((r.when || '') + heureM).trim().slice(0, 60);
    const lien = APP_URL.replace(/\/$/, '') + '/?open=missions';
    let plafonnes = 0, envoyes = 0, muets = 0;
    await Promise.all(sansAppareil.map(async (uid) => {
      const a = artById[uid] || {};
      const mail = (a.email || '').trim();
      /* SANS APPAREIL ET SANS ADRESSE, PERSONNE NE LE PRÉVIENT. On comptait pourtant ce
         prestataire comme courriellé : le journal — et maintenant la console — annonçait
         un envoi qui n'a pas eu lieu. C'est un fait d'exploitation, pas un détail : un
         prestataire validé que rien ne peut joindre ne prendra jamais une mission. */
      if (!mail) { muets++; return; }
      // PLAFOND PAR PRESTATAIRE : il protège la personne qui reçoit, quelle que soit
      // l'origine des demandes. C'est le dernier filet, après la garantie et le plafond
      // par client.
      const q = await _quotaJour(db, 'mail-pro-' + uid, ANTI.MAILS_JOUR_PRESTATAIRE);
      if (!q.ok) { plafonnes++; if (S.plafonnes) S.plafonnes.push(uid); return; }
      try {
        await sendMail(db, mail, {
          subject: (dirigee ? 'Une demande vous est réservée, ' : 'Nouvelle demande, ') + svcM,
          html: '<p>Bonjour ' + escHtmlS((a.name || '').split(' ')[0] || '') + ',</p>'
            + (dirigee
              ? '<p>Un client vous demande <b>directement</b> sur Ti-Services.</p>'
              : '<p>Une nouvelle demande vient d\'être publiée sur Ti-Services.</p>')
            + '<ul><li><b>Prestation :</b> ' + escHtmlS(svcM) + '</li>'
            + (zoneM ? ('<li><b>Secteur :</b> ' + escHtmlS(zoneM) + '</li>') : '')
            + (quandM ? ('<li><b>Quand :</b> ' + escHtmlS(quandM) + '</li>') : '')
            + '</ul>'
            + (dirigee
              ? '<p>Elle vous est réservée : elle n\'est proposée à personne d\'autre tant que vous n\'avez pas répondu.</p>'
              : '<p>Premier arrivé, premier servi.</p>')
            + '<p style="color:#666;font-size:13px">Vous recevez cet e-mail parce qu\'aucun appareil n\'est encore relié à votre compte. '
            + 'Activez les notifications dans l\'application : vous serez prévenu en quelques secondes au lieu de quelques minutes.</p>',
          // Un lien nu au fil du texte se remarque mal pour une demande qui part au
          // premier qui répond : c'est le bouton de l'enveloppe, et il mène aux missions.
          cta: {label: 'Ouvrir mes missions', url: lien},
        });
        envoyes++;
        if (S.mailes) S.mailes.push(uid);
      } catch (e) { console.warn('mailArtisansSansAppareil', uid, e); }
    }));
    console.log('E-mail « nouvelle demande » à ' + envoyes + ' artisan(s) sans appareil notifié'
      + (plafonnes ? (', ' + plafonnes + ' au-delà du plafond du jour') : '')
      + (muets ? (', ' + muets + ' sans adresse e-mail') : '') + '.');
    if (muets) {
      await _alerteAbus(db, 'pro-injoignable', 'prestataire(s) injoignable(s)',
        muets + ' prestataire(s) validé(s) n\'ont NI appareil notifié NI adresse e-mail : '
        + 'aucune demande ne peut leur parvenir. Ouvrez leur fiche et complétez-la.');
    }
    if (plafonnes) {
      await _alerteAbus(db, 'mail-pro-plafond', 'plafond d\'e-mails atteint',
        plafonnes + ' prestataire(s) ont atteint le plafond de ' + ANTI.MAILS_JOUR_PRESTATAIRE
        + ' e-mails de mission pour aujourd\'hui. Leurs alertes suivantes ne partiront pas avant demain.');
    }
    return envoyes;
  } catch (e) { console.warn('mailArtisansSansAppareil', e); return 0; }
}

/* LE MESSAGE D'UNE NOUVELLE MISSION, ÉCRIT UNE FOIS : la diffusion et « Prévenir quand
   même » envoient le même. */
function messageNouvelleMission(r, preferred, tokens) {
  const svcName = (r.serviceName || 'Nouvelle prestation').toString().slice(0, 60);
  const zone = (r.zone || '').toString().slice(0, 40);
  const cliFirst = (r.clientName || 'Un client').toString().split(' ')[0].slice(0, 30);
  return {
    tokens,
    data: {
      title: preferred ? '🌟 Demande réservée pour vous' : 'Espace artisan · Nouvelle mission',
      body: preferred
        ? (cliFirst + ' vous demande directement, ' + svcName + (zone ? ' · ' + zone : '') + '. Hors file d’attente, rien que pour vous.')
        : (svcName + (zone ? ' · ' + zone : '') + ', premier arrivé, premier servi.'),
      url: './?open=missions',
    },
    webpush: { fcmOptions: { link: '/?open=missions' }, headers: { Urgency: 'high' } },
  };
}

/* ── LE NUMÉRO DE COMMANDE (l'éditeur, 29/12/2026) ──
   « En cas de litige aucun numéro de commande ne peut être transmis. Les numéros sont
   donnés de manière aléatoire pour ne pas deviner un ordre. » Le tirage est dans
   `numero-commande.js` ; ici, la RÉSERVATION : un document `numerosCommande/{numéro}` créé
   dans la même transaction que l'écriture sur la commande. Deux commandes ne peuvent donc
   jamais porter le même numéro, et un numéro attribué ne change plus. Le client ne
   l'écrit pas (règle : `orderNo` est un champ serveur). */
const NC = require('./numero-commande');
async function attribuerNumeroCommande(db, reqId) {
  const ref = db.collection('requests').doc(reqId);
  for (let essai = 0; essai < 6; essai++) {
    const no = NC.numeroDepuisOctets(crypto.randomBytes(24));
    if (!no) continue;
    try {
      const res = await db.runTransaction(async (tx) => {
        const r = await tx.get(ref);
        if (!r.exists) return {fin: ''};
        const deja = String((r.data() || {}).orderNo || '');
        if (NC.numeroValide(deja)) {
          const idx = await tx.get(db.collection('numerosCommande').doc(deja));
          if (idx.exists && (idx.data() || {}).reqId === reqId) return {fin: deja};
        }
        const nref = db.collection('numerosCommande').doc(no);
        const n = await tx.get(nref);
        if (n.exists) return {fin: null};      // déjà pris : on retire au sort
        tx.set(nref, {reqId: reqId, at: FieldValue.serverTimestamp()});
        /* UNE FACTURE ÉMISE NE CHANGE PAS (expert-comptable, 29/12/2026 ; BOI-CF-COM-10-10-30
           § 300) : une commande déjà facturée ou réglée qui reçoit son numéro après coup le
           garde pour la recherche, mais sa facture ne l'imprimera jamais. */
        const dd = r.data() || {};
        const tardif = !!(dd.saleInvoiceNo || dd.invNo || dd.status === 'paid' || dd.status === 'cancelled');
        tx.update(ref, tardif ? {orderNo: no, orderNoTardif: true} : {orderNo: no});
        return {fin: no};
      });
      if (res.fin !== null) return res.fin;
    } catch (e) { console.warn('attribuerNumeroCommande', reqId, e); }
  }
  console.error('attribuerNumeroCommande : aucun numéro attribué à ' + reqId);
  return '';
}
/* ── LA TRACE DE LA VALIDATION FINALE (l'éditeur, 29/12/2026) ──
   « La trace de sa validation est conservée dans la console : en cas de litige, je peux lui
   montrer qu'il a bien accepté le paiement. » Au passage à « paid », on note QUI l'a fait
   (le compte qui a écrit, donné par Firestore, pas par le téléphone), QUAND (heure du
   serveur) et POUR COMBIEN (même calcul que la facture). Dans `validations/{reqId}` et
   pas sur la demande : une écriture sur la demande relancerait `settleCommission` pendant
   qu'il travaille. `create` : une seule trace, jamais réécrite. */
exports.tracerValidation = onDocumentUpdatedWithAuthContext({document: 'requests/{reqId}', secrets: ['MOLLIE_ACCESS_TOKEN']}, async (event) => {
  const before = (event.data && event.data.before && event.data.before.data()) || {};
  const after = (event.data && event.data.after && event.data.after.data()) || {};
  if (before.status === 'paid' || after.status !== 'paid') return;
  const db = getFirestore();
  const authId = String(event.authId || '');
  const par = after.validationAuto ? 'auto'
    : (authId && authId === after.clientUid ? 'client'
      : (before.status === 'disputed' ? 'arbitrage' : 'autre'));
  const M = montantsDemande(after);
  let carte = null;
  try { const md = await mandatDuClient(db, after.clientUid); if (md.mandat && md.mandat.last4) carte = {brand: md.mandat.brand, last4: md.mandat.last4}; } catch (_) {}
  const trace = {
    reqId: event.params.reqId, par: par, uid: authId.slice(0, 128), authType: String(event.authType || '').slice(0, 40),
    avant: String(before.status || '').slice(0, 20), at: FieldValue.serverTimestamp(),
    montant: round2(M.gross), pourboire: round2(M.tip || 0), heures: (after.finalHours != null ? Number(after.finalHours) : null),
    consenti: (after.totalConsenti != null ? Number(after.totalConsenti) : null),
    clientUid: String(after.clientUid || ''), clientNom: String(after.clientName || '').slice(0, 80),
    orderNo: NC.numeroValide(after.orderNo) ? after.orderNo : '', carte: carte,
  };
  try { await db.collection('validations').doc(event.params.reqId).create(trace); }
  catch (e) { if (!/already exists|ALREADY_EXISTS/i.test(String(e && e.message))) console.warn('tracerValidation', event.params.reqId, e); }
});
exports.numeroterCommande = onDocumentCreated('requests/{reqId}', async (event) => {
  await attribuerNumeroCommande(getFirestore(), event.params.reqId);
});
/* LES COMMANDES D'AVANT LE NUMÉRO en reçoivent un, à la demande de la console. On n'écrit
   QUE ce champ : rien d'autre de la commande ne bouge, et une commande qui en a déjà un
   le garde. Réservé à l'administrateur. */
exports.numeroterCommandesAnciennes = onCall(async (request) => {
  _adminOuRefus(request);
  const db = getFirestore();
  const snap = await db.collection('requests').get();
  let faits = 0, deja = 0;
  for (const d of snap.docs) {
    if (NC.numeroValide((d.data() || {}).orderNo)) { deja++; continue; }
    if (faits >= 400) break;
    if (await attribuerNumeroCommande(db, d.id)) faits++;
  }
  console.log('numeroterCommandesAnciennes : ' + faits + ' numéro(s) attribué(s), ' + deja + ' déjà numérotée(s)');
  return {faits: faits, deja: deja};
});

exports.notifyArtisansNewRequest = onDocumentCreated({document: 'requests/{reqId}', secrets: [SMTP_PASS]}, async (event) => {
  const snap = event.data;
  if (!snap) return;
  const r = snap.data() || {};
  // Statut EXPLICITE exigé. Le repli « || 'pending' » traitait un document sans statut —
  // par exemple recréé par accident — comme une demande ouverte, et l'envoyait à tous.
  if (r.status !== 'pending') return;

  const svc = r.service;
  const db = getFirestore();

  /* UNE DEMANDE NÉE DÉJÀ OUVERTE DOIT ÊTRE GARANTIE. En production, une commande de
     client naît « pending_payment » et ne s'ouvre qu'une fois la carte autorisée : ce
     chemin-ci ne voit donc que la conciergerie… ou une demande écrite à la main par un
     compte qui a sauté l'étape. Diffuser celle-là, c'est envoyer un e-mail à tous les
     prestataires depuis notre domaine, sans qu'un centime ne soit engagé. */
  const g = ANTI.diffusionAdmise(r, { estProd: EST_PROD });
  if (!g.ok) {
    console.warn('Diffusion refusée (' + g.motif + ') pour la demande ' + (event.params && event.params.reqId));
    await _noterDiffusion(db, event.params && event.params.reqId, { motif: 'sans-garantie' });
    await _alerteAbus(db, 'diffusion-sans-garantie', 'demande publiée sans paiement',
      'Une demande a été créée directement « publiée », sans conciergerie ni autorisation de carte. '
      + 'Elle n\'a été diffusée à personne. Client : ' + String(r.clientUid || 'inconnu') + '.');
    return;
  }
  /* PLAFOND PAR CLIENT : ce qui borne le volume quoi qu'il arrive. */
  const qc = await _quotaJour(db, 'diff-' + (r.clientUid || 'inconnu'), ANTI.plafondDiffusion(r));
  if (!qc.ok) {
    console.warn('Diffusion plafonnée pour le client ' + r.clientUid + ' (' + qc.plafond + '/jour).');
    await _noterDiffusion(db, event.params && event.params.reqId, { motif: 'plafond-client' });
    await _alerteAbus(db, 'diff-client-' + (r.clientUid || 'x'), 'plafond de diffusions atteint',
      'Le compte ' + String(r.clientUid || 'inconnu') + ' a atteint ' + qc.plafond
      + ' diffusions de demande aujourd\'hui. Les suivantes ne préviennent plus personne.');
    return;
  }

  // Artisans validés (filtrage du service en mémoire : pas d'index composite requis).
  const artsSnap = await db.collection('artisans').where('status', '==', 'valide').get();
  /* CELUI QUI A SON PROPRE CATALOGUE NE REÇOIT PAS LES COMMANDES ALÉATOIRES. Une demande
     ouverte part à plusieurs prestataires à la fois, au prix que le client a vu — donc au
     prix de la grille. Lui l'a quittée : il serait prévenu d'une commande qu'il ne peut
     honorer qu'à un autre tarif. La décision est celle du noyau, jamais redite ici. */
  const REGC = await reglagesCatalogueServeur(db);
  // Le métier, le lieu et la grille écartent toujours ; les créneaux et l'interrupteur
  // ne valent que pour le POOL (une demande dirigée passe outre). Porte : motifNonPrevenu.
  const motifs = {};
  const reqIdC = event.params && event.params.reqId;
  artsSnap.docs.forEach((d) => { motifs[d.id] = motifNonPrevenu(d.data() || {}, r, svc, REGC.metier[svc], reqIdC, d.id); });
  const uids = artsSnap.docs
    .filter((d) => ['', 'indisponible', 'hors-ligne'].indexOf(motifs[d.id]) >= 0)
    .map((d) => d.id);
  if (!uids.length) { console.log('Aucun artisan validé pour ce service.');
    await _noterDiffusion(db, event.params && event.params.reqId, { motif: 'aucun-artisan' }); return; }

  // Demande DIRIGÉE : si le client a demandé un artisan précis (choix / renouvellement),
  // SEUL cet artisan est notifié — la demande ne tombe jamais dans la recherche standard
  // tant qu'il n'a pas décliné. Le repli vers tous les artisans n'a lieu qu'ensuite, si le
  // client rouvre la demande (declined -> pending, géré par notifyReopenedRequest).
  const preferred = r.preferredProviderUid;
  // Demande DIRIGÉE : l'artisan choisi est notifié quelle que soit sa grille de dispo (le
  // client l'a demandé ; il déclinera au besoin). Pour le POOL, on filtre par disponibilité.
  const targetUids = preferred
    ? (uids.indexOf(preferred) >= 0 ? [preferred] : [])
    : uids.filter((uid) => motifs[uid] === '');
  if (!targetUids.length) { console.log('Aucun artisan disponible pour ce créneau.');
    await _noterDiffusion(db, event.params && event.params.reqId,
      { motif: preferred ? 'dirige-introuvable' : 'aucun-disponible' }); return; }

  const svcNm = (r.serviceName || 'Nouvelle prestation').toString().slice(0, 60);
  const secteur = (r.zone || 'Saint-Barth').toString().slice(0, 40);

  // Alerte WhatsApp (officielle) EN PLUS du push — surtout pour une demande dirigée,
  // où l'artisan choisi doit être prévenu à coup sûr. No-op tant que WhatsApp n'est
  // pas configuré. On n'écrit qu'aux artisans ayant coché l'opt-in WhatsApp (notifWa).
  const artById = {};
  artsSnap.docs.forEach((d) => { artById[d.id] = d.data() || {}; });
  if (whatsAppConfigured()) {
    await Promise.all(targetUids.map(async (uid) => {
      const a = artById[uid] || {};
      if (!a.notifWa || !a.phone) return;
      try { await sendWhatsAppTemplate(a.phone, svcNm, preferred ? 'demande réservée pour vous' : secteur); }
      catch (_) {}
    }));
  }

  // Jetons push de ces artisans (avec correspondance jeton -> uid pour le nettoyage).
  const tokenToUid = await _jetonsArtisans(db, targetUids);
  const tokens = Object.keys(tokenToUid);

  /* LA NOTIFICATION D'ABORD, L'E-MAIL ENSUITE À QUI ELLE N'A PAS ATTEINT. L'e-mail ne
     partait qu'à ceux qui n'ont AUCUN jeton : un prestataire dont le seul jeton est
     périmé ne recevait ni notification (refusée par FCM) ni e-mail (il « avait » un
     appareil). L'e-mail suit désormais ce qui a été LIVRÉ, pas ce qui a été tenté. */
  let res = { successCount: 0, responses: [] };
  if (tokens.length) {
    // Un échec d'envoi groupé ne doit pas priver les autres de leur e-mail, qui part après.
    try { res = await getMessaging().sendEachForMulticast(messageNouvelleMission(r, !!preferred, tokens)); }
    catch (e) { console.warn('Push artisans', e); res = { successCount: 0, responses: [] }; }
    console.log(`Push artisans : ${res.successCount}/${tokens.length}`);
  } else console.log('Aucun jeton artisan enregistré, e-mail(s) envoyé(s) à la place.');
  const livres = CANP.jetonsLivres(tokens, res.responses);
  const livresA = {}; livres.forEach((t) => { livresA[t] = tokenToUid[t]; });
  const suivi = { mailes: [], plafonnes: [] };
  const nMail = await mailArtisansSansAppareil(db, artById, targetUids, livresA, r, !!preferred, suivi);
  await _noterDiffusion(db, event.params && event.params.reqId,
    { motif: 'envoyee', cibles: targetUids.length, push: res.successCount, mail: nMail, uids: targetUids,
      canaux: CANP.canauxPrevenus(targetUids, tokenToUid, livres, suivi.mailes, suivi.plafonnes) });
  if (!tokens.length) return;

  const dels = [];
  res.responses.forEach((rp, i) => {
    if (!rp.success) {
      const code = rp.error && rp.error.code;
      if (code === 'messaging/registration-token-not-registered' ||
          code === 'messaging/invalid-argument' ||
          code === 'messaging/invalid-registration-token') {
        const tok = tokens[i]; const uid = tokenToUid[tok];
        if (uid) dels.push(db.collection('users').doc(uid).update({ pushTokens: FieldValue.arrayRemove(tok) }));
      }
    }
  });
  if (dels.length) await Promise.all(dels);
});

/**
 * notifyArtisanApproved : quand l'admin fait passer un artisan à « valide »,
 * prévient l'artisan par notification push ET met un e-mail en file d'envoi
 * (collection `mail`, lue par l'extension Firebase « Trigger Email »).
 */
/* ── « NON PRÉVENUS », ET LES PRÉVENIR QUAND MÊME (l'éditeur, 20/11/2026) ──
   « Il faut que je voie ceux qui ne sont pas prévenus et que je puisse les prévenir
   quand même ; libre à eux d'accepter ou non. » La raison vient de `motifNonPrevenu`,
   la porte de la diffusion. Réservé à l'administrateur. */
function _adminOuRefus(request) {
  const who = (request.auth && request.auth.token && request.auth.token.email) || '';
  if (!who || who.toLowerCase() !== ADMIN_EMAIL.toLowerCase()) throw new HttpsError('permission-denied', 'Réservé à l\'administrateur.');
  return who;
}
exports.diffusionDiagnostic = onCall(async (request) => {
  _adminOuRefus(request);
  const reqId = String((request.data && request.data.reqId) || '').trim().slice(0, 128);
  if (!reqId) throw new HttpsError('invalid-argument', 'Demande non désignée.');
  const db = getFirestore();
  const snap = await db.collection('requests').doc(reqId).get();
  if (!snap.exists) throw new HttpsError('not-found', 'Demande introuvable.');
  const r = snap.data() || {};
  if (r.status !== 'pending') return {ouverte: false, liste: []};
  if (r.directed && r.preferredProviderUid) return {ouverte: true, dirigee: true, liste: []};
  const svc = String(r.service || '');
  const REG = await reglagesCatalogueServeur(db);
  const prevenus = new Set(Array.isArray(r.prevenus) ? r.prevenus : []);
  const invites = new Set(Array.isArray(r.invites) ? r.invites : []);
  const bloques = new Set(Array.isArray(r.blockedUids) ? r.blockedUids : []);
  const arts = await db.collection('artisans').where('status', '==', 'valide').get();
  const liste = [];
  arts.docs.forEach((d) => {
    const a = d.data() || {};
    if ((a.cats || []).indexOf(svc) < 0 || d.id === r.clientUid) return;
    if (prevenus.has(d.id)) return;   // déjà prévenu (par la diffusion ou par vous) : « Réponses » dit ce qu'il a fait
    liste.push({
      uid: d.id, nom: String(a.name || 'Prestataire').slice(0, 60),
      motif: bloques.has(d.id) ? 'bloque' : (motifNonPrevenu(a, r, svc, REG.metier[svc], reqId, d.id) || 'non-alerte'),
      invite: invites.has(d.id),
    });
  });
  liste.sort((x, y) => x.nom.localeCompare(y.nom, 'fr'));
  return {ouverte: true, liste};
});
exports.prevenirQuandMeme = onCall({secrets: [SMTP_PASS]}, async (request) => {
  const who = _adminOuRefus(request);
  const reqId = String((request.data && request.data.reqId) || '').trim().slice(0, 128);
  const uid = String((request.data && request.data.uid) || '').trim().slice(0, 128);
  if (!reqId || !uid) throw new HttpsError('invalid-argument', 'Demande ou prestataire non désigné.');
  const db = getFirestore();
  const ref = db.collection('requests').doc(reqId);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError('not-found', 'Demande introuvable.');
  const r = snap.data() || {};
  if (r.status !== 'pending') throw new HttpsError('failed-precondition', 'Cette demande ne cherche plus de prestataire.');
  if (r.directed && r.preferredProviderUid) throw new HttpsError('failed-precondition', 'Cette demande est adressée à un prestataire précis.');
  if (uid === r.clientUid) throw new HttpsError('failed-precondition', 'C’est la demande de ce prestataire lui-même.');
  if (Array.isArray(r.blockedUids) && r.blockedUids.indexOf(uid) >= 0) throw new HttpsError('failed-precondition', 'Le client a bloqué ce prestataire.');
  const as = await db.collection('artisans').doc(uid).get();
  const a = as.exists ? (as.data() || {}) : null;
  if (!a || a.status !== 'valide') throw new HttpsError('failed-precondition', 'Ce prestataire n’est pas validé.');
  if ((a.cats || []).indexOf(String(r.service || '')) < 0) throw new HttpsError('failed-precondition', 'Ce prestataire n’exerce pas ce métier.');
  if (dejaRepondu(a, r, reqId, uid)) throw new HttpsError('failed-precondition', 'Il a déjà dit non à cette demande : on n’insiste pas.');
  // INVITÉ : son app lui montre la demande même hors de ses créneaux ou hors ligne.
  await ref.set({invites: FieldValue.arrayUnion(uid), prevenus: FieldValue.arrayUnion(uid)}, {merge: true});
  const artById = {}; artById[uid] = a;
  const tokenToUid = await _jetonsArtisans(db, [uid]);
  const tokens = Object.keys(tokenToUid);
  let push = 0; let livres = [];
  if (tokens.length) {
    try { const res = await getMessaging().sendEachForMulticast(messageNouvelleMission(r, false, tokens)); push = res.successCount; livres = CANP.jetonsLivres(tokens, res.responses); } catch (e) { console.warn('prevenirQuandMeme push', e); }
  }
  // L'e-mail suit ce que la notification a LIVRÉ (même règle qu'à la diffusion).
  const livresA = {}; livres.forEach((t) => { livresA[t] = tokenToUid[t]; });
  const suivi = { mailes: [], plafonnes: [] };
  const mail = await mailArtisansSansAppareil(db, artById, [uid], livresA, r, false, suivi);
  const canal = CANP.canauxPrevenus([uid], tokenToUid, livres, suivi.mailes, suivi.plafonnes)[uid];
  await ref.set({canaux: {[uid]: canal}}, {merge: true});
  console.log('prevenirQuandMeme ' + reqId + ' → ' + uid + ' (push ' + push + ', mail ' + mail + ') par ' + who);
  return {push, mail, canal};
});

/* ── LE RAPPEL « ACTIVEZ VOS NOTIFICATIONS » (l'éditeur, 22/11/2026) ──
   « Les prestataires en ménage ne répondent jamais. » Sur une demande, quatre sur sept
   n'étaient joignables que par e-mail : sans appareil enregistré, ils apprennent une
   mission trop tard. Un e-mail, le même pour tous, qui dit le geste exact sur iPhone et
   sur Android. Le texte est écrit ICI et rendu à la console pour l'aperçu : ce que
   l'administrateur lit est ce qui part. Une fois par semaine au plus par prestataire. */
const RAPPEL_NOTIF_SUJET = 'Ti-Services · Activez les notifications pour recevoir les missions';
const RAPPEL_NOTIF_JOURS = 7;
function rappelNotifTexte(prenom) {
  return 'Bonjour' + (prenom ? ' ' + prenom : '') + ',\n\n'
    + 'Des demandes de clients vous sont envoyées sur Ti-Services, mais votre téléphone ne reçoit pas nos notifications : '
    + 'vous ne les apprenez que par e-mail, souvent trop tard pour les prendre.\n\n'
    + 'Pour être prévenu à l’instant :\n'
    + '• Sur iPhone : ouvrez ti-services.fr dans Safari, bouton Partager → « Sur l’écran d’accueil ». '
    + 'Ouvrez ensuite Ti-Services depuis cette icône et touchez « Activer les notifications ».\n'
    + '• Sur Android : ouvrez ti-services.fr dans Chrome, menu ⋮ → « Installer l’application » (ou « Ajouter à l’écran d’accueil »), '
    + 'puis touchez « Activer les notifications » dans l’app.\n\n'
    + 'Si vous les aviez refusées : Réglages du téléphone → Ti-Services → Notifications.\n\n'
    + 'L’équipe Ti-Services';
}
exports.rappelNotifications = onCall({secrets: [SMTP_PASS]}, async (request) => {
  const who = _adminOuRefus(request);
  const envoyer = !!(request.data && request.data.envoyer);
  if (!envoyer) return {apercu: {sujet: RAPPEL_NOTIF_SUJET, texte: rappelNotifTexte('[prénom]')}};
  const db = getFirestore();
  const arts = await db.collection('artisans').where('status', '==', 'valide').get();
  const uids = arts.docs.map((d) => d.id);
  const tokenToUid = await _jetonsArtisans(db, uids);
  const joignables = new Set(Object.values(tokenToUid));
  const seuil = Date.now() - RAPPEL_NOTIF_JOURS * 86400000;
  let envoyes = 0; let recents = 0; let sansEmail = 0;
  for (const d of arts.docs) {
    if (joignables.has(d.id)) continue;
    const a = d.data() || {};
    const deja = a.rappelNotifAt && a.rappelNotifAt.toMillis ? a.rappelNotifAt.toMillis() : Number(a.rappelNotifAt) || 0;
    if (deja > seuil) { recents++; continue; }
    const mail = String(a.email || '').trim();
    if (!/.+@.+\..+/.test(mail)) { sansEmail++; continue; }
    const prenom = String(a.repGiven || a.name || '').trim().split(' ')[0];
    const html = escHtmlS(rappelNotifTexte(prenom)).split('\n').join('<br>');
    try {
      await sendMail(db, mail, {subject: RAPPEL_NOTIF_SUJET, html: html, pro: true});
      await d.ref.set({rappelNotifAt: FieldValue.serverTimestamp()}, {merge: true});
      envoyes++;
    } catch (e) { console.warn('rappelNotifications', d.id, e); }
  }
  console.log('rappelNotifications : ' + envoyes + ' envoyé(s), ' + recents + ' récent(s), ' + sansEmail + ' sans e-mail, par ' + who);
  return {envoyes, recents, sansEmail};
});

exports.notifyArtisanApproved = onDocumentUpdated({document: 'artisans/{artisanId}', secrets: [SMTP_PASS]}, async (event) => {
  const before = (event.data && event.data.before && event.data.before.data()) || {};
  const after = (event.data && event.data.after && event.data.after.data()) || {};
  // On agit uniquement sur la transition -> « valide ».
  if (before.status === 'valide' || after.status !== 'valide') return;

  const uid = event.params.artisanId;
  const db = getFirestore();
  const name = (after.name || '').toString().slice(0, 60) || 'Bonjour';
  // ACCEPTÉ SANS ASSURANCE ? La fiche le dit, et c'est ce qui décide du bloc « sous
  // réserve » de l'e-mail. Même lecture que la console : la déclaration OU l'état.
  const sansAssurance = after.insuranceNone === true || after.insuranceStatus === 'aucune';

  // Adresse e-mail et jetons push depuis la fiche users.
  let email = '';
  let tokens = [];
  try {
    const u = await db.collection('users').doc(uid).get();
    const ud = u.data() || {};
    email = ud.email || '';
    tokens = ud.pushTokens || [];
  } catch (_) {}

  /* ON NE SOUHAITE PAS LA BIENVENUE DEUX FOIS. Depuis que la console peut rétrograder
   * puis revalider un prestataire, cette fonction se déclenche à CHAQUE retour en
   * « valide » — et renverrait « Votre inscription est validée 🎉 » avec son bloc
   * « DERNIÈRE ÉTAPE : activez vos paiements » à quelqu'un qui travaille depuis trois
   * mois. Une suspension d'une semaine n'est pas une inscription.
   * Un REMERCIEMENT ne se répète pas ; un PRESTATAIRE réintégré, lui, est prévenu par
   * celui qui l'a réintégré. On n'envoie donc rien d'automatique la seconde fois, et la
   * console le DIT sur la carte du statut avant le clic. */
  const dejaAccueilli = !!after.approvedNotifiedAt;

  /* CE QUI L'ATTEND DÉJÀ. Le fil des missions n'a AUCUNE borne de date : un prestataire
     fraîchement validé y voit toutes les demandes encore en recherche, y compris celles
     écrites avant son inscription. Mais aucune notification ne part pour elles — les
     alertes se déclenchent à la CRÉATION d'une demande et à son ouverture au pool, deux
     instants déjà passés. Il fallait donc qu'il pense à ouvrir l'application et à
     regarder, le jour même, sans rien qui le lui suggère.

     ON COMPTE PAR MÉTIER, et rien d'autre. Le fil filtre aussi par lieu, par grille de
     disponibilités et par interrupteur « en ligne » — trois réglages qu'un compte du
     premier jour n'a pas encore posés, et dont le résultat changerait d'une minute à
     l'autre. Annoncer « 3 demandes » puis n'en montrer qu'une serait pire que se taire :
     on nomme le métier, on laisse le fil trancher. */
  let enAttente = 0;
  try {
    const cats = Array.isArray(after.cats) ? after.cats : [];
    if (cats.length) {
      const q = await db.collection('requests').where('status', '==', 'pending').get();
      q.forEach((d) => {
        const r = d.data() || {};
        if (cats.indexOf(r.service) < 0) return;
        if (r.clientUid === uid) return;
        if (r.directed && r.preferredProviderUid && r.preferredProviderUid !== uid) return;
        enAttente++;
      });
    }
  } catch (e) { console.warn('approve : demandes en attente', e); }
  const attenteTxt = enAttente
    ? (enAttente > 1 ? (enAttente + ' demandes vous attendent déjà') : 'Une demande vous attend déjà')
    : '';

  // 1) Notification push (immédiate, sans configuration).
  if (tokens.length && !dejaAccueilli) {
    try {
      await getMessaging().sendEachForMulticast({
        tokens,
        data: {
          title: 'Espace artisan · Inscription validée 🎉',
          body: attenteTxt
            ? (attenteTxt + ' dans vos métiers, à saisir.')
            : 'Votre compte Ti-Services est activé, vous pouvez recevoir des missions.',
          url: './?open=missions',
        },
        webpush: { fcmOptions: { link: '/?open=missions' }, headers: { Urgency: 'high' } },
      });
    } catch (e) { console.warn('approve push', e); }
  }

  // 2) E-mail (mis en file dans la collection `mail` ; nécessite l'extension
  //    « Trigger Email from Firestore » pour l'envoi réel).
  if (email && !dejaAccueilli) {
    try {
      // Logo intégré (cid:tilogo), comme l'e-mail de bienvenue — s'affiche sans URL externe.
      const attachments = [];
      try {
        const logo = require('fs').readFileSync(require('path').join(__dirname, 'mail-logo.png'));
        attachments.push({filename: 'ti-services.png', content: logo, cid: 'tilogo'});
      } catch (_) {}
      await sendMail(db, email, {
        subject: 'Votre inscription Ti-Services est validée 🎉',
        html: approvedArtisanHtml(name === 'Bonjour' ? '' : name, sansAssurance, attenteTxt),
        attachments,
      });
    } catch (e) { console.warn('approve email queue', e); }
  }

  // 2 ter) La date de la bienvenue, pour ne pas la refaire. Écrite APRÈS l'envoi, et
  //        une seule fois : la console la lit pour annoncer qu'une revalidation
  //        n'enverra plus rien.
  if (!dejaAccueilli) {
    try { await db.collection('artisans').doc(uid).set({approvedNotifiedAt: Date.now()}, {merge: true}); }
    catch (e) { console.warn('approve notified', (e && e.message) || e); }
  }

  // 2 bis) LA PREUVE QU'ON L'A DEMANDÉ. « Du coup on pourra dire qu'on lui avait demandé
  //        de s'assurer » : encore faut-il pouvoir dire QUAND. La date de l'envoi et
  //        l'échéance des trois mois sont écrites sur la fiche — sans elles, il resterait
  //        un e-mail dans une boîte, que personne ne retrouve deux ans plus tard.
  //        Cette écriture re-déclenche la fonction : la garde du haut la fait sortir
  //        aussitôt (before.status vaut alors déjà « valide »).
  if (sansAssurance && !after.insuranceNoticeAt) {
    try {
      const maintenant = Date.now();
      await db.collection('artisans').doc(uid).set({
        insuranceNoticeAt: maintenant,
        insuranceDueAt: maintenant + 90 * 24 * 3600 * 1000,
      }, {merge: true});
    } catch (e) { console.warn('insurance notice', (e && e.message) || e); }
  }

  // 3) PARRAINAGE : si ce nouvel artisan a été parrainé (referredByCode) et n'a pas encore
  //    été crédité, on crédite le PARRAIN (statut +5 missions) — écriture serveur seule,
  //    donc infalsifiable. Le rapprochement se fait sur le code propre du parrain
  //    (referralCode, stocké sur sa fiche). Idempotent via le drapeau referralCredited.
  const refCode = (after.referredByCode || '').toString().trim().toUpperCase();
  if (refCode && !after.referralCredited) {
    try {
      const q = await db.collection('artisans').where('referralCode', '==', refCode).limit(1).get();
      if (!q.empty && q.docs[0].id !== uid) {
        const refDoc = q.docs[0];
        const cur = Number((refDoc.data() || {}).refBonusJobs) || 0;
        await refDoc.ref.set({
          refBonusJobs: cur + REF_CREDIT_JOBS,
          filleuls: FieldValue.arrayUnion({name: (after.name || 'Filleul').toString().slice(0, 60), at: Date.now()}),
        }, {merge: true});
        // Notifie le parrain (push best-effort).
        try {
          const ru = (await db.collection('users').doc(refDoc.id).get()).data() || {};
          const rtok = ru.pushTokens || [];
          if (rtok.length) {
            await getMessaging().sendEachForMulticast({
              tokens: rtok,
              data: {title: 'Parrainage validé 🎉', body: 'Votre filleul est validé, +' + REF_CREDIT_JOBS + ' missions vers votre statut.', url: './?open=missions'},
              webpush: {fcmOptions: {link: '/?open=missions'}},
            });
          }
        } catch (_) {}
      }
    } catch (e) { console.warn('referral credit', e); }
    // Marque le filleul comme crédité (même si le parrain est introuvable — pas de double essai).
    try { await db.collection('artisans').doc(uid).set({referralCredited: true}, {merge: true}); } catch (_) {}
  }
});

/**
 * notifyServiceAddition : un artisan DÉJÀ inscrit a demandé à proposer un nouveau
 * métier (ajout dans `pendingCats`). On alerte l'admin par e-mail pour qu'il valide
 * ou refuse depuis la console. Tant que l'admin n'a pas déplacé le métier dans `cats`
 * (lui seul le peut, cf. règles), il n'est ni matché ni visible côté client.
 */
const ADMIN_EMAIL = 'contact@ti-services.fr';
exports.notifyServiceAddition = onDocumentUpdated({document: 'artisans/{artisanId}', secrets: [SMTP_PASS]}, async (event) => {
  const before = (event.data && event.data.before && event.data.before.data()) || {};
  const after = (event.data && event.data.after && event.data.after.data()) || {};
  const bp = Array.isArray(before.pendingCats) ? before.pendingCats : [];
  const ap = Array.isArray(after.pendingCats) ? after.pendingCats : [];
  const added = ap.filter((c) => bp.indexOf(c) < 0);
  if (!added.length) return;

  const db = getFirestore();
  const name = (after.name || 'Un artisan').toString().slice(0, 80);
  const dnp = (after.pendingDesiredNet && typeof after.pendingDesiredNet === 'object') ? after.pendingDesiredNet : {};
  const labels = added.map((c) => (c === 'autre'
    ? ('Autre : ' + (after.pendingOther || '').toString().slice(0, 80))
    : (c + (dnp[c] ? ' (souhaite ' + dnp[c] + ' € net/h)' : '')))).join(', ');
  try {
    await sendMail(db, ADMIN_EMAIL, {
      subject: 'Ti-Services · Métier à valider, ' + name,
      html: '<p><b>' + name + '</b> demande à proposer un nouveau métier sur Ti-Services :</p>' +
            '<p style="font-size:16px"><b>' + labels + '</b></p>' +
            '<p>Ouvrez la console admin, puis la fiche de l\'artisan, pour vérifier (assurance, et diplômes pour la garde d\'enfants) et <b>valider</b> ou <b>refuser</b> le métier. Tant qu\'il n\'est pas validé, il n\'est pas proposé aux clients.</p>',
    });
  } catch (e) { console.warn('service add notify', e); }
});

/**
 * notifyArtisanDecisions : les DÉCISIONS de l'admin sur une fiche artisan, notifiées à
 * l'artisan lui-même. Jusqu'ici, seule la VALIDATION du compte partait (notifyArtisanApproved) ;
 * le refus de candidature, la validation ou le refus d'un métier ajouté et le verdict sur
 * l'attestation d'assurance ne prévenaient PERSONNE — l'artisan restait devant « en cours
 * d'examen » à vie. Notification push d'abord ; l'e-mail ne sert que de FILET quand
 * l'artisan n'a aucun jeton push (application sans notifications) — sinon il recevait
 * chaque verdict en double, push + courriel.
 */
exports.notifyArtisanDecisions = onDocumentUpdated({document: 'artisans/{artisanId}', secrets: [SMTP_PASS]}, async (event) => {
  const before = (event.data && event.data.before && event.data.before.data()) || {};
  const after = (event.data && event.data.after && event.data.after.data()) || {};
  const uid = event.params.artisanId;
  const db = getFirestore();

  // Ce qu'on annonce : {titre, corps} — on collecte puis on envoie en une passe.
  const avis = [];

  // 1) Candidature refusée (attente -> refuse). La remise en attente ou la validation
  //    ont déjà leurs circuits ; le refus n'en avait aucun.
  // `corps` = notification push (courte) ; `mail` = version e-mail un peu plus
  // étoffée (2-3 phrases, HTML léger), enveloppée dans la charte par sendMail.
  if (before.status !== 'refuse' && after.status === 'refuse') {
    avis.push({
      titre: 'Espace artisan · Candidature non retenue',
      corps: 'Votre dossier n\'a pas été retenu en l\'état. Contactez-nous depuis l\'application pour en savoir plus ou compléter votre dossier.',
      mail: 'Votre dossier n\'a pas été retenu en l\'état, cela ne veut pas dire jamais. ' +
        'Écrivez-nous depuis l\'application : nous vous dirons ce qui manque et comment compléter votre dossier pour retenter votre chance.',
    });
  }

  // 2) Métier(s) ajouté(s) : validés (déplacés de pendingCats vers cats) ou refusés
  //    (retirés de pendingCats sans apparaître dans cats).
  const bp = Array.isArray(before.pendingCats) ? before.pendingCats : [];
  const ap = Array.isArray(after.pendingCats) ? after.pendingCats : [];
  const bc = Array.isArray(before.cats) ? before.cats : [];
  const ac = Array.isArray(after.cats) ? after.cats : [];
  const sortis = bp.filter((c) => ap.indexOf(c) < 0);
  const valides = sortis.filter((c) => ac.indexOf(c) >= 0 && bc.indexOf(c) < 0);
  const refuses = sortis.filter((c) => ac.indexOf(c) < 0);
  if (valides.length) {
    avis.push({
      titre: 'Espace artisan · Métier validé 🎉',
      corps: 'Votre nouveau métier (' + valides.join(', ') + ') est validé, les clients peuvent désormais vous solliciter.',
      mail: 'Bonne nouvelle : votre nouveau métier (<b>' + escHtmlS(valides.join(', ')) + '</b>) vient d\'être validé par notre équipe. ' +
        'Il apparaît dès maintenant sur votre profil et les clients de toute l\'île peuvent vous solliciter. ' +
        'Pensez à garder vos disponibilités à jour dans votre agenda pour recevoir les demandes au bon moment.',
    });
  }
  if (refuses.length) {
    avis.push({
      titre: 'Espace artisan · Métier non retenu',
      corps: 'Votre demande de métier (' + refuses.join(', ') + ') n\'a pas été retenue. Contactez-nous depuis l\'application pour en savoir plus.',
      mail: 'Votre demande de métier (<b>' + escHtmlS(refuses.join(', ')) + '</b>) n\'a pas été retenue pour le moment. ' +
        'Contactez-nous depuis l\'application : nous vous expliquerons ce qui manque et comment la représenter, votre profil actuel, lui, reste pleinement actif.',
    });
  }

  // 3) Attestation d'assurance : verdict de l'admin.
  if (before.insuranceStatus !== after.insuranceStatus) {
    if (after.insuranceStatus === 'valide') {
      avis.push({
        titre: 'Espace artisan · Attestation validée',
        corps: 'Votre attestation d\'assurance est validée. Rien d\'autre à faire.',
        mail: 'Bonne nouvelle : votre attestation d\'assurance a été vérifiée et validée par notre équipe. ' +
          'Votre profil est en règle et vous continuez de recevoir les demandes normalement, rien d\'autre à faire de votre côté. ' +
          'Merci de contribuer au sérieux de la plateforme.',
      });
    } else if (after.insuranceStatus === 'refuse') {
      avis.push({
        titre: 'Espace artisan · Attestation refusée',
        corps: 'Votre attestation d\'assurance n\'a pas pu être validée, merci d\'en déposer une nouvelle depuis votre espace.',
        mail: 'Votre attestation d\'assurance n\'a pas pu être validée, document illisible, incomplet ou arrivé à échéance, le plus souvent. ' +
          'Déposez-en une nouvelle depuis votre espace : notre équipe la vérifiera rapidement. ' +
          'En cas de doute sur le document attendu, écrivez-nous depuis l\'application.',
      });
    }
  }

  if (!avis.length) return;

  let email = '';
  try { email = ((await db.collection('users').doc(uid).get()).data() || {}).email || ''; } catch (_) {}
  if (!email) email = (after.email || '').toString();
  const tokens = await userPushTokens(db, uid);
  for (const n of avis) {
    await pushMulticast(tokens, n.titre, n.corps, '/?open=missions',
      (tok) => db.collection('users').doc(uid).update({pushTokens: FieldValue.arrayRemove(tok)}), 'ti-compte-' + uid);
    if (email && !tokens.length) {
      try {
        await sendMail(db, email, {
          subject: 'Ti-Services · ' + n.titre.replace('Espace artisan · ', ''),
          // La signature vient du pied de la charte (tiCharteHtml) — pas ici.
          html: '<p>Bonjour' + (after.name ? ' ' + escHtmlS(String(after.name).split(' ')[0]) : '') + ',</p><p>' + (n.mail || escHtmlS(n.corps)) + '</p>',
        });
      } catch (e) { console.warn('notifyArtisanDecisions mail', e && e.message); }
    }
  }
});

/**
 * notifyAdminDispute : le client conteste — soit la DURÉE déclarée, soit la QUALITÉ de la
 * prestation (`disputeKind`), les deux arrivant par le statut `disputed`. On alerte
 * l'admin par e-mail pour qu'il arbitre depuis la console (valider la durée déclarée, ou
 * revenir à l'accord initial). Le client n'est pas débité tant que le litige n'est pas réglé.
 */
exports.notifyAdminDispute = onDocumentUpdated({document: 'requests/{reqId}', secrets: [SMTP_PASS]}, async (event) => {
  const before = (event.data && event.data.before && event.data.before.data()) || {};
  const after = (event.data && event.data.after && event.data.after.data()) || {};
  if (before.status === 'disputed' || after.status !== 'disputed') return;
  const db = getFirestore();
  const svc = (after.serviceName || after.service || 'Prestation').toString().slice(0, 60);
  const cli = (after.clientName || 'Client').toString().slice(0, 60);
  const pro = (after.providerName || 'Prestataire').toString().slice(0, 60);
  const rate = Number(after.rate) || 0;
  const dur = Number(after.duration) || 0;
  const fin = (after.finalHours != null) ? Number(after.finalHours) : dur;
  const msg = (after.disputeMsg || '').toString().slice(0, 500);
  // DEUX MOTIFS. La DURÉE (l'artisan a déclaré plus que convenu) et la QUALITÉ (le travail
  // n'a pas été fait) arrivent par le même statut `disputed`, mais ne se disent pas pareil :
  // écrire « durée contestée » à un artisan dont on conteste le ménage l'envoie vérifier des
  // heures que personne ne discute. Liste FERMÉE — une valeur inconnue retombe sur la durée,
  // qui était le seul motif possible jusqu'ici.
  const qual = after.disputeKind === 'qualite';
  const money = (x) => (Math.round((Number(x) || 0) * 100) / 100).toFixed(2).replace('.', ',') + ' €';
  try {
    await sendMail(db, ADMIN_EMAIL, {
      subject: (qual ? 'Ti-Services · Problème signalé, ' : 'Ti-Services · Litige à arbitrer, ') + svc,
      html: (qual ? '<p><b>Un client signale un problème sur une prestation</b> :</p>'
                  : '<p><b>Un désaccord de durée est à arbitrer</b> sur une prestation :</p>') +
            '<p><b>' + escHtmlS(svc) + '</b>, ' + escHtmlS(cli) + ' → ' + escHtmlS(pro) + '</p>' +
            (qual ? '<p>Montant en attente : <b>' + money(rate * fin) + '</b> (' + fin + ' h)</p>'
                  : '<p>Accord initial : <b>' + dur + ' h</b> (' + money(rate * dur) + ')<br>' +
                    'Déclaré par le prestataire : <b>' + fin + ' h</b> (' + money(rate * fin) + ')</p>') +
            (msg ? '<p>Message du client :<br>« ' + escHtmlS(msg) + ' »</p>' : '') +
            (qual
              ? '<p>Ouvrez la <b>console admin → Messagerie</b> (ou le tableau de bord) pour examiner le signalement. Aucune heure n\'est en cause : régler débite au montant convenu, un geste commercial se décide à part. Le client n\'est pas débité tant que ce n\'est pas réglé.</p>'
              : '<p>Ouvrez la <b>console admin → Messagerie</b> (ou le tableau de bord) pour <b>valider la durée déclarée</b> ou <b>revenir à l\'accord initial</b>. Le client n\'est pas débité tant que le litige n\'est pas réglé.</p>'),
    });
  } catch (e) { console.warn('dispute notify', e); }
  // L'ARTISAN dont la durée est contestée doit le savoir tout de suite (seul l'admin
  // était prévenu — l'artisan attendait un paiement sans comprendre le silence), et le
  // CLIENT reçoit un accusé de réception : sa contestation est bien prise en compte.
  try {
    if (after.providerUid) {
      const tokens = await userPushTokens(db, after.providerUid);
      await pushMulticast(tokens, (qual ? 'Problème signalé, ' : 'Durée contestée, ') + svc,
        (qual
          ? cli + ' a signalé un problème sur cette prestation. Ti-Services examine : votre paiement est suspendu le temps de l\'examen.'
          : cli + ' conteste la durée déclarée (' + fin + ' h au lieu de ' + dur + ' h prévues). Ti-Services arbitre : votre paiement est suspendu le temps de l\'examen.'),
        '/?open=promissions',
        (tok) => db.collection('users').doc(after.providerUid).update({pushTokens: FieldValue.arrayRemove(tok)}), 'ti-litige-' + event.params.reqId);
      const u = (await db.collection('users').doc(after.providerUid).get()).data() || {};
      if (u.email) {
        await sendMail(db, u.email, {
          subject: (qual ? 'Ti-Services · Problème signalé, ' : 'Ti-Services · Durée contestée, ') + svc,
          html: (qual
              ? '<p>' + escHtmlS(cli) + ' a signalé un problème sur « ' + escHtmlS(svc) + ' ».</p>'
              : '<p>' + escHtmlS(cli) + ' conteste la durée déclarée sur « ' + escHtmlS(svc) + ' » (' + fin + ' h déclarées, ' + dur + ' h prévues).</p>')
            + '<p>Ti-Services examine la situation et arbitre, votre paiement est suspendu le temps de l\'examen. Vous pouvez apporter des précisions depuis la messagerie de la mission.</p>',
        });
      }
    }
  } catch (e) { console.warn('dispute artisan notify', e); }
  try {
    if (after.clientUid) {
      const tokens = await userPushTokens(db, after.clientUid);
      await pushMulticast(tokens, 'Contestation bien reçue',
        'Votre signalement sur « ' + svc + ' » est pris en compte : rien ne sera prélevé tant que Ti-Services n\'a pas arbitré.',
        '/?open=wallet&r=' + event.params.reqId,
        (tok) => db.collection('users').doc(after.clientUid).update({pushTokens: FieldValue.arrayRemove(tok)}), 'ti-litige-' + event.params.reqId);
    }
  } catch (e) { console.warn('dispute client ack', e); }
});

/**
 * recomputeAvailability : maintient `settings/availability` à jour côté SERVEUR.
 * Un service n'est proposé aux clients que s'il existe AU MOINS un artisan « valide »
 * qui le pratique. Se déclenche à chaque changement d'une fiche artisan — y compris la
 * SUPPRESSION du compte (le dernier artisan d'un métier part → le service repasse en
 * « Bientôt disponible »/grisé). On ne recalcule que si le statut ou les métiers
 * changent (ou création/suppression), pour ignorer les écritures fréquentes (en ligne,
 * disponibilités…). Source de vérité : la collection `artisans` lue en direct.
 */
exports.recomputeAvailability = onDocumentWritten('artisans/{artisanId}', async (event) => {
  const before = (event.data && event.data.before && event.data.before.exists) ? event.data.before.data() : null;
  const after = (event.data && event.data.after && event.data.after.exists) ? event.data.after.data() : null;
  const catsKey = (a) => JSON.stringify((a && Array.isArray(a.cats)) ? a.cats.slice().sort() : []);
  const relevant = (!before || !after) ||
    (before.status !== after.status) ||
    (catsKey(before) !== catsKey(after));
  if (!relevant) return;
  const db = getFirestore();
  try {
    const snap = await db.collection('artisans').get();
    const set = {};
    snap.forEach((doc) => {
      const a = doc.data() || {};
      if (a.status === 'valide' && Array.isArray(a.cats)) {
        a.cats.forEach((c) => { if (c) set[c] = 1; });
      }
    });
    const services = Object.keys(set);
    await db.collection('settings').doc('availability').set(
      {services, updatedAt: FieldValue.serverTimestamp()}, {merge: true});
    console.log('[availability] recalculée (' + services.length + ' service(s)) : ' + (services.join(', ') || '—'));
  } catch (e) { console.warn('recomputeAvailability', e); }
});

/**
 * notifyNewMessage : à chaque nouveau message dans la messagerie interne d'une
 * demande (champ `messages` du document requests/{reqId}), envoie une
 * notification push (FCM Web Push) au DESTINATAIRE — même application fermée,
 * comme WhatsApp. La messagerie relie ainsi les échanges pro à l'application.
 *
 * Convention des messages : { from: 'client' | 'pro', text, at }.
 *  - message du client  -> destinataire = l'artisan assigné (providerUid) ;
 *  - message de l'artisan -> destinataire = le client (clientUid).
 * Les jetons du destinataire sont lus dans users/{uid}.pushTokens.
 */
exports.notifyNewMessage = onDocumentUpdated('requests/{reqId}', async (event) => {
  const before = (event.data && event.data.before && event.data.before.data()) || {};
  const after = (event.data && event.data.after && event.data.after.data()) || {};
  const bMsgs = Array.isArray(before.messages) ? before.messages : [];
  const aMsgs = Array.isArray(after.messages) ? after.messages : [];
  if (aMsgs.length <= bMsgs.length) return; // aucun nouveau message

  // UNE RAFALE PEUT PORTER LES DEUX VOIX. Reconnexion après coupure réseau, écritures
  // coalescées : le lot peut contenir un message du client PUIS un de l'artisan. Ne
  // regarder que le dernier privait l'une des deux parties de sa notification. On
  // notifie donc chaque partie qui a AU MOINS un message de l'autre dans le lot, sur
  // la base du dernier message qui la concerne.
  const fresh = aMsgs.slice(bMsgs.length);
  const db = getFirestore();
  for (const from of ['client', 'pro']) {
    const lot = fresh.filter((x) => x && x.from === from);
    if (!lot.length) continue;
    const last = lot[lot.length - 1];
    // Destinataire = l'autre partie (opt-out notifOn respecté, blocage respecté aussi).
    const recipientUid = (from === 'client') ? after.providerUid : after.clientUid;
    const senderUid = (from === 'client') ? after.clientUid : after.providerUid;
    if (!recipientUid) continue;
    const tokens = await userPushTokens(db, recipientUid, senderUid);
    if (!tokens.length) { console.log('Message : aucun jeton pour le destinataire.'); continue; }

    const senderName = (from === 'client'
      ? (after.clientName || 'Le client')
      : (after.providerName || 'Votre artisan')).toString().slice(0, 60);
    const body = (last.text || 'Nouveau message').toString().slice(0, 140);
    // L'artisan travaille depuis l'espace Missions ; le client depuis la réservation
    // concernée (deep-link direct). Le titre indique l'espace visé (multi-comptes).
    const link = (from === 'client')
      ? '/?open=missions'
      : ('/?open=wallet&r=' + event.params.reqId);
    const spaceLabel = (from === 'client') ? 'Espace artisan' : 'Vos réservations';
    const title = (spaceLabel + ' · ' + senderName).slice(0, 90);
    // Tag = le fil : même valeur que la notification locale de la page
    // (« ti-msg-<reqId> »), pour que le push serveur et l'alerte locale se
    // REGROUPENT au lieu de s'afficher en double quand l'app est ouverte.
    await pushMulticast(tokens, title, body, link,
      (tok) => db.collection('users').doc(recipientUid).update({ pushTokens: FieldValue.arrayRemove(tok) }),
      'ti-msg-' + event.params.reqId);
  }
});

/**
 * notifySupportMessage : messagerie SUPPORT (client↔Ti-Services, artisan↔Ti-Services),
 * stockée dans supportClient / supportPro du document de demande.
 *  - message d'un utilisateur (client/pro) -> push à l'admin (collection adminTokens) ;
 *  - réponse de l'admin -> push à l'utilisateur concerné (clientUid / providerUid).
 */
// UN ENVOI QUI ÉCHOUE NE DOIT JAMAIS FAIRE ÉCHOUER L'APPELANT : pushMulticast est
// appelée en chaîne (support client PUIS support artisan) et au milieu de traitements
// financiers — une exception FCM sacrifiait tout ce qui suivait. On encaisse, on
// journalise (avant : zéro trace des échecs), on continue. FCM refuse aussi les lots
// de plus de 500 jetons (adminTokens n'est pas borné) : on découpe. Le `tag` regroupe
// les notifications d'un même fil sur l'appareil — sans lui, tout retombait sur le tag
// unique du service worker et chaque push ÉCRASAIT le précédent dans le centre de
// notifications. Enfin, `messaging/invalid-argument` peut venir de la CHARGE UTILE et
// pas du jeton : supprimer le jeton sur ce code purgeait des appareils valides.
/* DIFFUSER UNE DEMANDE AU POOL — LA PORTE DES TROIS GESTES QUI LE FONT.
 * Elle était écrite DEUX fois : à la création d'une demande sans verrou de paiement, et
 * au passage à « pending » (le cas normal, après autorisation de la carte). Mesuré le
 * 26/10/2026, les deux copies avaient DÉJÀ divergé — l'opt-in WhatsApp ne part qu'à la
 * création — et la relance demandée par la console en aurait fait une troisième, qui
 * aurait divergé une troisième fois.
 *
 * ELLE NE DÉCIDE PAS DU PLAFOND, et c'est volontaire : le compteur du jour protège le
 * parc d'un CLIENT qui ferait partir cent alertes avec une commande, et une relance
 * d'administrateur n'est pas ce cas-là. Chaque appelant pose donc sa propre garde avant
 * d'appeler — celle de la création, celle de la réouverture, aucune pour l'opérateur.
 *
 * ET ELLE ÉCRIT L'ISSUE, MÊME QUAND C'EST « PERSONNE » : c'est le seul endroit où la
 * console pouvait laisser croire qu'une demande cherchait un prestataire alors que rien
 * n'était parti. */
async function diffuserAuPool(db, reqId, r, opts) {
  const o = opts || {};
  const svc = r.service;
  const exclude = String(o.exclude == null ? '' : o.exclude);
  const artsSnap = await db.collection('artisans').where('status', '==', 'valide').get();
  const preferred = r.directed ? (r.preferredProviderUid || '') : '';
  const REGP = await reglagesCatalogueServeur(db);
  /* UNE DEMANDE DIRIGÉE ATTEINT LA PERSONNE DEMANDÉE, qu'elle soit « en ligne » ou non :
     le client l'a choisie, elle déclinera au besoin. */
  let uids = artsSnap.docs
    .filter((d) => { const dd = d.data() || {}; const c = dd.cats || [];
      if (preferred && d.id === preferred) return (!svc || c.indexOf(svc) >= 0) && d.id !== exclude;
      /* MÊME FRONTIÈRE QU'À LA CRÉATION, et seulement sur le POOL : la branche du
         dessus a déjà rendu la personne DEMANDÉE, qu'elle ait son catalogue ou non —
         c'est elle qu'on a choisie, et c'est tout l'objet de la seconde porte. */
      // LA MÊME PORTE QU'À LA CRÉATION (motifNonPrevenu) : métier, lieu, grille, créneau,
      // interrupteur — et désormais « a déjà dit non à cette demande ».
      return d.id !== exclude && motifNonPrevenu(dd, r, svc, REGP.metier[svc], reqId, d.id) === ''; })
    .map((d) => d.id);
  if (preferred) uids = uids.indexOf(preferred) >= 0 ? [preferred] : [];
  const tokenToUid = await _jetonsArtisans(db, uids);
  const tokens = Object.keys(tokenToUid);
  let nPush = 0; let livres = [];
  if (tokens.length) {
    const rp = await pushMulticast(tokens, String(o.titre || 'Espace artisan'), String(o.corps || ''), '/?open=missions',
      (t) => db.collection('users').doc(tokenToUid[t]).update({ pushTokens: FieldValue.arrayRemove(t) }));
    nPush = (rp && typeof rp.successCount === 'number') ? rp.successCount : 0;
    livres = (rp && Array.isArray(rp.livres)) ? rp.livres : [];
  }
  const artById = {};
  artsSnap.docs.forEach((d) => { artById[d.id] = d.data() || {}; });
  // L'e-mail suit ce que la notification a LIVRÉ (même règle qu'à la création).
  const livresA = {}; livres.forEach((t) => { livresA[t] = tokenToUid[t]; });
  const suivi = { mailes: [], plafonnes: [] };
  const nMail = await mailArtisansSansAppareil(db, artById, uids, livresA, r, !!preferred, suivi);
  const issue = uids.length
    ? { motif: o.motif || 'envoyee', cibles: uids.length, push: nPush, mail: nMail,
      canaux: CANP.canauxPrevenus(uids, tokenToUid, livres, suivi.mailes, suivi.plafonnes) }
    : { motif: preferred ? 'dirige-introuvable' : (r.service ? 'aucun-disponible' : 'aucun-artisan') };
  await _noterDiffusion(db, reqId, Object.assign({ uids: uids }, issue));
  return Object.assign({ uids: uids }, issue);
}
async function pushMulticast(tokens, title, body, link, onInvalid, tag) {
  if (!tokens.length) return { successCount: 0, failureCount: 0 };
  try {
    const msg = getMessaging();
    let ok = 0; let ko = 0; const livres = [];
    for (let off = 0; off < tokens.length; off += 450) {
      const lot = tokens.slice(off, off + 450);
      const res = await msg.sendEachForMulticast({
        tokens: lot,
        data: Object.assign({ title: title, body: body, url: '.' + (link || '/') }, tag ? { tag: tag } : {}),
        webpush: { fcmOptions: { link: link || '/' }, headers: { Urgency: 'high' } },
      });
      ok += res.successCount; ko += res.failureCount;
      livres.push(...CANP.jetonsLivres(lot, res.responses));
      const dels = [];
      res.responses.forEach((r, i) => {
        if (!r.success) {
          const c = r.error && r.error.code;
          if (onInvalid && (c === 'messaging/registration-token-not-registered' ||
              c === 'messaging/invalid-registration-token')) {
            dels.push(Promise.resolve(onInvalid(lot[i])).catch(() => {}));
          } else {
            console.warn('pushMulticast échec', c || (r.error && r.error.message) || 'inconnu');
          }
        }
      });
      if (dels.length) await Promise.all(dels);
    }
    if (ko) console.warn('pushMulticast : ' + ok + ' envoyés, ' + ko + ' échecs sur ' + tokens.length + ' jetons');
    /* ELLE REND CE QU'ELLE A FAIT. Elle ne rendait rien : l'appelant qui voulait écrire
       « N prestataires prévenus » devait retomber sur le nombre de JETONS, c'est-à-dire
       annoncer des envois qui ont pu tous échouer. */
    return { successCount: ok, failureCount: ko, livres: livres };
  } catch (e) { console.warn('pushMulticast', (e && e.message) || e); return { successCount: 0, failureCount: tokens.length, livres: [] }; }
}
// Jetons push d'un utilisateur, en RESPECTANT son choix : notifOn === false (il a coupé
// les notifications) => aucun jeton. Seul le pool « nouvelle mission » faisait ce
// contrôle ; la messagerie et les statuts continuaient d'envoyer malgré l'opt-out.
//
// `senderUid` — quand la notification vient d'une PERSONNE (un message), on vérifie en
// plus que le destinataire n'a pas bloqué cet expéditeur. Bloquer quelqu'un et continuer
// de recevoir ses notifications ferait du blocage une décoration : le filtre est ici,
// côté serveur, là où l'application cliente ne peut pas être contournée.
async function userPushTokens(db, uid, senderUid) {
  if (!uid) return [];
  try {
    const u = (await db.collection('users').doc(uid).get()).data() || {};
    if (u.notifOn === false) return [];
    if (senderUid && Array.isArray(u.blocked) && u.blocked.indexOf(senderUid) >= 0) {
      console.log('Notification retenue : le destinataire a bloqué l\'expéditeur.');
      return [];
    }
    return Array.isArray(u.pushTokens) ? u.pushTokens : [];
  } catch (_) { return []; }
}

exports.notifySupportMessage = onDocumentUpdated('requests/{reqId}', async (event) => {
  const before = (event.data && event.data.before && event.data.before.data()) || {};
  const after = (event.data && event.data.after && event.data.after.data()) || {};
  const db = getFirestore();

  async function handle(field, userUidField, userNameField, fallbackName, side) {
    const b = Array.isArray(before[field]) ? before[field] : [];
    const a = Array.isArray(after[field]) ? after[field] : [];
    if (a.length <= b.length) return;
    // La rafale peut contenir un message de l'utilisateur ET la réponse de l'admin
    // (reconnexion, écritures coalescées) : ne lire que le dernier privait l'un des
    // deux de sa notification. On traite chaque sens présent dans le lot.
    const fresh = a.slice(b.length);
    const tag = 'ti-sup-' + event.params.reqId + '-' + side;   // même tag que l'alerte locale de la page
    const fromAdmin = fresh.filter((x) => x && x.from === 'admin');
    const fromUser = fresh.filter((x) => x && x.from !== 'admin');
    if (fromAdmin.length) {
      // Réponse de l'admin -> notifier l'utilisateur concerné (opt-out respecté).
      const uid = after[userUidField];
      if (uid) {
        const body = String((fromAdmin[fromAdmin.length - 1] || {}).text || 'Nouveau message').slice(0, 140);
        const tokens = await userPushTokens(db, uid);
        // Le clic ouvre la réservation concernée, pas l'accueil.
        const link = (side === 'client') ? ('/?open=wallet&r=' + event.params.reqId) : '/?open=missions';
        await pushMulticast(tokens, 'Ti-Services · Support', body, link,
          (tok) => db.collection('users').doc(uid).update({ pushTokens: FieldValue.arrayRemove(tok) }), tag);
      }
    }
    if (fromUser.length) {
      // Message d'un utilisateur -> notifier l'admin.
      let tokens = [];
      try { const ts = await db.collection('adminTokens').get(); tokens = ts.docs.map((d) => d.id).filter(Boolean); } catch (_) {}
      const body = String((fromUser[fromUser.length - 1] || {}).text || 'Nouveau message').slice(0, 140);
      const who = (after[userNameField] || fallbackName || 'Un utilisateur').toString().slice(0, 60);
      await pushMulticast(tokens, 'Support, ' + who, body, '/',
        (tok) => db.collection('adminTokens').doc(tok).delete(), tag);
    }
  }

  await handle('supportClient', 'clientUid', 'clientName', 'Client', 'client');
  await handle('supportPro', 'providerUid', 'providerName', 'Artisan', 'pro');
});

/**
 * notifyGeneralSupport : support GÉNÉRAL (hors réservation), stocké dans
 * users/{uid}.support. Message d'un utilisateur -> push à l'admin ; réponse de
 * l'admin -> push à l'utilisateur.
 */
exports.notifyGeneralSupport = onDocumentUpdated('users/{uid}', async (event) => {
  const before = (event.data && event.data.before && event.data.before.data()) || {};
  const after = (event.data && event.data.after && event.data.after.data()) || {};
  const b = Array.isArray(before.support) ? before.support : [];
  const a = Array.isArray(after.support) ? after.support : [];
  if (a.length <= b.length) return;
  const db = getFirestore();
  const uid = event.params.uid;
  // Comme pour la messagerie de réservation : une rafale peut contenir les deux voix.
  const fresh = a.slice(b.length);
  const tag = 'ti-supg-' + uid;
  const fromAdmin = fresh.filter((x) => x && x.from === 'admin');
  const fromUser = fresh.filter((x) => x && x.from !== 'admin');
  if (fromAdmin.length) {
    const body = String((fromAdmin[fromAdmin.length - 1] || {}).text || 'Nouveau message').slice(0, 140);
    const tokens = (after.notifOn === false) ? [] : (after.pushTokens || []);
    await pushMulticast(tokens, 'Ti-Services · Support', body, '/',
      (tok) => db.collection('users').doc(uid).update({ pushTokens: FieldValue.arrayRemove(tok) }), tag);
  }
  if (fromUser.length) {
    let tokens = [];
    try { const ts = await db.collection('adminTokens').get(); tokens = ts.docs.map((d) => d.id).filter(Boolean); } catch (_) {}
    const body = String((fromUser[fromUser.length - 1] || {}).text || 'Nouveau message').slice(0, 140);
    const who = (after.name || 'Un utilisateur').toString().slice(0, 60);
    await pushMulticast(tokens, 'Support général, ' + who, body, '/',
      (tok) => db.collection('adminTokens').doc(tok).delete(), tag);
  }
});

/**
 * notifyClientStatus : prévient le CLIENT des étapes clés de SA demande —
 *  - pending -> accepted : un artisan a accepté (« Artisan trouvé ») ;
 *  - -> done_pro         : la prestation est terminée, à valider par le client.
 * Le clic ouvre directement la réservation concernée (deep-link).
 */
exports.notifyClientStatus = onDocumentUpdated('requests/{reqId}', async (event) => {
  const before = (event.data && event.data.before && event.data.before.data()) || {};
  const after = (event.data && event.data.after && event.data.after.data()) || {};
  const bStatus = before.status || '';
  const aStatus = after.status || '';
  if (bStatus === aStatus) return;

  // HORODATAGE SERVEUR de la fin de prestation. C'est lui, et jamais une date envoyée par
  // un téléphone, qui fait courir le délai de validation automatique : l'horloge d'un
  // appareil se règle à la main.
  if (aStatus === 'done_pro' && !after.doneProAt) {
    try { await event.data.after.ref.update({doneProAt: FieldValue.serverTimestamp()}); } catch (e) { console.warn('doneProAt', e); }
  }
  // HORODATAGE SERVEUR du démarrage (l'éditeur, 24/11/2026 : « je vois que la mission est
  // acceptée, mais je ne peux pas savoir où elle en est réellement »). La console montre
  // chaque étape avec son heure ; seule celle-ci n'était écrite nulle part. Réécrite à
  // chaque démarrage : un démarrage annulé puis refait garde l'heure du second.
  // Aucune autre fonction ne réagit à « working » : cette écriture ne réveille rien.
  if (aStatus === 'working') {
    try { await event.data.after.ref.update({workingAt: FieldValue.serverTimestamp()}); } catch (e) { console.warn('workingAt', e); }
  }

  const clientUid = after.clientUid;
  if (!clientUid) return;

  const provider = (after.providerName || 'Un artisan').toString().slice(0, 60);
  const svcName = (after.serviceName || 'votre prestation').toString().slice(0, 60);

  let title = '';
  let body = '';
  if (bStatus === 'pending' && aStatus === 'accepted') {
    title = 'Vos réservations · Artisan trouvé';
    body = provider + ' a accepté votre demande de ' + svcName + '.';
  } else if (aStatus === 'working') {
    // Début de mission : le client n'était prévenu par RIEN — il découvrait la
    // prestation démarrée en rouvrant l'app par hasard.
    title = 'Vos réservations · Prestation en cours';
    body = provider + ' a démarré ' + svcName + '.';
  } else if (aStatus === 'done_pro') {
    title = 'Vos réservations · Prestation terminée';
    body = provider + ' a terminé, validez pour finaliser.';
  } else if (bStatus === 'accepted' && aStatus === 'declined' && after.serieId) {
    // UN PASSAGE D'UNE SÉRIE RÉCURRENTE que son prestataire ne peut pas assurer « cette
    // fois » (l'éditeur, 25/11/2026) : le client choisit de le proposer à quelqu'un
    // d'autre. Les passages suivants restent à son prestataire.
    const who = (before.providerName || after.preferredProviderName || 'Votre prestataire').toString().split(/\s+/)[0].slice(0, 40);
    const p = String(after.dateISO || '').split('-');
    const jour = p.length === 3 ? (Number(p[2]) + '/' + Number(p[1])) : '';
    title = 'Vos réservations · Passage à remplacer';
    body = who + ' ne peut pas venir' + (jour ? ' le ' + jour : '') + '. Proposez ce passage à quelqu’un d’autre.';
  } else if (bStatus === 'pending' && aStatus === 'declined') {
    // L'artisan PRÉCISÉMENT demandé (demande dirigée) a décliné : le client doit
    // décider de la suite (proposer à tous les artisans, ou annuler).
    const who = (after.declinedName || after.preferredProviderName || 'Votre artisan').toString().slice(0, 60);
    title = 'Vos réservations · Artisan indisponible';
    body = who + ' n\'est pas disponible pour ' + svcName + ', à vous de décider.';
  } else if (aStatus === 'payment_failed') {
    // Paiement refusé à la commande : sans ce message, la demande n'était JAMAIS
    // diffusée aux artisans et le client ne l'apprenait nulle part.
    title = 'Vos réservations · Paiement non abouti';
    body = 'Votre réservation de ' + svcName + ' n\'est pas confirmée, réessayez le paiement.';
  } else {
    return; // autres transitions : pas de notification client
  }

  const db = getFirestore();
  const tokens = await userPushTokens(db, clientUid);
  if (!tokens.length) { console.log('Statut client : aucun jeton pour ' + clientUid); return; }

  await pushMulticast(tokens, title, body, '/?open=wallet&r=' + event.params.reqId,
    (tok) => db.collection('users').doc(clientUid).update({ pushTokens: FieldValue.arrayRemove(tok) }));
  console.log('Push statut client (' + aStatus + ') envoyé à ' + clientUid);
});

/**
 * notifyClientCounterOffer : un prestataire ne peut pas au moment demandé, mais il
 * PROPOSE un autre créneau. Le client doit l'apprendre même application fermée, sans
 * quoi la proposition dort jusqu'à ce qu'il rouvre l'application par hasard — et la
 * demande expire pendant ce temps.
 *
 * ON NE DIT PAS AU CLIENT CE QUE LA PROPOSITION VAUT : le message nomme le métier et
 * invite à ouvrir. La date et l'heure sont relues dans l'application, où le noyau les
 * contrôle ; une date abîmée recopiée telle quelle dans une notification ferait croire
 * à un rendez-vous qui n'existe pas.
 */
exports.notifyClientCounterOffer = onDocumentCreated('requests/{reqId}/propositions/{proUid}', async (event) => {
  const reqId = event.params.reqId;
  const db = getFirestore();
  let req;
  try {
    const snap = await db.collection('requests').doc(reqId).get();
    if (!snap.exists) return;
    req = snap.data() || {};
  } catch (e) { console.warn('contre-proposition : lecture demande', e); return; }
  // Une demande qui n'est plus en recherche n'a plus rien à décider.
  if ((req.status || '') !== 'pending') return;
  const clientUid = req.clientUid;
  if (!clientUid) return;

  const svcName = (req.serviceName || 'votre prestation').toString().slice(0, 60);
  const tokens = await userPushTokens(db, clientUid);
  if (!tokens.length) { console.log('Contre-proposition : aucun jeton pour ' + clientUid); return; }
  await pushMulticast(tokens,
    'Vos réservations · Autre créneau proposé',
    'Un prestataire peut faire ' + svcName + ', à un autre moment. À vous de décider.',
    '/?open=wallet&r=' + reqId,
    (tok) => db.collection('users').doc(clientUid).update({ pushTokens: FieldValue.arrayRemove(tok) }));
  console.log('Push contre-proposition envoyé à ' + clientUid + ' (' + reqId + ')');
});

/**
 * settleCommission : au moment où une demande passe à « paid », calcule et FIGE la
 * commission Ti-Services CÔTÉ SERVEUR — source de vérité comptable, indépendante de
 * l'appareil de l'artisan. Base = tarif (fixé par l'admin, non modifiable par l'artisan)
 * × heures facturées ; la majoration « coup de pouce » revient à l'intervenant. Le taux
 * suit le barème de fidélité selon le nombre de missions de l'artisan. Écrit une seule
 * fois (idempotent via `commissionSettled`) sur la demande :
 *   commissionPct, commissionBase, commissionAmount, grossTotal, netAmount.
 */
/* PALIER FORCÉ À LA MAIN DEPUIS LA CONSOLE.
 * Le palier se déduisait du nombre de missions, sans aucun recours. L'éditeur doit
 * pouvoir récompenser quelqu'un, ou corriger une injustice, sans lui inventer des
 * missions. Un palier forcé prime donc sur le compte — et il prime ICI, à l'endroit où
 * la commission se calcule pour de vrai : sans cela le geste serait décoratif et
 * l'application afficherait un taux que la facture ne pratiquerait pas.
 * LA CLÉ PASSE PAR LE BARÈME, jamais par un pourcentage écrit à la main : si l'éditeur
 * change le taux de Platine dans la console, le prestataire forcé Platine suit. Une clé
 * inconnue (barème remanié, champ abîmé) ne force RIEN et l'on retombe sur le compte des
 * missions, qui est toujours vrai. */
const TIERS_DEFAUT = [{key: 'bronze', pct: 15}, {key: 'argent', pct: 12}, {key: 'or', pct: 10}, {key: 'platine', pct: 8}];
function tierPctForce(cle, tiers) {
  const k = String(cle || '').trim();
  if (!k) return null;
  const table = (Array.isArray(tiers) && tiers.length) ? tiers : TIERS_DEFAUT;
  for (const t of table) {
    if (String(t.key) === k) { const p = Number(t.pct); return isNaN(p) ? null : p; }
  }
  return null;
}
function commissionTierPct(jobsTotal, tiers) {
  const n = Number(jobsTotal) || 0;
  // Barème PERSONNALISÉ par l'admin (settings/config.fidTiers) prioritaire : on retient le
  // palier de plus haut seuil `min` atteint. Repli sur le barème par défaut si absent.
  if (Array.isArray(tiers) && tiers.length) {
    let pct = null; let bestMin = -1;
    for (const t of tiers) { const m = Number(t.min) || 0; const p = Number(t.pct); if (!isNaN(p) && n >= m && m >= bestMin) { bestMin = m; pct = p; } }
    if (pct != null) return pct;
  }
  if (n >= 300) return 8;   // Platine
  if (n >= 150) return 10;  // Or
  if (n >= 50) return 12;   // Argent
  return 15;                // Bronze
}
// Artisan Fondateur (Ambassadeur) : commission fortement réduite (5 %) pendant une
// fenêtre limitée (3 mois OU 2 000 € de prestations). Ces trois constantes doivent
// rester alignées avec index.html.
const FOUNDER_COMM_PCT = 5;
const FOUNDER_DAYS = 90;
const FOUNDER_GROSS_CAP = 2000;
// La fenêtre d'avantage fondateur ne démarre qu'à l'ouverture aux clients (1er oct,
// AST = UTC-4) : inutile de brûler les 3 mois tant qu'aucun client ne peut commander.
// DOIT rester aligné avec index.html (launchMs / founderStartMs).
const FOUNDER_LAUNCH_MS = Date.parse('2026-10-01T00:00:00-04:00');
// Parrainage : missions créditées au parrain à chaque filleul validé (aligné avec REF_CREDIT
// côté client). Fait monter son statut de fidélité (donc baisser sa commission).
const REF_CREDIT_JOBS = 5;
// Petits montants : sous ce seuil de base (€), un taux PLANCHER s'applique — sinon la
// commission serait dérisoire (ex. 5 % de 15 € = 0,75 €), non viable. Vaut pour TOUS,
// y compris les ambassadeurs (leur 5 % passe à 10 % sous le seuil). Aligné avec index.html.
const SMALL_COMM_MIN = 21;   // seuil de base (€) sous lequel le plancher s'applique
const SMALL_COMM_PCT = 10;   // taux plancher sous le seuil
const round2 = (x) => Math.round((Number(x) || 0) * 100) / 100;

/**
 * notifyArtisanPaid : quand le CLIENT valide la prestation (statut -> paid), on
 * prévient l'ARTISAN par push — même application fermée. Le pourboire est mis en
 * avant s'il y en a un ; le montant net exact reste affiché dans l'app.
 */
exports.notifyArtisanPaid = onDocumentUpdated({document: 'requests/{reqId}', secrets: [SMTP_PASS]}, async (event) => {
  const before = (event.data && event.data.before && event.data.before.data()) || {};
  const after = (event.data && event.data.after && event.data.after.data()) || {};
  if (before.status === 'paid' || after.status !== 'paid') return; // transition -> paid, une seule fois
  const uid = after.providerUid;
  if (!uid) return;

  const db = getFirestore();
  let tokens = [];
  try { const u = await db.collection('users').doc(uid).get(); tokens = (u.data() || {}).pushTokens || []; } catch (_) {}

  const cli = (after.clientName || 'Le client').toString().split(' ')[0].slice(0, 30);
  const tip = Math.max(0, round2(Number(after.tip) || 0));
  const net = Number(after.netAmount);
  const amt = (net > 0) ? (', vous percevez ' + eurTxt(net)) : '';
  const body = tip > 0
    ? ('💛 ' + cli + ' a validé et vous a laissé ' + eurTxt(tip) + ' de pourboire' + amt)
    : (cli + ' a validé votre prestation' + amt + '. Vous êtes payé 🎉');

  // Artisan sans appareil enregistré : REPLI E-MAIL. Le circuit « nouvelle demande »
  // a ce filet depuis toujours (mailArtisansSansAppareil) ; « vous êtes payé » — le
  // message le plus important pour lui — n'en avait aucun.
  if (!tokens.length) {
    console.log('notifyArtisanPaid : aucun jeton pour ' + uid + ', repli e-mail');
    try {
      const u = (await db.collection('users').doc(uid).get()).data() || {};
      const a = (await db.collection('artisans').doc(uid).get()).data() || {};
      const em = u.email || a.email || '';
      if (em) {
        await sendMail(db, em, {
          subject: 'Prestation validée, vous êtes payé',
          html: '<p>' + escHtmlS(body) + '</p><p>Le détail est dans votre espace Missions sur <a href="' + APP_URL + '">ti-services.fr</a>.</p>',
        });
      }
    } catch (e) { console.warn('notifyArtisanPaid mail', e && e.message); }
    return;
  }

  try {
    const res = await getMessaging().sendEachForMulticast({
      tokens,
      data: { title: '🎉 Prestation validée, vous êtes payé', body: body, url: './?open=missions' },
      webpush: { fcmOptions: { link: '/?open=missions' }, headers: { Urgency: 'high' } },
    });
    console.log('notifyArtisanPaid push ' + res.successCount + '/' + tokens.length);
    const dels = [];
    res.responses.forEach((rp, i) => {
      if (!rp.success) {
        const code = rp.error && rp.error.code;
        if (code === 'messaging/registration-token-not-registered' ||
            code === 'messaging/invalid-argument' ||
            code === 'messaging/invalid-registration-token') {
          dels.push(db.collection('users').doc(uid).update({ pushTokens: FieldValue.arrayRemove(tokens[i]) }));
        }
      }
    });
    if (dels.length) await Promise.all(dels);
  } catch (e) { console.warn('notifyArtisanPaid push', e); }
});

/**
 * notifyBoosted : le client a ajouté (ou augmenté) un COUP DE POUCE pendant la
 * recherche (reboostedAt change, demande encore pending). On re-notifie TOUS les
 * artisans validés du service — y compris ceux qui avaient « passé » la mission.
 */
exports.notifyBoosted = onDocumentUpdated('requests/{reqId}', async (event) => {
  const before = (event.data && event.data.before && event.data.before.data()) || {};
  const after = (event.data && event.data.after && event.data.after.data()) || {};
  if (after.status !== 'pending') return;
  const rb = Number(after.reboostedAt) || 0;
  if (!rb || rb === (Number(before.reboostedAt) || 0)) return; // pas de NOUVEAU coup de pouce
  const svc = after.service;
  const reqId = event.params.reqId;
  const db = getFirestore();
  const artsSnap = await db.collection('artisans').where('status', '==', 'valide').get();
  const uids = artsSnap.docs
    .filter((d) => { const dd = d.data() || {}; const c = dd.cats || []; return (!svc || c.indexOf(svc) >= 0) && siteOk(dd, svc, after.locationMode) && availOk(dd.avail, after) && enLigne(dd.online); })
    .map((d) => d.id);
  if (!uids.length) return;
  // « Re-solliciter TOUS les artisans, même ceux qui avaient passé » : on RETIRE cette
  // demande de la liste `skippedRequests` de chaque artisan concerné. Ainsi la mission
  // ré-apparaît dans son fil « Missions disponibles » — y compris sur une version de
  // l'app encore en cache (le filtre côté client ne suffit pas si la coquille est ancienne).
  await Promise.all(uids.map((uid) =>
    db.collection('artisans').doc(uid).update({ skippedRequests: FieldValue.arrayRemove(reqId) }).catch(() => {})
  ));
  let tokens = [];
  await Promise.all(uids.map(async (uid) => {
    try {
      const u = await db.collection('users').doc(uid).get();
      const ud = u.data() || {};
      if (ud.role && ud.role !== 'artisan') return;
      (ud.pushTokens || []).forEach((t) => tokens.push(t));
    } catch (_) {}
  }));
  tokens = Array.from(new Set(tokens));
  if (!tokens.length) return;
  const svcName = (after.serviceName || 'Une mission').toString().slice(0, 60);
  const zone = (after.zone || '').toString().slice(0, 40);
  const boost = Number(after.boost) || 0;
  const boostEur = Math.max(0, Math.round(Number(after.boostEur) || 0));
  const bonusTxt = boostEur ? (', bonus +' + boostEur + ' € ajouté') : (boost ? (', bonus +' + boost + '% ajouté') : '');
  try {
    await getMessaging().sendEachForMulticast({
      tokens,
      data: {
        title: '🔥 Coup de pouce sur une mission',
        body: svcName + (zone ? ' · ' + zone : '') + bonusTxt + '. À saisir avant les autres !',
        url: './?open=missions',
      },
      webpush: { fcmOptions: { link: '/?open=missions' }, headers: { Urgency: 'high' } },
    });
    console.log('notifyBoosted push -> ' + tokens.length + ' jetons');
  } catch (e) { console.warn('notifyBoosted push', e); }
});

// DEUX PRODUITS SUR LE MÊME COMPTE MOLLIE. Ti-Services et Archipel BTP encaissent via le
// même compte. La séparation se joue au niveau du PROFIL Mollie, et c'est la CLÉ API qui
// détermine le profil — vérifié auprès de Mollie (/profiles/me) : la clé de Ti-Services
// est rattachée au profil « Ti-services ». Il n'y a donc rien à régler côté code, et un
// `profileId` envoyé avec une clé de profil n'aurait rien changé : ce réglage, ainsi que
// l'écran de console qui allait avec, ont été retirés.
// Reste ici une étiquette `produit` dans les métadonnées de CHAQUE paiement : elle ressort
// dans les exports Mollie et permet de trier sans dépendre du texte du libellé.
const PRODUIT = 'ti-services';
// MONTANTS D'UNE DEMANDE — SOURCE UNIQUE. La facture (PDF) et le règlement calculaient
// chacun de leur côté et ne tombaient pas d'accord : la facture ajoutait un forfait de
// déplacement même quand le client s'était rendu chez le prestataire, oubliait le
// multiplicateur « par personne » et les options ; le règlement, lui, ignorait le forfait
// de déplacement — donc l'encaissait jamais alors qu'il figurait sur la facture. Un
// document légal ne peut pas annoncer un montant différent de celui qui est prélevé.
//
// Règles, identiques à celles annoncées au client :
//   • assiette de commission = prestation (× personnes, + options) + coup de pouce ;
//   • le POURBOIRE porte la même commission que la prestation (taux de l'artisan) :
//     versé en entier, chaque pourboire coûtait de l'argent à Ti-Services — les frais
//     bancaires de son prélèvement séparé restaient à la charge de la plateforme ;
//   • forfait de déplacement : intégralement au prestataire, hors commission ;
//   • le brut est ce que le client paie ; le net de l'artisan = brut − commission.
// Code de série de facturation : 1 → A, 26 → Z, 27 → AA… Attribué une fois par
// prestataire, il rend chaque numéro de facture unique et non ambigu (deux prestataires
// pouvaient sinon porter le même « 2026-0002 »).
function serieCode(n) {
  let s = '';
  n = Math.max(1, Math.floor(Number(n) || 1));
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
}
const TRAVEL_MIN = 50, TRAVEL_FEE = 20;
function montantsDemande(r) {
  r = r || {};
  const rate = Number(r.rate) || 0;
  const acts = Array.isArray(r.acts) ? r.acts : null;
  // Heures facturées : celles corrigées par l'artisan en fin de mission si elles existent,
  // sinon celles commandées. Ressortie plus bas (M.hours) : le registre comptable en a
  // besoin et doit lire EXACTEMENT la valeur qui a servi au calcul du montant.
  const hours = (r.unit === 'forfait') ? 1 : ((r.finalHours != null) ? Number(r.finalHours) : (Number(r.duration) || 1));
  let base;
  if (acts && acts.length) {
    base = round2(acts.reduce((t, a) => t + (Number(a.price) || 0) * (Number(a.qty) || 1), 0));
  } else {
    base = round2(rate * hours);
  }
  base = round2(base * peopleCount(r.service, r.people));
  const opts = Array.isArray(r.options) ? r.options : null;
  if (opts && opts.length) {
    base = round2(base + opts.reduce((t, o) => t + (Number(o.price) || 0) * (Number(o.qty) || 1), 0));
  }
  const boostPct = Number(r.boost) || 0;
  const boostEur = Math.max(0, Math.round(Number(r.boostEur) || 0));
  const maj = round2(round2(base * boostPct / 100) + boostEur);
  // Jamais de déplacement quand c'est le CLIENT qui se déplace (prestation en salon).
  const travel = (r.locationMode === 'salon') ? 0
    : ((acts && acts.length && base > 0 && base < TRAVEL_MIN) ? TRAVEL_FEE : 0);
  const tip = Math.max(0, round2(Number(r.tip) || 0));
  return {
    base: base, boostPct: boostPct, maj: maj, travel: travel, tip: tip, hours: hours,
    assiette: round2(base + maj),          // ce sur quoi porte la commission
    gross: round2(base + maj + travel + tip),
  };
}
/* ══ ON NE PRÉLÈVE PLUS RIEN AVANT LA PRESTATION ═══════════════════════════════════
 * « Le client est débité que la prestation finie. C'est une promesse commerciale. On ne
 * peut pas déroger à cette règle. » — l'éditeur, le 23/10/2026.
 *
 * CE QUI ÉTAIT EN LIGNE, ET QUI LA ROMPAIT. `prelevementArrhes` débitait pour de bon une
 * part du total à l'ACCEPTATION, sur la carte du client. Mesuré sur la configuration de
 * production : sept services sur neuf — dont quatre à 50 % par simple REPLI du code,
 * `jardin` et `massage` n'ayant qu'un délai d'annulation de réglé et jamais de
 * pourcentage. Sur une journée de catamaran, 30 % font plusieurs centaines d'euros pris
 * des semaines avant la sortie.
 *
 * ET L'ÉCRAN DU CLIENT ANNONÇAIT L'INVERSE. `arrhesAvisHtml` dit, avant de commander :
 * « Annulation gratuite jusqu'à 8 heures avant. Passé ce délai, 745 € restent dus au
 * prestataire. » C'est la description d'une INDEMNITÉ due si l'on annule tard — pas d'un
 * acompte encaissé à l'acceptation. Un client qui annulait trois jours avant avait donc
 * été débité de la moitié, et il fallait le rembourser : un vrai remboursement Mollie, à
 * 0,25 € pièce, frais du paiement initial perdus, et DEUX lignes sur son relevé — un
 * débit puis un crédit — pour quelqu'un à qui l'on avait promis une annulation gratuite.
 *
 * LE POURCENTAGE RESTE, PARCE QU'IL VEUT DIRE AUTRE CHOSE. `arrhes.pct` servait à deux
 * usages : la part prélevée d'avance, et le taux de l'INDEMNITÉ d'annulation tardive. Le
 * mettre à zéro aurait supprimé l'indemnité, c'est-à-dire une fonction commerciale. On
 * retire donc le PRÉLÈVEMENT, et le taux garde son seul sens réel — celui que l'écran du
 * client lui donnait déjà. Rien à changer dans l'application, rien à migrer, et la
 * console continue d'afficher « Arrhes & annulation » sur le bon nombre.
 *
 * L'INDEMNITÉ SE PRÉLÈVE LE JOUR DE L'ANNULATION TARDIVE, et ce n'est pas déroger à la
 * règle : il n'y a plus de prestation à attendre, le fait générateur est l'annulation
 * elle-même. Elle passe par l'empreinte si elle tient encore, par le mandat sinon (voir
 * `cancelFeeSettlement`) — donc elle devient prélevable à TOUT horizon, alors qu'elle
 * était déjà inapplicable au-delà de sept jours sur une Visa.
 *
 * CE QUI SURVIT POUR LES MISSIONS DÉJÀ PRISES. `rendreArrhes` reste : des missions
 * portent des arrhes prélevées avant ce jour, et une annulation sans frais doit encore
 * les rendre. Le règlement continue de les déduire du solde à encaisser, et de router
 * leur net sur LEUR paiement — ce qu'il ne faisait pas (voir `reglementDecider`). */

/* NUMÉRO DE FACTURE — une seule porte (règlement, et rattrapage à l'envoi). Séquentiel par
   prestataire, attribué dans une transaction : voir le commentaire de settleCommission. */
async function attribuerNumeroFacture(db, providerUid) {
  return await db.runTransaction(async (tx) => {
        const cref = db.collection('counters').doc(providerUid);
        const aref = db.collection('artisans').doc(providerUid);
        const sref = db.collection('counters').doc('_series');
        // TOUTES les lectures avant la moindre écriture (contrainte des transactions).
        const csnap = await tx.get(cref);
        const asnap = await tx.get(aref);
        let serie = String((asnap.exists && asnap.data().invoiceSerie) || '').trim();
        let serieN = 0;
        if (!serie) {
          const ssnap = await tx.get(sref);
          serieN = ((ssnap.exists ? (ssnap.data().next || 0) : 0)) + 1;
          serie = serieCode(serieN);
        }
        const seq = ((csnap.exists ? (csnap.data().saleSeq || 0) : 0)) + 1;
        if (serieN) {
          tx.set(sref, { next: serieN }, { merge: true });
          tx.set(aref, { invoiceSerie: serie }, { merge: true });
        }
        tx.set(cref, { saleSeq: seq, invoiceSerie: serie, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        return (new Date()).getFullYear() + '-' + serie + '-' + String(seq).padStart(4, '0');
      });
}

exports.settleCommission = onDocumentUpdated({document: 'requests/{reqId}',
  // MOLLIE_CLIENT_ID / _SECRET : non pour encaisser, mais pour REVÉRIFIER le dossier du
  // prestataire avant de lui dire qu'il manque une pièce (`notifyArtisanMollieProblem`).
  // Sans eux, `mollieOAuthConfigured()` est faux ici et l'alerte se tairait toujours.
  secrets: ['MOLLIE_ACCESS_TOKEN', 'MOLLIE_CLIENT_ID', 'MOLLIE_CLIENT_SECRET', SMTP_PASS]}, async (event) => {
  const after = (event.data && event.data.after && event.data.after.data()) || {};
  // RATTRAPABLE. On ne se limite plus à l'instant précis de la transition vers « paid » :
  // si ce règlement échoue (panne, bug, quota), la demande resterait réglée côté client
  // et JAMAIS inscrite au registre — donc sans numéro de facture, sans commission, et
  // introuvable dans la console. C'est exactement ce qui est arrivé. Désormais toute
  // modification ultérieure d'une prestation payée mais non réglée relance le règlement ;
  // `commissionSettled` reste le verrou qui garantit qu'il ne s'exécute qu'une fois.
  if (after.status !== 'paid') return;
  if (after.commissionSettled) return;

  const providerUid = after.providerUid;
  if (!providerUid) { console.log('settleCommission : demande sans providerUid, ignorée.'); return; }

  const rate = Number(after.rate) || 0;
  // Base = montant de la prestation. Prestation À L'ACTE (catalogue) : somme des actes.
  // Forfait sans acte : le prix fixe (1×). Sinon horaire : tarif × heures facturées.
  // Un seul calcul pour la facture ET le règlement (montantsDemande) : ce qui est écrit
  // sur le document est exactement ce qui est prélevé.
  const M = montantsDemande(after);
  const base = M.base, boost = M.boostPct;
  // Le forfait de déplacement revient en totalité au prestataire. Le POURBOIRE, lui,
  // porte la même commission que la prestation — calculée à part pour être retenue sur
  // le paiement qui le transporte (le supplément, dans la quasi-totalité des cas).
  const tip = M.tip;
  const gross = M.gross;

  const db = getFirestore();
  let jobsTotal = 0; let isFounder = false; let founderSinceMs = null; let founderGross = 0; let refBonusJobs = 0; let tierForce = '';
  try {
    const a = (await db.collection('artisans').doc(providerUid).get()).data() || {};
    jobsTotal = a.jobsTotal || 0;
    isFounder = !!a.founder;
    founderGross = Number(a.founderGross) || 0;
    founderSinceMs = (a.founderSince && a.founderSince.toMillis) ? a.founderSince.toMillis() : (typeof a.founderSince === 'number' ? a.founderSince : null);
    // Crédit de parrainage : chaque filleul validé fait monter le statut de fidélité
    // (comme des missions réalisées) — écrit UNIQUEMENT par le serveur (jamais par l'artisan).
    refBonusJobs = Number(a.refBonusJobs) || 0;
    tierForce = a.tierForce || '';
  } catch (_) {}
  // Barème de commission PERSONNALISÉ par l'admin (settings/config) — pour que la commission
  // réellement prélevée reflète le barème réglé dans la console (et non des valeurs figées).
  let cfgTiers = null;
  try { const cfg = (await db.collection('settings').doc('config').get()).data() || {}; if (Array.isArray(cfg.fidTiers)) cfgTiers = cfg.fidTiers; } catch (_) {}
  const pctForce = tierPctForce(tierForce, cfgTiers);

  // Artisan Fondateur : commission réduite aux seuls frais bancaires (jamais Bronze),
  // MAIS uniquement pendant la fenêtre d'avantage — 3 mois OU 2 000 € de prestations
  // (au premier des deux atteint), puis commission standard (palier de fidélité).
  // La prestation qui franchit le plafond bénéficie encore du taux fondateur ; on cumule
  // ensuite le CA dans founderGross pour couper l'avantage aux suivantes.
  // Départ du compte à rebours = le plus tardif entre l'inscription et l'ouverture clients.
  const founderStartMs = Math.max(founderSinceMs || 0, FOUNDER_LAUNCH_MS);
  const withinTime = (Date.now() - founderStartMs) < FOUNDER_DAYS * 86400000;
  const withinGross = founderGross < FOUNDER_GROSS_CAP;
  const founderActive = isFounder && withinTime && withinGross;
  const basePct = founderActive ? FOUNDER_COMM_PCT
    : (pctForce != null ? pctForce : commissionTierPct(jobsTotal + refBonusJobs, cfgTiers));
  // Plancher « petits montants » : au moins SMALL_COMM_PCT % sous SMALL_COMM_MIN € de base.
  const pct = (base < SMALL_COMM_MIN) ? Math.max(basePct, SMALL_COMM_PCT) : basePct;
  const commission = round2(M.assiette * pct / 100);   // prestation + coup de pouce
  // Commission sur le POURBOIRE, au même taux, arrondie à part : elle est retenue sur le
  // paiement qui transporte le pourboire (empreinte ou supplément — voir plus bas),
  // jamais deux fois. L'app fait le même arrondi séparé (totals) : mêmes centimes partout.
  const tipCommission = round2(tip * pct / 100);
  const commissionTotale = round2(commission + tipCommission);
  const net = round2(gross - commissionTotale);

  const reqId = event.params.reqId;

  // CONTRÔLE DU TARIF contre la grille officielle (settings/prices). Le tarif est figé
  // dès l'acceptation (règles), mais il pourrait avoir été manipulé à la CRÉATION
  // (collusion client/artisan pour réduire l'assiette de commission). On ne touche PAS
  // aux montants — le client a payé le tarif affiché — mais on POSE UN INDICATEUR pour
  // l'admin quand le tarif est nettement sous la grille (> 10 %).
  let rateExpected = null; let rateFlag = false;
  try {
    if (after.service) {
      const ps = await db.collection('settings').doc('prices').get();
      const grid = (ps.exists && ps.data() && ps.data().prices) || {};
      // Facturation à la journée (garde d'animaux) → tarif journalier « <svc>_j » ;
      // sinon tarif horaire « <svc> ».
      const key = ((after.unit || 'h') === 'j') ? (after.service + '_j') : after.service;
      const off = grid[key];
      if (typeof off === 'number' && off > 0) {
        rateExpected = off;
        if (rate < off * 0.9) rateFlag = true;
      }
    }
  } catch (e) { console.warn('settleCommission price check', e); }
  if (rateFlag) {
    console.warn('Tarif sous la grille reqId=' + reqId + ' déclaré=' + rate + ' attendu=' + rateExpected);
  }

  // Numéro de facture SÉQUENTIEL par intervenant, attribué de façon ATOMIQUE par le
  // serveur (transaction sur un compteur dédié). C.C.S, mandataire de facturation,
  // garantit ainsi une numérotation continue, unique et sans doublon (art. 242 nonies A
  // du CGI) — impossible à obtenir avec des compteurs locaux multi-appareils. Le compteur
  // démarre à zéro tant qu'aucune facture n'a été émise (donc « remis à zéro » au
  // lancement officiel une fois les données de test purgées).
  //
  // SÉRIE PAR PRESTATAIRE. Le mandat autorise une série distincte par mandant, mais le
  // numéro doit alors désigner sa série sans ambiguïté. Sans elle, deux prestataires
  // atteignaient tous deux « 2026-0002 » : deux factures différentes, même numéro. Chaque
  // prestataire reçoit donc, à sa première facture, un code de série attribué une fois
  // pour toutes (A, B, … Z, AA…) → « 2026-B-0002 ». Les numéros déjà émis ne changent
  // PAS : une numérotation se poursuit, elle ne se réécrit jamais.
  let saleInvoiceNo = after.saleInvoiceNo || '';
  if (!saleInvoiceNo) {
    try { saleInvoiceNo = await attribuerNumeroFacture(db, providerUid); }
    catch (e) { console.warn('settleCommission numbering', e); saleInvoiceNo = ''; }
  }

  try {
    // 1) REGISTRE COMPTABLE IMMUABLE : un document par prestation réglée, écrit
    //    UNIQUEMENT par le serveur (les règles interdisent toute écriture client).
    //    C'est la source de vérité inviolable pour la comptabilité — aucune manip,
    //    mise à jour ou suppression côté client ne peut l'altérer ni la perdre.
    await db.collection('ledger').doc(reqId).set({
      type: 'commission',
      reqId: reqId,
      clientUid: after.clientUid || null,
      clientName: (after.clientName || '').toString().slice(0, 80),
      providerUid: providerUid,
      providerName: (after.providerName || '').toString().slice(0, 80),
      service: after.service || '',
      serviceName: (after.serviceName || '').toString().slice(0, 80),
      unit: after.unit || 'h',
      hours: M.hours,
      rate: rate,
      base: base,
      boost: boost,
      tip: tip,                   // pourboire, commissionné au même taux que la prestation
      tipCommission: tipCommission, // part de la commission assise sur le pourboire
      grossTotal: gross,          // réglé par le client
      commissionPct: pct,
      commissionAmount: commissionTotale, // revenu Ti-Services (part pourboire comprise)
      netAmount: net,             // net perçu par l'artisan
      invNo: saleInvoiceNo,       // numéro de facture séquentiel (mandat, au nom de l'artisan)
      molliePaymentId: after.molliePaymentId || '', // pour rapprocher le frais Mollie réel
      rateExpected: rateExpected, // tarif attendu (grille officielle), pour audit
      rateFlag: rateFlag,         // true si tarif nettement sous la grille → à vérifier
      settledAt: FieldValue.serverTimestamp(),
    }, { merge: true });

    // 2) Report des montants + numéro figés sur la demande (lecture pratique côté app).
    await event.data.after.ref.update({
      commissionSettled: true,
      commissionPct: pct,
      commissionBase: M.assiette,   // prestation + coup de pouce (le pourboire est commissionné à part, même taux)
      commissionAmount: commissionTotale,
      tipCommission: tipCommission,
      grossTotal: gross,
      netAmount: net,
      saleInvoiceNo: saleInvoiceNo,
      settledAt: FieldValue.serverTimestamp(),
    });
    /* A TRAVAILLÉ AU PRIX DE LA GRILLE SUR CE MÉTIER (CATP.horsGrilleSur) : posé à chaque
       mission réglée sans carte personnelle en service — elle s'est donc faite au prix
       Ti-Services. Écrit par le serveur seul. */
    try { await noterGrilleTravaillee(db, providerUid, after.service || ''); } catch (_) {}
    console.log('Commission figée + registre reqId=' + reqId +
      ' base=' + base + ' pct=' + pct + '% comm=' + commissionTotale
      + (tipCommission ? (' (dont pourboire ' + tipCommission + ')') : '') + ' net=' + net);

    // Cumul du CA fondateur (pour couper l'avantage à 2 000 €) + démarrage de la fenêtre
    // si elle n'a pas encore de date (fondateurs créés avant l'automatisation).
    if (isFounder) {
      try {
        const upd = { founderGross: FieldValue.increment(gross) };
        if (founderSinceMs == null) upd.founderSince = FieldValue.serverTimestamp();
        await db.collection('artisans').doc(providerUid).set(upd, { merge: true });
      } catch (e) { console.warn('founderGross update', e); }
    }

    // 2 bis) APPORT CONCIERGERIE : si la demande vient d'une conciergerie (mandataire),
    //    on reverse une commission d'apport (retroRate % de la base), PRÉLEVÉE SUR LA
    //    MARGE Ti-Services (le prix client ne change pas). On l'inscrit au registre
    //    (charge), on la reporte sur la demande (lue par la conciergerie) et on cumule
    //    sur la fiche conciergerie — source de vérité serveur de sa rétribution.
    if (after.viaConcierge && after.conciergeUid) {
      try {
        // Taux d'apport OFFICIEL depuis settings/config (jamais la valeur envoyée par
        // la conciergerie, qui pourrait être gonflée). Repli sur 8 % par défaut.
        let retroRate = 8;
        try {
          const cfg = await db.collection('settings').doc('config').get();
          const rr = cfg.exists && cfg.data() ? cfg.data().retroRate : null;
          if (typeof rr === 'number') retroRate = rr;
        } catch (_) {}
        const retro = round2(base * retroRate / 100);
        await db.collection('ledger').doc(reqId + '_retro').set({
          type: 'retro', reqId: reqId,
          conciergeUid: after.conciergeUid,
          clientUid: after.conciergeUid,   // = partie « cliente » de la demande (lecture)
          conciergeName: (after.conciergeName || '').toString().slice(0, 80),
          base: base, retroRate: retroRate, retroAmount: retro,
          settledAt: FieldValue.serverTimestamp(),
        }, { merge: true });
        await event.data.after.ref.update({ retro: retro, retroRate: retroRate });
        await db.collection('concierges').doc(after.conciergeUid)
          .set({ earn: FieldValue.increment(retro) }, { merge: true });
        console.log('Apport conciergerie reqId=' + reqId + ' retro=' + retro + ' (' + retroRate + '%)');
      } catch (e) { console.warn('settleCommission retro', e); }
    }

    /* ══ 3) D'OÙ VIENT L'ARGENT, ET OÙ VA LE NET ════════════════════════════════════
     * Un seul endroit décide (`reglementDecider`, noyau pur) ; ici on ne fait que lire
     * l'état chez Mollie, appliquer, et DIRE. Avant, trois calculs se partageaient la
     * question — la capture, le supplément, le routage — et chacun posait ses propres
     * bornes : l'empreinte expirée se perdait en silence, et le net routé pouvait
     * dépasser le paiement qui le portait. */
    const arrhesPayees = (String(after.arrhesStatut || '') === 'preleve') ? round2(Number(after.arrhesAmount) || 0) : 0;
    const dejaCapture = (after.mollieCaptured === true);
    let empStatut = '';
    let statutLu = true;
    if (mollieApiConfigured() && after.molliePaymentId && !dejaCapture) {
      /* SILENCE N'EST PAS RÉPONSE. Un statut qu'on n'a pas pu lire — réseau coupé, Mollie
         en panne — n'est PAS une empreinte expirée. Le prendre pour tel ferait prélever le
         solde hors session sur une empreinte encore vivante, donc DEUX FOIS. On s'arrête,
         on le dit, et le balayage quotidien repassera. */
      statutLu = false;
      try {
        const p = await mollieApi('/payments/' + encodeURIComponent(after.molliePaymentId), 'GET');
        if (p.ok && p.data) { empStatut = String(p.data.status || ''); statutLu = true; }
      } catch (e) { console.warn('settleCommission lecture empreinte', reqId, e); }
    }
    const R = reglementDecider({
      gross: gross,
      arrhes: arrhesPayees,
      empreinte: dejaCapture
        ? {montant: round2(Number(after.mollieCaptureAmount) || 0), capturee: true}
        : {montant: round2(Number(after.molliePaymentAmount) || 0), statut: empStatut},
      commissionTotale: commissionTotale,
    });
    if (!statutLu) {
      console.warn('Règlement ajourné reqId=' + reqId + ' : état de l\'empreinte illisible chez Mollie');
      try { await event.data.after.ref.update({reglementAjourne: 'empreinte-illisible', reglementAjourneAt: Date.now()}); } catch (_) {}
      try {
        await sendMail(db, ADMIN_EMAIL, {
          subject: 'Règlement ajourné, état de paiement illisible — ' + (after.serviceName || after.service || 'prestation'),
          html: '<p>La prestation est validée, mais Mollie n\'a pas répondu sur l\'état du paiement : <b>rien n\'a été débité ni versé</b>.</p>'
            + '<ul><li><b>Demande :</b> ' + escHtmlS(reqId) + '</li>'
            + '<li><b>Total validé :</b> ' + eurTxt(gross) + '</li></ul>'
            + '<p>On ne devine pas : prendre un état illisible pour une empreinte expirée prélèverait le client une seconde fois. À revoir au prochain balayage.</p>',
        });
      } catch (_) {}
      return;
    }
    if (after.reglementAjourne) { try { await event.data.after.ref.update({reglementAjourne: FieldValue.delete()}); } catch (_) {} }

    /* 3 a) CAPTURE. Jamais plus que la somme autorisée à la commande : c'est le plafond
       que le client a consenti, et le noyau le tient. */
    let captureOk = dejaCapture;
    if (R.aCapturer > 0) {
      try {
        const cap = await mollieApi('/payments/' + encodeURIComponent(after.molliePaymentId) + '/captures', 'POST',
          {amount: {currency: 'EUR', value: R.aCapturer.toFixed(2)}});
        captureOk = cap.ok;
        await event.data.after.ref.update({mollieCaptured: captureOk, mollieCaptureAmount: R.aCapturer});
      } catch (e) { console.warn('settleCommission capture', reqId, e); }
    } else if (!dejaCapture && R.surEmpreinte > 0) {
      captureOk = true;                      // statut « paid » : la capture a déjà eu lieu
      try { await event.data.after.ref.update({mollieCaptured: true, mollieCaptureAmount: R.surEmpreinte}); } catch (_) {}
    } else if (!dejaCapture && R.du <= 0) {
      /* Les arrhes couvraient déjà tout : il n'y a RIEN à capturer, et c'est normal.
         Appeler Mollie avec « 0,00 € » ferait échouer un règlement qui va bien. */
      captureOk = true;
      try { await event.data.after.ref.update({mollieCaptured: true, mollieCaptureAmount: 0}); } catch (_) {}
    }

    /* 3 b) CE QUE L'EMPREINTE NE PORTE PAS, LE MANDAT LE PREND. Heures déclarées en plus,
       coup de pouce relevé pendant la recherche, pourboire ajouté à la validation — et
       désormais le cas qui se perdait en silence : une empreinte EXPIRÉE, dont le solde
       entier repart ici. Une empreinte ne se relève jamais ; le mandat, lui, n'a pas de
       date de péremption. À défaut de mandat valide, `mollieChargeComplement` rend un
       lien de paiement, et rien n'est versé tant qu'il n'est pas réglé. */
    if (R.horsSession > 0.009 && !after.complementPaymentId) {
      if (!mollieApiConfigured()) {
        const motif = 'Mollie non configuré sur cet environnement';
        try { await event.data.after.ref.update({complementAmount: R.horsSession, complementMotif: R.motif, complementStatus: 'impossible', complementIssue: motif}); } catch (_) {}
        console.warn('Hors session NON prélevable reqId=' + reqId + ' ' + R.horsSession + ' €, ' + motif);
        try {
          await sendMail(db, ADMIN_EMAIL, {
            subject: 'Montant impossible à prélever, ' + (after.serviceName || after.service || 'prestation'),
            html: '<p>La facture porte une part qui n\'a pas pu être prélevée : <b>aucun prélèvement n\'a même été tenté</b>.</p>'
              + '<ul><li><b>Demande :</b> ' + escHtmlS(reqId) + '</li>'
              + '<li><b>Montant :</b> ' + eurTxt(R.horsSession) + '</li>'
              + '<li><b>Cause :</b> ' + escHtmlS(motif) + '</li></ul>'
              + '<p>Cette part n\'est PAS versée à l\'artisan.</p>',
          });
        } catch (_) {}
      } else {
        try {
          /* LA COMMISSION S'ÉCRIT AVANT L'APPEL. Le webhook de Mollie peut répondre dans
             la seconde et lit `complementCommission` pour savoir quoi retenir : écrite
             après, il retombait sur la seule commission du pourboire — donc sous-retenue
             sur une empreinte expirée, où c'est TOUTE la commission qui vit ici. */
          /* ET ON RETIENT POURQUOI. Ce second paiement porte tantôt un VRAI supplément
             (pourboire, heures en plus) tantôt la PRESTATION ENTIÈRE, quand l'empreinte
             a expiré et que tout le solde repart par le mandat. Le motif est connu ici
             — la description envoyée à Mollie le dit déjà — et il était JETÉ : la
             console appelait « Supplément · Massage » un paiement qui EST le massage,
             à côté d'une ligne du même montant. Relevé le 27/10/2026. */
          await event.data.after.ref.update({complementAmount: R.horsSession, complementMotif: R.motif, complementCommission: R.commissionHorsSession});
          const r2 = await mollieChargeComplement(db, reqId, after.clientUid,
            R.horsSession, 'Ti-Services · ' + (R.motif === 'hors-session' ? 'prestation' : 'supplément')
              + ' · ' + (after.serviceName || after.service || 'prestation'),
            // Le plafond est le total que le CLIENT a validé à l'écran : le solde vient du
            // noyau, le plafond de la facture. Deux sources, donc une vraie borne.
            gross);
          await event.data.after.ref.update({
            complementStatus: r2.ok ? (r2.direct ? 'en_cours' : 'a_regler') : 'echec',
            complementPaymentId: r2.paymentId || '', complementCheckoutUrl: r2.checkoutUrl || '',
          });
          if (!r2.ok || !r2.direct) {
            try {
              const tokens = await userPushTokens(db, after.clientUid);
              if (tokens.length) {
                await pushMulticast(tokens, 'Un règlement reste à faire',
                  'Votre prestation de ' + eurTxt(R.horsSession) + ' n\'a pas pu être prélevée sur votre carte.',
                  '/?paid=' + encodeURIComponent(reqId),
                  (tok) => db.collection('users').doc(after.clientUid).update({pushTokens: FieldValue.arrayRemove(tok)}).catch(() => {}));
              }
            } catch (_) {}
            try {
              await sendMail(db, ADMIN_EMAIL, {
                subject: 'Montant à encaisser, ' + (after.serviceName || after.service || 'prestation'),
                html: '<p>Le prélèvement hors session n\'a pas pu se faire.</p>'
                  + '<ul><li><b>Demande :</b> ' + escHtmlS(reqId) + '</li>'
                  + '<li><b>Montant :</b> ' + eurTxt(R.horsSession) + '</li>'
                  + '<li><b>Cause :</b> ' + escHtmlS(r2.reason || 'inconnue') + '</li></ul>'
                  + (r2.checkoutUrl ? ('<p>Lien de paiement à transmettre au client :<br>' + escHtmlS(r2.checkoutUrl) + '</p>') : '')
                  + '<p>Tant qu\'il n\'est pas réglé, cette part n\'est PAS versée à l\'artisan.</p>',
              });
            } catch (_) {}
          }
          console.log('Hors session reqId=' + reqId + ' ' + R.horsSession + ' €, ' + r2.reason);
        } catch (e) { console.warn('settleCommission hors session', reqId, e); }
      }
    }

    /* 3 c) L'EMPREINTE ÉTAIT MORTE, ET PLUS PERSONNE NE L'IGNORE. Ce cas ne laissait
       AUCUNE trace : pas de capture, pas de supplément (le solde valait zéro faute d'avoir
       lu le statut avant de le calculer), pas de versement, pas de courriel. Le rattrapage
       quotidien ne le voyait pas non plus. */
    if (R.empreinteMorte) {
      console.warn('Empreinte morte reqId=' + reqId + ' statut=' + (empStatut || 'inconnu') + ', solde pris hors session : ' + R.horsSession + ' €');
      try { await event.data.after.ref.update({empreinteMorteAu: empStatut || 'inconnu', empreinteMorteAt: Date.now()}); } catch (_) {}
      try {
        await sendMail(db, ADMIN_EMAIL, {
          subject: 'Empreinte expirée au règlement, ' + (after.serviceName || after.service || 'prestation'),
          html: '<p>L\'autorisation bancaire posée à la commande n\'était plus valable au moment du règlement (<b>'
            + escHtmlS(empStatut || 'état inconnu') + '</b>). Le solde a été prélevé sur la carte enregistrée.</p>'
            + '<ul><li><b>Demande :</b> ' + escHtmlS(reqId) + '</li>'
            + '<li><b>Total validé :</b> ' + eurTxt(gross) + '</li>'
            + '<li><b>Pris hors session :</b> ' + eurTxt(R.horsSession) + '</li></ul>'
            + '<p>Une empreinte vit de sept jours (Visa, Amex) à trente (Mastercard) : au-delà, seule la carte enregistrée peut encore encaisser.</p>',
        });
      } catch (_) {}
    }
    if (R.commissionNonRetenue > 0.009) {
      console.warn('Commission non retenue reqId=' + reqId + ' ' + R.commissionNonRetenue + ' € : elle dépasse l\'encaissement');
      try { await event.data.after.ref.update({commissionNonRetenue: R.commissionNonRetenue}); } catch (_) {}
    }

    /* 3 d) VERSEMENT. Chaque jambe route un net qui ne dépasse JAMAIS le paiement qui le
       porte — c'est l'invariant du noyau, et c'est le défaut corrigé : le net se calculait
       sur la somme capture + arrhes, alors que la route porte sur UN paiement. Le net du
       supplément, lui, est routé par le webhook quand Mollie confirme « paid ». */
    try {
      const orgId = after.mollieOrgId || (await db.collection('artisans').doc(providerUid).get()).get('mollieOrgId');
      const jambes = [
        {quoi: 'empreinte', payId: after.molliePaymentId || '', net: R.netEmpreinte, pret: captureOk, champ: 'molliePayout'},
        {quoi: 'arrhes', payId: after.arrhesPaymentId || '', net: R.netArrhes, pret: arrhesPayees > 0, champ: 'arrhesPayout'},
      ];
      for (const j of jambes) {
        if (!j.payId || !j.pret) continue;
        if (after[j.champ] === 'routed' || after[j.champ] === 'manuel') continue;
        /* LE MOTIF NE SE LIT QU'APRÈS UN APPEL RÉEL. `routeMotif()` est une variable de
           module, remise à zéro au DÉBUT de `mollieRouteNet` : lue sans appel, la seconde
           jambe héritait du motif de la première et l'on aurait cherché un refus de Mollie
           là où il n'y avait pas d'organisation. */
        let routed; let motif = '';
        if (orgId && j.net > 0) {
          routed = await mollieRouteNet(j.payId, orgId, j.net,
            'Ti-Services · ' + (after.serviceName || after.service || 'prestation') + ' · ' + saleInvoiceNo);
          if (!routed) motif = routeMotif() || '';
        } else {
          routed = (j.net <= 0);   // rien à verser : il n'y a pas de refus à expliquer
        }
        const patch = {};
        patch[j.champ] = routed ? 'routed' : 'unrouted';
        if (!routed) { patch[j.champ + 'Issue'] = issueDuRefus(orgId); patch[j.champ + 'Motif'] = motif; patch[j.champ + 'Net'] = j.net; }
        await event.data.after.ref.update(patch);
        try { await db.collection('ledger').doc(reqId).set(patch, {merge: true}); } catch (_) {}
        if (!routed) {
          // La somme mise de côté change : la fiche le dit avant qu'on en parle à qui que ce soit.
          try { await majNetMisDeCote(db, providerUid); } catch (_) {}
          /* FILET DE SÉCURITÉ : le client a été débité mais le NET n'a PAS pu être versé.
             L'argent reste sur le solde plateforme — on ne le perd JAMAIS en silence. */
          try { await notifyArtisanMollieProblem(db, providerUid, orgId ? 'route_failed' : 'no_org'); } catch (_) {}
          try {
            await sendMail(db, ADMIN_EMAIL, {
              subject: 'Versement Mollie à régulariser (' + j.quoi + '), ' + (after.serviceName || after.service || 'prestation'),
              html: '<p>Le client a été débité, mais le versement du net à l\'artisan n\'a pas pu être routé automatiquement.</p>'
                + '<ul><li><b>Demande :</b> ' + escHtmlS(reqId) + '</li>'
                + '<li><b>Jambe :</b> ' + escHtmlS(j.quoi) + '</li>'
                + '<li><b>Artisan :</b> ' + escHtmlS(after.providerName || providerUid) + '</li>'
                + '<li><b>Net dû :</b> ' + eurTxt(j.net) + '</li>'
                + '<li><b>Cause :</b> ' + (orgId ? ('routage refusé par Mollie' + (motif ? (', ' + escHtmlS(motif)) : '')) : 'aucune organisation Mollie connectée') + '</li></ul>'
                + (IRR.refusDefinitif(motif)
                  ? '<p><b>Refus définitif de Mollie :</b> ' + escHtmlS(IRR.REGLE_MOLLIE) + ' Inutile de re-router. Console → Factures → «&nbsp;Versements prestataires bloqués&nbsp;» : libérer le paiement sur le solde Ti-Services, puis virer sa part à la main.</p>'
                  : '<p>À faire : vérifier l\'onboarding Mollie de l\'artisan, puis re-router le paiement. L\'argent est en sécurité sur le solde plateforme.</p>'),
            });
          } catch (_) {}
        }
      }
    } catch (e) { console.warn('settleCommission route', e); }
    // 3 ter) FRAIS MOLLIE RÉELS de ce paiement (si déjà connus) → registre. Sinon le
    //    balayage quotidien (paymentReconciliation) complétera au règlement Mollie.
    try { await recordMollieFee(db, reqId, after.molliePaymentId, commission); } catch (_) {}
  } catch (e) { console.warn('settleCommission write', e); }
});

/**
 * notifyReopenedRequest : quand un artisan se désiste d'une mission acceptée, la demande
 * repasse en « pending ». On re-notifie les autres artisans validés du service (sauf
 * celui qui s'est désisté) ET on prévient le client que la recherche est relancée.
 * Concrétise l'engagement « on relance la recherche » — sans en faire une garantie.
 */
exports.notifyReopenedRequest = onDocumentUpdated({document: 'requests/{reqId}', secrets: [SMTP_PASS]}, async (event) => {
  const before = (event.data && event.data.before && event.data.before.data()) || {};
  const after = (event.data && event.data.after && event.data.after.data()) || {};
  const wasActive = ['accepted', 'working', 'done_pro'].indexOf(before.status) >= 0;
  // Une demande DIRIGÉE déclinée que le client rouvre à tous (declined -> pending)
  // doit aussi être diffusée au pool — mais SANS prévenir le client (c'est lui qui l'a
  // rouverte volontairement). On exclut du push l'artisan qui vient de décliner.
  const wasDeclined = before.status === 'declined';
  // Ouverture au pool après autorisation de la carte (verrou paiement) : une demande
  // 'pending_payment' devient 'pending' → c'est là qu'on notifie les prestataires (jamais
  // à la création, tant que le paiement n'est pas garanti).
  const wasPendingPayment = before.status === 'pending_payment';
  if (!((wasActive || wasDeclined || wasPendingPayment) && after.status === 'pending')) return;

  const db = getFirestore();
  const svc = after.service;
  const exclude = wasDeclined ? (before.declinedBy || '') : (wasActive ? (before.providerUid || '') : '');

  /* LE REFUS NE S'EFFACE PLUS AVEC LA RÉOUVERTURE. Le client rouvre aussitôt une demande
     déclinée et remet `declinedBy` à vide : au bout de quelques secondes, plus rien ne
     disait QUI avait refusé. On le garde ici, côté serveur — avant le plafond, qui peut
     faire sortir plus bas : un refus a eu lieu, qu'on rediffuse ou non. */
  if (wasDeclined && before.declinedBy) {
    try {
      await db.collection('requests').doc(event.params.reqId).set({ refusHisto: FieldValue.arrayUnion({
        uid: String(before.declinedBy).slice(0, 128),
        nom: String(before.declinedName || '').slice(0, 60),
        at: dateMsServeur(before.declinedAt) || Date.now(),
      }) }, { merge: true });
    } catch (e) { console.warn('refusHisto', e); }
  }

  /* LE MÊME PLAFOND QU'À LA CRÉATION. Rouvrir une demande (déclinée → publiée) ne
     redemande AUCUN paiement : c'est le chemin le moins cher pour faire partir cent
     alertes avec une seule commande. Le prestataire qui se désiste, lui, ne peut pas le
     déclencher en boucle — la demande repasse par un artisan à chaque fois. On compte
     donc sur le CLIENT, comme à la création, et sur le même compteur du jour. */
  const qr = await _quotaJour(db, 'diff-' + (after.clientUid || 'inconnu'), ANTI.plafondDiffusion(after));
  if (!qr.ok) {
    console.warn('Réouverture plafonnée pour le client ' + after.clientUid + ' (' + qr.plafond + '/jour).');
    await _noterDiffusion(db, event.params && event.params.reqId, { motif: 'plafond-client' });
    await _alerteAbus(db, 'diff-client-' + (after.clientUid || 'x'), 'plafond de diffusions atteint',
      'Le compte ' + String(after.clientUid || 'inconnu') + ' a atteint ' + qr.plafond
      + ' diffusions de demande aujourd\'hui (créations et réouvertures). Les suivantes ne préviennent plus personne.');
    return;
  }

  // 1) Re-notifier les artisans validés du service (hors celui qui s'est désisté).
  //    Demande re-DIRIGÉE (le client a choisi une autre baby-sitter après l'appel) :
  //    SEULE la personne nouvellement demandée est notifiée — jamais le pool.
  try {
    const titre = wasPendingPayment ? 'Espace artisan · Nouvelle mission' : 'Espace artisan · Mission de nouveau disponible';
    const svcName = (after.serviceName || 'Une mission').toString().slice(0, 60);
    const zone = (after.zone || '').toString().slice(0, 40);
    await diffuserAuPool(db, event.params && event.params.reqId, after, {
      exclude: exclude, titre: titre,
      corps: svcName + (zone ? ' · ' + zone : '') + (wasPendingPayment ? ', une nouvelle demande, à saisir.' : ', un créneau se libère, à saisir.'),
    });
  } catch (e) { console.warn('reopen notify artisans', e); }

  // 2) Prévenir le client que la recherche est relancée — uniquement en cas de
  //    désistement d'un artisan engagé (pas quand le client ouvre lui-même à tous,
  //    ni quand il change volontairement de baby-sitter : reopenedBy='client-choice').
  try {
    const clientUid = (wasActive && after.reopenedBy !== 'client-choice') ? after.clientUid : null;
    if (clientUid) {
      const u = await db.collection('users').doc(clientUid).get();
      const tokens = (u.data() || {}).pushTokens || [];
      await pushMulticast(tokens, 'Vos réservations · Recherche relancée',
        'Votre artisan s\'est désisté, nous cherchons un nouvel intervenant.', '/?open=wallet&r=' + event.params.reqId,
        (t) => db.collection('users').doc(clientUid).update({ pushTokens: FieldValue.arrayRemove(t) }));
    }
  } catch (e) { console.warn('reopen notify client', e); }
});

/**
 * recordNoShow : quand un CLIENT signale que l'artisan engagé ne s'est pas présenté
 * (transition accepted -> pending avec reopenedBy='client'), on inscrit un manquement
 * sur la fiche de l'artisan RÉELLEMENT assigné (before.providerUid, source de vérité —
 * on n'utilise jamais une valeur fournie par le client pour désigner la victime).
 * C'est un signal de fiabilité pour l'admin ; il n'entraîne pas de sanction automatique.
 */
exports.recordNoShow = onDocumentUpdated('requests/{reqId}', async (event) => {
  const before = (event.data && event.data.before && event.data.before.data()) || {};
  const after = (event.data && event.data.after && event.data.after.data()) || {};
  if (!(before.status === 'accepted' && after.status === 'pending' && after.reopenedBy === 'client')) return;
  const uid = before.providerUid;
  if (!uid) return;
  try {
    await getFirestore().collection('artisans').doc(uid).set({
      noShowCount: FieldValue.increment(1),
      lastNoShowAt: FieldValue.serverTimestamp(),
    }, {merge: true});
    console.log('No-show enregistré artisan=' + uid + ' req=' + event.params.reqId);
  } catch (e) { console.warn('recordNoShow', e); }
});

/* Le programme Ambassadeur n'a plus de quota : est ambassadeur qui s'inscrit avant
   l'ouverture aux clients. Les fonctions qui rendaient, reprenaient et recomptaient les
   places (releaseFounderSpot, releaseFounderSpotOnDelete, recountFounderSpots) n'ont
   donc plus d'objet et ont été retirées. */

/**
 * mollieOnboardingStart : point d'entrée du parcours d'activation des paiements.
 * L'app y redirige l'artisan ; on renvoie (302) vers le parcours hébergé Mollie
 * (OAuth). `state` = uid de l'artisan pour le corréler au retour.
 *
 * SÉCURITÉ : en production, signer `state` (jeton à usage unique) plutôt que de
 * passer l'uid en clair, et vérifier l'authentification de l'appelant. Inerte tant
 * que MOLLIE_CLIENT_ID/SECRET ne sont pas configurés.
 */
/**
 * clientCard : APERÇU et RETRAIT de la carte mémorisée du client. La carte n'est jamais
 * chez Ti-Services — elle vit chez Mollie sous forme de « mandat » attaché au client
 * Mollie (users/{uid}.mollieCustomerId), créé par le premier paiement réussi. On n'en
 * lit que ce que Mollie expose : marque, 4 derniers chiffres, échéance.
 *   action 'get'    → {card:{id,brand,last4,exp,holder}|null}
 *   action 'revoke' → révoque le mandat : la prochaine réservation redemande la carte.
 * Inerte (card:null) tant que Mollie n'est pas configuré : la bêta simulée continue.
 */
/**
 * resettlePending : relance le règlement des prestations payées par le client mais jamais
 * inscrites au registre comptable (donc sans numéro de facture, sans commission, sans
 * versement à l'artisan, et introuvables dans la console). Réservé à l'administrateur.
 *
 * Le rattrapage passe par une simple modification de la demande : `settleCommission` se
 * redéclenche alors, et son verrou `commissionSettled` garantit qu'il ne s'exécute qu'une
 * fois. Le balayage quotidien fait la même chose tout seul ; ce bouton évite d'attendre
 * jusqu'au lendemain.
 *   action 'list' (défaut) → {pending:[…]} — inventaire, sans rien modifier
 *   action 'run'           → relance, retourne le nombre de demandes touchées
 */
/* ══ LA LETTRE D'INFORMATION ════════════════════════════════════════════════════════
 * « Peut-on faire une newsletter à envoyer à tous les inscrits pour leur dire tous les
 * services qui sont ouverts, sans trop rentrer dans les détails, pour les inciter à
 * revenir voir sur l'application ? »
 *
 * CE N'EST PAS UNE NOTIFICATION DE PLUS, C'EST UN ENVOI COMMERCIAL, et il obéit à
 * d'autres règles que les messages de service. Trois choses en découlent, et aucune
 * n'est négociable.
 *
 * 1) CHAQUE MESSAGE PORTE SON LIEN DE DÉSINSCRIPTION, et ce lien MARCHE sans se
 *    connecter : on ne demande pas à quelqu'un d'ouvrir un compte pour cesser de
 *    recevoir du courrier. Un jeton tiré au hasard, propre à chaque compte.
 * 2) ON NE RÉÉCRIT PAS À QUI A DIT NON (`mailOn === false`), jamais, quel que soit
 *    l'envoi suivant.
 * 3) ON N'ENVOIE PAS DEUX FOIS LE MÊME COURRIER À LA MÊME PERSONNE. Chaque envoi est
 *    inscrit (`newsletters/{id}/envois/{uid}`) AVANT de partir : un deuxième clic, un
 *    réessai après coupure, deux onglets ouverts — rien ne double.
 *
 * ET LE CORPS EST RENDU PAR LE SERVEUR. La console fournit un titre, une phrase et la
 * liste des services ouverts ; c'est le serveur qui fabrique le message, échappe tout
 * et y attache le lien de désinscription. Sans cela, il suffirait d'oublier le lien une
 * fois pour envoyer un courrier illégal à tout le parc. */
const NL_MAX_SERVICES = 24;
const NL_LOT = 20;                 // envois par lot : on ménage le serveur de courrier
function _nlTexte(v, max) { return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max || 200); }
function _nlLienDesinscription(uid, token) {
  return APP_URL.replace(/\/$/, '') + '/desinscription?u=' + encodeURIComponent(uid)
    + '&t=' + encodeURIComponent(token);
}
function nlCorpsHtml(intro, services, lien, prenom) {
  const li = (services || []).slice(0, NL_MAX_SERVICES)
    .map((x) => '<li style="margin:4px 0">' + escHtmlS(_nlTexte(x, 60)) + '</li>').join('');
  return '<p>' + (prenom ? 'Bonjour ' + escHtmlS(_nlTexte(prenom, 40)) + ',' : 'Bonjour,') + '</p>'
    + (intro ? '<p>' + escHtmlS(_nlTexte(intro, 600)) + '</p>' : '')
    + (li ? '<p><b>Ce qui est ouvert en ce moment&nbsp;:</b></p><ul style="padding-left:18px;margin:6px 0">' + li + '</ul>' : '')
    // LA FIN DU COURRIER EST CE QUI DÉCIDE DU CLIC, et elle ne faisait que décrire
    // l'application (« tout se commande en quelques touches, à prix fixe »). Quatre
    // retouches de l'éditeur : « clics » et non « touches » (on écrit à quelqu'un devant
    // son courrier, pas devant un téléphone), « prix fixe » retiré, une relance qui
    // s'adresse à la personne au lieu de vanter l'outil, et le rappel des notifications
    // — sans elles on ne sait pas qu'on vous a répondu, et la lettre qui ramène quelqu'un
    // ne sert à rien s'il repart sans savoir qu'on lui parle.
    + '<p>Vous vous êtes inscrit et nous sommes heureux de vous compter parmi nous&nbsp;!'
    + ' Mais vous ne profitez pas encore de l\'application&nbsp;? Un souci, une question&nbsp;?</p>'
    + '<p>Demandez vos premiers services dès maintenant, en quelques clics,'
    + ' ou n\'hésitez pas à nous contacter.</p>'
    + '<p><b>Pensez à activer les notifications</b> dans l\'application&nbsp;: c\'est ce qui vous'
    + ' prévient dès qu\'il se passe quelque chose, sans avoir à y penser.</p>'
    + '<p style="font-size:12px;color:#777;margin-top:22px">Vous recevez ce message parce que vous avez un compte Ti-Services. '
    + '<a href="' + lien + '" style="color:#777">Ne plus recevoir nos lettres d\'information</a>.</p>';
}
/* Qui reçoit, et pourquoi pas les autres. Un compte de TEST n'est pas une personne ; une
 * adresse vide ne mène nulle part ; `mailOn === false` est un refus, et un refus ne
 * s'use pas. Le rôle décide du public : un prestataire sait déjà quels métiers sont
 * ouverts, c'est lui qui les tient — on ne le lui apprend pas. */
function nlRetenu(u, audience) {
  if (!u) return false;
  if (u.test === true) return false;
  if (u.mailOn === false) return false;
  const mail = String(u.email || '').trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mail)) return false;
  const role = String(u.role || 'client');
  if (audience === 'clients') return role === 'client';
  if (audience === 'pros') return role !== 'client';
  return true;
}
exports.envoyerNewsletter = onCall({secrets: [SMTP_PASS]}, async (request) => {
  // LA PORTE DE L'ADMINISTRATEUR EST SON ADRESSE, ici comme aux quinze autres appels
  // réservés (purger un compte, rembourser, payer un prestataire) et comme dans
  // firestore.rules. Cette fonction exigeait EN PLUS email_verified : elle était donc la
  // seule porte plus stricte que celles qui touchent à l'argent, et c'est elle qui s'est
  // fermée au premier clic. Surtout, le drapeau ne pouvait pas tomber juste : l'application
  // n'appelle sendEmailVerification NULLE PART, donc aucune adresse n'est jamais confirmée
  // et la condition ne devenait jamais vraie. Un contrôle qu'aucun chemin ne peut
  // satisfaire n'est pas un contrôle, c'est un verrou. Durcir vraiment se décide pour les
  // seize portes ET les règles d'un coup, et demande d'abord un chemin de confirmation,
  // sinon on s'enferme dehors de sa propre console.
  const who = (request.auth && request.auth.token && request.auth.token.email) || '';
  if (!who || who.toLowerCase() !== ADMIN_EMAIL.toLowerCase()) {
    throw new HttpsError('permission-denied', 'Réservé à l\'administrateur.');
  }
  const db = getFirestore();
  const d = request.data || {};
  const sujet = _nlTexte(d.sujet, 120);
  const intro = _nlTexte(d.intro, 600);
  const services = (Array.isArray(d.services) ? d.services : []).map((x) => _nlTexte(x, 60)).filter(Boolean);
  const audience = (['clients', 'pros', 'tous'].indexOf(String(d.audience)) >= 0) ? String(d.audience) : 'clients';
  const mode = (['apercu', 'essai', 'envoi'].indexOf(String(d.mode)) >= 0) ? String(d.mode) : 'apercu';
  if (!sujet) throw new HttpsError('invalid-argument', 'Indiquez un objet.');
  const campagne = _nlTexte(d.campagne, 60) || ('nl-' + new Date().toISOString().slice(0, 10));

  // ESSAI : à l'administrateur seul, le message EXACT que les autres recevraient.
  // « J'ai fait "m'envoyer un essai" mais je n'ai rien reçu. » sendMail REND un booléen —
  // vrai quand le serveur d'envoi a pris le message, faux quand il a seulement été mis en
  // file (SMTP muet, secret absent, panne) — et cette branche le JETAIT : l'écran
  // annonçait « Essai envoyé » dans les deux cas. Un essai sert justement à savoir si
  // l'envoi marche ; celui qui ment sur ce point ne sert à rien. On rend donc le fait, et
  // l'ADRESSE avec, parce que c'est la deuxième question qu'on se pose en ne trouvant
  // rien : l'essai part au compte connecté, qui est la boîte générique de l'entreprise.
  if (mode === 'essai') {
    const lien = _nlLienDesinscription('essai', 'essai');
    const remis = await sendMail(db, who, {subject: sujet, html: nlCorpsHtml(intro, services, lien, ''), pro: false});
    return {mode: 'essai', envoyes: remis ? 1 : 0, destinataires: 1, a: who, remis: !!remis};
  }

  // On parcourt les comptes par paquets : tout charger en mémoire casse au-delà de
  // quelques milliers de fiches, et personne ne saurait pourquoi.
  let dernier = null, vus = 0, retenus = 0, envoyes = 0, deja = 0, echecs = 0;
  for (;;) {
    let q = db.collection('users').orderBy('__name__').limit(NL_LOT);
    if (dernier) q = q.startAfter(dernier);
    const snap = await q.get();
    if (snap.empty) break;
    dernier = snap.docs[snap.docs.length - 1];
    for (const doc of snap.docs) {
      vus++;
      const u = doc.data() || {};
      if (!nlRetenu(u, audience)) continue;
      retenus++;
      if (mode === 'apercu') continue;
      // RÉSERVER AVANT D'ENVOYER : un deuxième clic ne doit pas écrire deux fois.
      const trace = db.collection('newsletters').doc(campagne).collection('envois').doc(doc.id);
      try {
        await trace.create({at: FieldValue.serverTimestamp(), email: String(u.email || '').slice(0, 120)});
      } catch (_) { deja++; continue; }
      let token = String(u.mailToken || '');
      if (!token) {
        token = crypto.randomBytes(16).toString('hex');
        try { await doc.ref.set({mailToken: token}, {merge: true}); } catch (_) {}
      }
      const ok = await sendMail(db, String(u.email).trim(), {
        subject: sujet, pro: audience === 'pros',
        html: nlCorpsHtml(intro, services, _nlLienDesinscription(doc.id, token),
          String(u.name || '').split(' ')[0]),
      });
      if (ok) envoyes++; else echecs++;
    }
    if (snap.size < NL_LOT) break;
  }
  console.log('Newsletter ' + campagne + ' (' + mode + ', ' + audience + ') : '
    + vus + ' comptes vus, ' + retenus + ' retenus, ' + envoyes + ' envoyés, '
    + deja + ' déjà reçus, ' + echecs + ' échecs');
  return {mode: mode, campagne: campagne, vus: vus, destinataires: retenus,
    envoyes: envoyes, deja: deja, echecs: echecs};
});

/* LA DÉSINSCRIPTION MARCHE SANS COMPTE OUVERT. Un lien, un jeton, et c'est fait : exiger
 * une connexion pour cesser de recevoir du courrier reviendrait à ne pas offrir de
 * désinscription du tout. On répond une PAGE lisible, pas un code d'erreur — la personne
 * doit voir que c'est pris en compte. */
exports.desinscription = onRequest(async (req, res) => {
  const page = (titre, texte) => {
    res.set('Content-Type', 'text/html; charset=utf-8');
    res.status(200).send('<!doctype html><html lang="fr"><head><meta charset="utf-8">'
      + '<meta name="viewport" content="width=device-width,initial-scale=1"><title>' + escHtmlS(titre) + '</title>'
      + '<style>body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#FFF7F2;color:#241A22;'
      + 'display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:24px}'
      + 'div{max-width:420px;background:#fff;border-radius:18px;padding:26px;box-shadow:0 8px 30px rgba(0,0,0,.07)}'
      + 'h1{font-size:19px;margin:0 0 10px}p{font-size:14px;line-height:1.6;margin:8px 0;color:#555}</style></head>'
      + '<body><div><h1>' + escHtmlS(titre) + '</h1><p>' + texte + '</p></div></body></html>');
  };
  try {
    const uid = String((req.query && req.query.u) || '').slice(0, 128);
    const token = String((req.query && req.query.t) || '').slice(0, 128);
    if (!uid || !token) return page('Lien incomplet', 'Ce lien de désinscription est incomplet. Écrivez-nous à ' + escHtmlS(ADMIN_EMAIL) + ' et nous le ferons à la main.');
    const db = getFirestore();
    const ref = db.collection('users').doc(uid);
    const snap = await ref.get();
    const u = snap.exists ? (snap.data() || {}) : null;
    if (!u || String(u.mailToken || '') !== token) {
      return page('Lien non reconnu', 'Ce lien ne correspond à aucun compte. Écrivez-nous à ' + escHtmlS(ADMIN_EMAIL) + ' et nous vous retirons de la liste à la main.');
    }
    await ref.set({mailOn: false, mailOffAt: Date.now()}, {merge: true});
    console.log('Désinscription courrier uid=' + uid);
    return page('C\'est fait', 'Vous ne recevrez plus nos lettres d\'information.<br><br>'
      + 'Les messages liés à vos réservations (acceptation, paiement, annulation) continuent de vous parvenir&nbsp;: '
      + 'ils ne sont pas de la publicité, ils vous concernent directement.');
  } catch (e) {
    console.warn('desinscription', e);
    return page('Oups', 'Quelque chose n\'a pas fonctionné. Écrivez-nous à ' + escHtmlS(ADMIN_EMAIL) + ' et nous vous retirons de la liste à la main.');
  }
});

exports.resettlePending = onCall(async (request) => {
  const who = (request.auth && request.auth.token && request.auth.token.email) || '';
  if (!who || who.toLowerCase() !== ADMIN_EMAIL.toLowerCase()) {
    throw new HttpsError('permission-denied', 'Réservé à l\'administrateur.');
  }
  const db = getFirestore();
  const action = String((request.data && request.data.action) || 'list');
  const docs = (await db.collection('requests').where('status', '==', 'paid').get()).docs
    .filter((d) => { const r = d.data() || {}; return !r.commissionSettled && !!r.providerUid; });
  const pending = docs.map((d) => {
    const r = d.data() || {};
    return {
      reqId: d.id,
      clientName: String(r.clientName || ''), providerName: String(r.providerName || ''),
      serviceName: String(r.serviceName || r.service || ''),
      total: montantsDemande(r).gross,
      dateISO: String(r.dateISO || ''),
    };
  });
  if (action !== 'run') return {pending: pending};
  // UNE SEULE, OU TOUTES. Le lot n'est pas toujours homogène : une prestation d'essai
  // peut s'y trouver et n'a rien à faire dans la comptabilité. On peut donc désigner
  // précisément la demande à régler.
  const cible = String((request.data && request.data.reqId) || '').trim();
  const aRegler = cible ? docs.filter((d) => d.id === cible) : docs;
  if (cible && !aRegler.length) return {relances: 0, pending: pending, introuvable: true};
  let relances = 0;
  for (const d of aRegler) {
    try { await d.ref.update({resettleAt: FieldValue.serverTimestamp()}); relances++; } catch (e) { console.warn('resettlePending', d.id, e); }
  }
  console.log('resettlePending : ' + relances + ' règlement(s) relancé(s) par ' + who + (cible ? (' (ciblé ' + cible + ')') : ''));
  return {relances: relances, pending: pending};
});

/**
 * ledgerExclude : écarte de la comptabilité une prestation qui y figure à tort — un essai
 * réalisé avec une carte qui n'a jamais été réellement débitée, par exemple. Réservé à
 * l'administrateur.
 *
 * On n'EFFACE JAMAIS une écriture : le registre est immuable, et une ligne supprimée est
 * une piste d'audit perdue. On pose un indicateur `exclu` — la ligne reste consultable et
 * signalée comme telle, mais elle sort des totaux, de l'export comptable et du
 * justificatif de revenus. L'opération est réversible, et l'on garde qui l'a faite, quand
 * et pourquoi.
 */
/**
 * ledgerReconcile : rapproche le registre comptable de la RÉALITÉ MOLLIE. Pour chaque
 * écriture, on demande à Mollie l'état du paiement et on l'inscrit — état, montant
 * réellement capturé, frais, règlement. Réservé à l'administrateur.
 *
 * C'est ce rapprochement qui donne son sens aux comptes : une prestation n'entre au
 * chiffre d'affaires que si Mollie répond « paid ». Une empreinte simplement autorisée
 * (essai, mission jamais capturée) porte pourtant un identifiant de paiement — sans ce
 * relevé, elle passerait pour un encaissement.
 *
 * Le balayage quotidien fait la même chose ; ce bouton évite d'attendre le lendemain.
 */
exports.ledgerReconcile = onCall({secrets: ['MOLLIE_ACCESS_TOKEN']}, async (request) => {
  const who = (request.auth && request.auth.token && request.auth.token.email) || '';
  if (!who || who.toLowerCase() !== ADMIN_EMAIL.toLowerCase()) {
    throw new HttpsError('permission-denied', 'Réservé à l\'administrateur.');
  }
  if (!mollieApiConfigured()) return {simulated: true, releves: 0, encaissees: 0, autres: 0};
  const db = getFirestore();
  try {
    const led = await lireRegistre(db, 0, REGISTRE_ENCAISSABLE);
    let releves = 0; let echecs = 0;
    for (const d of led) {
      const e = d.data() || {};
      if (!e.molliePaymentId) continue;
      // Un paiement introuvable chez Mollie ne doit pas faire tomber tout le rapprochement.
      try { if (await recordMollieFee(db, d.id, e.molliePaymentId, e.commissionAmount)) releves++; else echecs++; } catch (_) { echecs++; }
    }
    try { await rattraperGrilleTravaillee(db); } catch (e) { console.warn('ledgerReconcile grilleTravaillee', e); }
    // On relit APRÈS écriture : on annonce un état vérifié, jamais un état supposé.
    let encaissees = 0; let autres = 0;
    (await lireRegistre(db, 0, REGISTRE_ENCAISSABLE)).forEach((d) => { const e = d.data() || {}; if (e.exclu) return; if (e.mollieEncaisse === true) encaissees++; else autres++; });
    console.log('ledgerReconcile : ' + releves + ' relevé(s), ' + echecs + ' sans réponse, ' + encaissees + ' encaissée(s), ' + autres + ' non encaissée(s), par ' + who);
    return {releves: releves, echecs: echecs, encaissees: encaissees, autres: autres};
  } catch (e) {
    // Plutôt qu'une « erreur interne » opaque : on remonte la cause, telle quelle.
    console.error('ledgerReconcile', e);
    return {erreur: String((e && e.message) || e).slice(0, 300)};
  }
});

/**
 * ledgerDelete : SUPPRIME une facture du registre comptable. Rare, mais nécessaire — une
 * écriture peut être erronée au point de ne pas devoir survivre (essai passé en réel,
 * doublon). Réservé à l'administrateur.
 *
 * La facture disparaît de la console, de la recherche, des relevés et des comptes. Une
 * copie intégrale est d'abord versée dans `ledgerSupprime` avec l'auteur, la date et le
 * motif : rien n'est reconstitué de mémoire si une question se pose plus tard, et cette
 * collection n'est lisible par aucun client. Le numéro de facture n'est PAS réattribué —
 * une numérotation ne se réutilise jamais, c'est ce qui la rend vérifiable.
 *
 * La demande est marquée pour que le rattrapage automatique ne la ressuscite pas.
 */
/**
 * reportContent : un utilisateur signale un contenu ou un comportement.
 *
 * Écrit côté SERVEUR et pas directement en base, pour trois raisons : l'auteur du
 * signalement est celui qui est authentifié (personne ne signale au nom d'un autre),
 * le texte est borné et échappé avant de partir par courriel, et Ti-Services est
 * prévenue immédiatement — un signalement qui dort trois jours dans une collection
 * que personne ne regarde ne vaut rien.
 *
 * Les motifs sont une liste fermée : « autre » reste possible, avec un texte libre.
 */
const REPORT_MOTIFS = {
  offensant: 'Propos ou contenu offensant',
  harcelement: 'Harcèlement ou intimidation',
  arnaque: 'Tentative d\'arnaque ou de paiement hors plateforme',
  usurpation: 'Usurpation d\'identité',
  inapproprie: 'Photo ou contenu inapproprié',
  autre: 'Autre',
};

exports.reportContent = onCall({secrets: [SMTP_PASS]}, async (request) => {
  const uid = (request.auth && request.auth.uid) || '';
  if (!uid) throw new HttpsError('unauthenticated', 'Connectez-vous pour signaler.');

  const d = request.data || {};
  const motif = String(d.motif || '').trim();
  if (!REPORT_MOTIFS[motif]) throw new HttpsError('invalid-argument', 'Motif de signalement inconnu.');
  const texte = String(d.texte || '').trim().slice(0, 1000);
  if (motif === 'autre' && texte.length < 3) {
    throw new HttpsError('invalid-argument', 'Décrivez le problème en quelques mots.');
  }
  const reqId = String(d.reqId || '').trim().slice(0, 128);
  const cibleUid = String(d.cibleUid || '').trim().slice(0, 128);
  const cibleNom = String(d.cibleNom || '').trim().slice(0, 80);

  const db = getFirestore();
  const auteurEmail = (request.auth.token && request.auth.token.email) || '';
  let auteurNom = '';
  try { auteurNom = String(((await db.collection('users').doc(uid).get()).data() || {}).name || ''); } catch (_) {}

  const ref = await db.collection('reports').add({
    auteurUid: uid,
    auteurEmail: auteurEmail,
    auteurNom: auteurNom.slice(0, 80),
    cibleUid: cibleUid,
    cibleNom: cibleNom,
    reqId: reqId,
    motif: motif,
    motifLabel: REPORT_MOTIFS[motif],
    texte: texte,
    statut: 'nouveau',
    createdAt: FieldValue.serverTimestamp(),
  });

  try {
    await sendMail(db, ADMIN_EMAIL, {
      subject: 'Ti-Services · Signalement, ' + REPORT_MOTIFS[motif],
      html: '<p><b>' + escHtmlS(auteurNom || auteurEmail || 'Un utilisateur') + '</b> signale ' +
            (cibleNom ? '<b>' + escHtmlS(cibleNom) + '</b>' : 'un contenu') + '.</p>' +
            '<p><b>Motif :</b> ' + escHtmlS(REPORT_MOTIFS[motif]) + '</p>' +
            (texte ? '<p><b>Description :</b><br>' + escHtmlS(texte).replace(/\n/g, '<br>') + '</p>' : '') +
            (reqId ? '<p><b>Prestation concernée :</b> ' + escHtmlS(reqId) + '</p>' : '') +
            '<p>Ouvrez la console admin, section <b>Signalements</b>, pour examiner et répondre. ' +
            'Un contenu manifestement illicite doit être retiré sans attendre.</p>',
    });
  } catch (e) { console.warn('report mail', (e && e.message) || e); }

  console.log('Signalement ' + ref.id + ', ' + motif + ', par ' + uid + (cibleUid ? ' contre ' + cibleUid : ''));
  return {ok: true, id: ref.id};
});

exports.ledgerDelete = onCall(async (request) => {
  const who = (request.auth && request.auth.token && request.auth.token.email) || '';
  if (!who || who.toLowerCase() !== ADMIN_EMAIL.toLowerCase()) {
    throw new HttpsError('permission-denied', 'Réservé à l\'administrateur.');
  }
  const reqId = String((request.data && request.data.reqId) || '').trim().slice(0, 128);
  if (!reqId) throw new HttpsError('invalid-argument', 'Prestation non désignée.');
  const motif = String((request.data && request.data.motif) || '').trim().slice(0, 200);
  const db = getFirestore();
  const ref = db.collection('ledger').doc(reqId);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError('not-found', 'Aucune facture pour cette prestation.');
  const avant = snap.data() || {};
  await db.collection('ledgerSupprime').doc(reqId).set(Object.assign({}, avant, {
    supprimePar: who,
    supprimeAt: FieldValue.serverTimestamp(),
    supprimeMotif: motif || 'supprimée depuis la console',
  }), {merge: true});
  await ref.delete();
  // `commissionSettled` reste vrai : sans cela le rattrapage quotidien la recréerait.
  try {
    await db.collection('requests').doc(reqId).set({
      comptaExclue: true, factureSupprimee: true, factureSupprimeeAt: FieldValue.serverTimestamp(),
    }, {merge: true});
  } catch (_) {}
  console.log('ledgerDelete ' + reqId + ' (facture ' + (avant.invNo || '—') + ') par ' + who + ', ' + (motif || 'sans motif'));
  return {ok: true, invNo: String(avant.invNo || '')};
});

exports.ledgerExclude = onCall(async (request) => {
  const who = (request.auth && request.auth.token && request.auth.token.email) || '';
  if (!who || who.toLowerCase() !== ADMIN_EMAIL.toLowerCase()) {
    throw new HttpsError('permission-denied', 'Réservé à l\'administrateur.');
  }
  const reqId = String((request.data && request.data.reqId) || '').trim().slice(0, 128);
  if (!reqId) throw new HttpsError('invalid-argument', 'Prestation non désignée.');
  const exclu = !!(request.data && request.data.exclu);
  const motif = String((request.data && request.data.motif) || '').trim().slice(0, 200);
  const db = getFirestore();
  const ref = db.collection('ledger').doc(reqId);
  /* UNE PRESTATION PEUT N'AVOIR AUCUNE ÉCRITURE ET POURTANT DEVOIR ÊTRE ÉCARTÉE.
   * La carte « Versements prestataires bloqués » part aussi de `molliePayout ==
   * 'unrouted'` sur la DEMANDE : une commande d'essai qui a échoué avant d'entrer au
   * registre n'y a donc pas de ligne, et le refus laissait la seule chose qu'on puisse
   * en faire — l'écarter — hors de portée. ON EXIGE QUE QUELQUE CHOSE EXISTE, pas que
   * ce soit l'écriture : sans cela on écrirait un drapeau sur un identifiant inventé. */
  /* « JAMAIS ABOUTI » NE S'APPLIQUE PAS À UNE MISSION RÉGLÉE PAR SON SECOND PAIEMENT :
   * l'empreinte a expiré, mais le client a payé. L'écarter sortait des comptes une
   * prestation encaissée (relevé le 20/11/2026). Un « essai » reste écartable : c'est
   * une décision, pas un constat. */
  if (exclu && /jamais abouti/i.test(motif)) {
    let sec = '';
    try { const rq = await db.collection('requests').doc(reqId).get(); if (rq.exists) sec = String((rq.data() || {}).complementStatus || ''); } catch (_) {}
    if (sec === 'paye') {
      throw new HttpsError('failed-precondition', 'Cette prestation a été réglée par son second paiement : elle ne s’écarte pas comme « jamais aboutie ».');
    }
  }
  const ledSnap = await ref.get();
  const dejaLed = ledSnap.exists;
  /* CE QUE MOLLIE A ENCAISSÉ NE S'ÉCARTE PAS « COMME UN ESSAI » (l'éditeur, 23/11/2026).
   * Trois missions payées, débloquées et virées à la main étaient sorties des comptes :
   * « C'était un essai, écarter » se tenait sur chaque ligne des versements bloqués,
   * juste au-dessus de « Je l'ai versé à la main ». Les boutons de constat (essai,
   * jamais abouti, commande de test) portent un MOTIF ; une écriture que Mollie dit
   * encaissée le contredit. Elle s'écarte encore, mais sans motif, depuis « Retrouver
   * une facture », là où l'on voit ce qu'on écarte. */
  if (exclu && motif && dejaLed && (ledSnap.data() || {}).mollieEncaisse === true) {
    throw new HttpsError('failed-precondition', 'Mollie a encaissé cette prestation : elle ne s’écarte pas comme un essai. Si c’est voulu, écartez-la depuis « Retrouver une facture ».');
  }
  const dejaReq = dejaLed ? true : (await db.collection('requests').doc(reqId).get()).exists;
  if (!dejaLed && !dejaReq) throw new HttpsError('not-found', 'Ni écriture ni demande pour cette prestation.');
  if (dejaLed) await ref.set({
    exclu: exclu,
    excluMotif: exclu ? (motif || 'prestation d\'essai, jamais réellement encaissée') : '',
    excluPar: exclu ? who : '',
    excluAt: exclu ? FieldValue.serverTimestamp() : null,
  }, {merge: true});
  /* LE DRAPEAU DE LA DEMANDE N'EST PLUS UNE COMMODITÉ : c'est lui que lit la carte des
   * versements bloqués, donc son échec se DIT au lieu d'être avalé — sans quoi la ligne
   * resterait à l'écran sans que personne sache pourquoi. */
  let surDemande = false;
  try { await db.collection('requests').doc(reqId).set({comptaExclue: exclu}, {merge: true}); surDemande = true; } catch (e) {
    console.warn('ledgerExclude : drapeau sur la demande ' + reqId, e);
  }
  if (!dejaLed && !surDemande) throw new HttpsError('internal', 'Rien n\'a pu être écrit.');
  console.log('ledgerExclude ' + reqId + ' → ' + (exclu ? 'écartée' : 'réintégrée') + ' par ' + who
    + ' (registre ' + (dejaLed ? 'oui' : 'non') + ', demande ' + (surDemande ? 'oui' : 'non') + ')');
  return {ok: true, exclu: exclu, registre: dejaLed, demande: surDemande};
});

/**
 * payoutRetry : DEMANDER À MOLLIE POURQUOI, plutôt que de le deviner. Un versement non
 * routé n'était signalé que par « routage refusé par Mollie » — une phrase qui n'apprend
 * rien et laisse chercher à l'aveugle. Ici on interroge Mollie sur le paiement, on relit
 * les routes déjà posées, on retente, et on renvoie SA réponse, mot pour mot.
 *
 * Trois choses que seul Mollie sait, et qu'aucune supposition ne remplace :
 *   • l'état réel du paiement (une empreinte jamais capturée n'est pas routable) ;
 *   • les routes DÉJÀ créées — le versement a pu partir sans que nous l'ayons noté ;
 *   • le motif exact du refus (dossier de l'artisan incomplet, paiement pas encore
 *     routable, fenêtre de routage dépassée…).
 *
 * `list` inventorie, `run` retente (une prestation désignée, ou toutes). Rien n'est
 * détruit : au pire la demande garde le motif du dernier refus. Réservé à l'administrateur.
 */
/* UNE PRESTATION ÉCARTÉE DES COMPTES N'A PLUS DE NET À VERSER.
 * « Dans les versements prestataire bloqué, il y a des paiements qui ont échoué pour des
 * raisons de test, je ne peux pas les supprimer. » Mesuré le 26/10/2026 : `payoutRetry`
 * ne consultait NI `exclu` NI `comptaExclue` — une commande d'essai déjà écartée du
 * registre restait donc dans « Versements prestataires bloqués », indéfiniment, à côté
 * de vrais versements dus. Les deux seules issues offertes étaient « Réessayer » (qui
 * échoue, c'est un essai) et « Je l'ai versé à la main » (qui NOTERAIT un virement qui
 * n'a jamais eu lieu). Il n'y avait pas de troisième porte.
 *
 * DEUX SOURCES, PARCE QUE L'EXCLUSION S'ÉCRIT EN DEUX TEMPS : `ledgerExclude` pose
 * `exclu` sur le registre, puis `comptaExclue` sur la demande dans un `try` qui AVALE
 * son erreur — une exclusion ancienne peut donc ne porter que la première. Et les
 * demandes trouvées par `molliePayout == 'unrouted'` n'ont pas toutes une écriture au
 * registre : lire une seule des deux laisserait un cas dehors.
 *
 * `=== true` ET RIEN D'AUTRE : une chaîne, un zéro, un objet ne valent pas une décision
 * d'administrateur — et écarter de l'argent réellement dû est la faute la plus chère ici,
 * puisqu'elle est SILENCIEUSE. */
/* LE SECOND PAIEMENT SANS ÉTAT (voir complement-sans-etat.js). On relit chez Mollie
   chaque complément dont le statut dit « payé » ou « en cours » mais dont l'état de
   versement n'a jamais été écrit, et l'on écrit ce que Mollie permet d'affirmer :
   « routed » si une route existe déjà, « unrouted » + net si le paiement est payé et
   qu'aucune route ne le porte. Appelé par la console (payoutRetry) ET par le balayage
   des 15 minutes : un état qui n'est écrit que lorsque l'administrateur ouvre une
   carte n'est pas un filet. Borné, ne lève jamais. */
async function ratisserComplementsSansEtat(db) {
  const bilan = {vus: 0, ecrits: 0};
  if (!mollieApiConfigured()) return bilan;
  const orgPlateforme = await molliePlatformOrgId();
  for (const st of CSE.SANS_ETAT_STATUTS) {
    let q;
    try { q = await db.collection('requests').where('complementStatus', '==', st).limit(50).get(); }
    catch (e) { console.warn('ratisserComplementsSansEtat', st, e); continue; }
    for (const d of q.docs) {
      const r = d.data() || {};
      if (r.complementPayout || !r.complementPaymentId) continue;
      bilan.vus++;
      const art = await ficheArtisan(db, r);
      let orgId = r.mollieOrgId || art.mollieOrgId || '';
      let statutMollie = null; let routes = null; let montantMollie = 0;
      try {
        const p = await mollieApi('/payments/' + encodeURIComponent(r.complementPaymentId));
        if (p.ok && p.data) {
          statutMollie = String(p.data.status || '');
          montantMollie = Number(p.data.amount && p.data.amount.value) || 0;
          if (statutMollie === 'paid') {
            const l = await mollieApi('/payments/' + encodeURIComponent(r.complementPaymentId) + '/routes');
            if (l.ok && l.data) {
              const arr = (l.data._embedded && l.data._embedded.routes) || l.data.routes || [];
              // Seules les routes VERS LE PRESTATAIRE valent « versé » : une route vers
              // notre propre organisation est une LIBÉRATION, sa part est encore chez nous.
              const rd = IRR.routesDecider(arr, orgId, orgPlateforme);
              routes = rd ? rd.versees : (Array.isArray(arr) ? arr.length : 0);
            }
          }
        }
      } catch (e) { console.warn('ratisserComplementsSansEtat mollie', d.id, e); }
      const montant = round2(Number(r.complementAmount) || montantMollie || 0);
      const dec = CSE.complementSansEtatDecider({
        complementPayout: r.complementPayout, complementPaymentId: r.complementPaymentId,
        statutMollie: statutMollie, routes: routes, complementNet: r.complementNet,
        montant: montant, commission: commissionDuComplement(r, montant),
      });
      if (!dec.ecrire) continue;
      const patch = {complementPayout: dec.etat, complementPayoutIssue: dec.etat === 'unrouted' ? (orgId ? 'route_failed' : 'no_org') : '', complementPayoutMotif: ''};
      if (dec.etat === 'unrouted') patch.complementNet = dec.net;
      // Le webhook n'est pas passé : le statut de paiement se corrige avec l'état.
      if (r.complementStatus !== 'paye') { patch.complementStatus = 'paye'; patch.complementPaidAt = Date.now(); }
      try { await d.ref.set(patch, {merge: true}); } catch (e) { console.warn('ratisserComplementsSansEtat écriture', d.id, e); continue; }
      try { await db.collection('ledger').doc(d.id).set({complementPayout: dec.etat, complementNet: dec.net != null ? dec.net : (r.complementNet != null ? r.complementNet : null)}, {merge: true}); } catch (_) {}
      if (dec.etat === 'unrouted' && r.providerUid) { try { await majNetMisDeCote(db, r.providerUid); } catch (_) {} }
      bilan.ecrits++;
      console.warn('Complément sans état reqId=' + d.id + ' : ' + dec.etat + (dec.net != null ? (' ' + dec.net + ' €') : '') + ' (relu chez Mollie)');
    }
  }
  return bilan;
}
function versementEcarte(r, reg) {
  return (r && r.comptaExclue === true) || (reg && reg.exclu === true) || false;
}
exports.payoutRetry = onCall({secrets: ['MOLLIE_ACCESS_TOKEN']}, async (request) => {
  const who = (request.auth && request.auth.token && request.auth.token.email) || '';
  if (!who || who.toLowerCase() !== ADMIN_EMAIL.toLowerCase()) {
    throw new HttpsError('permission-denied', 'Réservé à l\'administrateur.');
  }
  const db = getFirestore();
  const relance = String((request.data && request.data.action) || 'list') === 'run';
  const cible = String((request.data && request.data.reqId) || '').trim().slice(0, 128);
  const bloques = [];
  /* CE QU'ON ÉCARTE SE COMPTE ET SE DIT : une liste qui rétrécit sans un mot se lit
     comme une liste qui a perdu quelque chose.
     DÉCLARÉ DEVANT LE `try`, comme `bloques`, ET POUR LA MÊME RAISON : le `return` final
     est APRÈS le `catch`. À l'intérieur, il passait `node -c` et levait un
     ReferenceError À L'EXÉCUTION — l'écran de l'administrateur affichait « incident
     technique de notre côté » au lieu de ses versements bloqués. Relevé en production
     le 26/10/2026, sur le lot qui venait de le poser. */
  let ecartees = 0;
  let sansObjet = 0;   // empreintes expirées, prestation réglée par le second paiement
  let rembourses = 0;  // commandes rendues en totalité comme « non faites » : rien à verser
  // Les prestataires dont une ligne a été lue : leur somme sur la fiche se remet
  // d'aplomb à la fin (un refus devenu définitif quitte « mis de côté »).
  const aRecalculer = new Set();
  try {
    // L'organisation de la plateforme : une route vers ELLE n'est pas un versement au
    // prestataire, c'est une LIBÉRATION (payoutLiberer). Les compter ensemble ferait
    // croire au prestataire payé, et le rattrapage le marquerait « routed ».
    const orgPlateforme = await molliePlatformOrgId();
    // DEUX FAÇONS DE NE PAS ÊTRE VERSÉ, ET UNE SEULE ÉTAIT CHERCHÉE.
    //   • `unrouted` : le partage a été tenté et refusé — on connaît le motif.
    //   • AUCUN état : le partage n'a jamais été tenté, le champ n'a jamais été écrit.
    // La console n'interrogeait que le premier cas. Les secondes étaient invisibles :
    // absentes des « versements bloqués », donc réputées versées, alors que le
    // prestataire n'avait rien reçu et qu'aucune route n'existait chez Mollie. Le
    // bandeau vert « tous les prestataires ont reçu leur net » s'affichait pendant que
    // de l'argent était dû. On ratisse donc aussi les prestations réglées sans état.
    const aTraiter = new Map();
    const q = await db.collection('requests').where('molliePayout', '==', 'unrouted').get();
    q.docs.forEach((d) => aTraiter.set(d.id, d));
    // LE NET DÛ N'EST PAS SUR LA DEMANDE. Il n'y est inscrit QUE lorsqu'un routage a été
    // tenté et refusé : quand le partage n'a jamais été lancé, la demande ne porte ni
    // état ni net, et la chercher là ne donne rien — c'est ce qui laissait ces deux
    // prestations invisibles. Le REGISTRE, lui, connaît le net de chaque prestation
    // réglée, et c'est déjà lui que compte le justificatif comptable. On part donc de la
    // même source que l'écran qui signalait l'anomalie : les deux ne peuvent plus se
    // contredire, puisqu'ils lisent la même chose.
    const duRegistre = new Map();
    const orphelins = [];
    let vus = 0;
    try {
      // Pas de filtre sur `type` : une écriture dont le frais Mollie a été enregistré
      // avant le règlement existe sans ce champ, et la filtrer la ferait disparaître —
      // exactement le genre d'angle mort qu'on est en train de corriger.
      const led = await db.collection('ledger').get();
      for (const e of led.docs) {
        const x = e.data() || {};
        // ON N'ÉCARTE QUE CE QUI EST RÉELLEMENT RÉGLÉ. Écarter dès qu'un état existe
        // laissait passer les écritures marquées « unrouted » dont la DEMANDE a été
        // supprimée : la requête sur les demandes ne les trouve plus, et cette
        // seconde passe les ignorait aussi. De l'argent dû, invisible des deux côtés.
        if (x.molliePayout === 'routed' || x.molliePayout === 'manuel' || x.molliePayout === 'sans-objet') continue;
        if (versementEcarte(null, x)) { ecartees++; continue; }         // essai écarté des comptes
        if (!(round2(Number(x.netAmount) || 0) > 0.009)) continue;     // rien n'est dû
        vus++;
        duRegistre.set(e.id, x);
        if (!aTraiter.has(e.id)) {
          let dd = null;
          try { dd = await db.collection('requests').doc(e.id).get(); } catch (_) {}
          // LA DEMANDE PEUT AVOIR DISPARU (essai supprimé, ménage) — le registre, lui,
          // ne s'efface jamais. Sans ce repli, l'écriture était silencieusement ignorée
          // et l'argent dû redevenait invisible : la panne qu'on répare ici.
          if (dd && dd.exists) aTraiter.set(e.id, dd); else orphelins.push({id: e.id, x: x});
        }
      }
    } catch (e) { console.warn('payoutRetry : lecture du registre', e); }
    console.log('payoutRetry : ' + vus + ' écriture(s) sans état au registre, dont ' + orphelins.length + ' sans demande associée');
    for (const d of aTraiter.values()) {
      if (cible && d.id !== cible) continue;
      const r = d.data() || {};
      const reg = duRegistre.get(d.id) || null;
      /* ON LE FILTRE ICI AUSSI : une demande trouvée par `molliePayout == 'unrouted'`
         n'a pas forcément d'écriture au registre, donc la boucle ci-dessus ne l'a pas
         vue passer. */
      if (versementEcarte(r, reg)) { if (!cible) ecartees++; continue; }
      // REMBOURSÉE EN TOTALITÉ COMME « NON FAITE » : plus rien à verser (même règle que
      // refundOrder, pour les remboursements faits avant elle).
      if (Array.isArray(r.refunds) && r.refunds.length
        && IRR.rembourseeNonFaite(r.refunds, await montantDeLaCommande(db, d.id, r))) {
        try { await d.ref.set({molliePayout: 'sans-objet'}, {merge: true}); } catch (e) { console.warn('payoutRetry remboursée demande', d.id, e); }
        try { await db.collection('ledger').doc(d.id).set({molliePayout: 'sans-objet'}, {merge: true}); } catch (e) { console.warn('payoutRetry remboursée registre', d.id, e); }
        if (r.providerUid) aRecalculer.add(r.providerUid);
        rembourses++;
        continue;
      }
      const net = round2(Number(r.molliePayoutNet) || (reg ? Number(reg.netAmount) : 0) || 0);
      if (r.providerUid) aRecalculer.add(r.providerUid);
      const art = await ficheArtisan(db, r);
      let orgId = r.mollieOrgId || art.mollieOrgId || '';
      const ligne = {
        reqId: d.id, serviceName: String(r.serviceName || (reg && reg.serviceName) || r.service || 'Prestation'),
        datePresta: MF.datePrestationISO({doneProAtMs: msDeTs(r.doneProAt), dateISO: r.dateISO}),
        providerName: String(r.providerName || (reg && reg.providerName) || ''), clientName: String(r.clientName || (reg && reg.clientName) || ''),
        net: net, invNo: String(r.saleInvoiceNo || (reg && reg.invNo) || ''), org: orgId ? 'oui' : 'non',
        motif: String(r.molliePayoutMotif || ''), etat: '', routes: -1, verse: false,
        // `false` = le partage n'a JAMAIS été tenté (aucun état enregistré). La console
        // doit le dire autrement qu'un refus : il n'y a pas de motif à afficher.
        tente: !!r.molliePayout,
        lecture: '', liensRoutes: null,
        // Le refus que Mollie dit DÉFINITIF (compte relié après le paiement) : ni la
        // console ni le rattrapage ne le retentent, et l'écran cite la règle de Mollie.
        issue: String(r.molliePayoutIssue || ''),
        definitif: !IRR.jambeRetentable({issue: r.molliePayoutIssue, motif: r.molliePayoutMotif}),
        libere: !!r.molliePayoutLibere, montantLibere: round2(Number(r.molliePayoutLibereMontant) || 0),
        iban: String(art.iban || ''), ibanTitulaire: String(art.ibanTitulaire || ''),
      };
      if (mollieApiConfigured() && r.molliePaymentId) {
        // L'état RÉEL du paiement : une empreinte autorisée mais jamais capturée n'a
        // rien à router, et le dire évite de chercher du côté de l'artisan.
        try {
          const p = await mollieApi('/payments/' + encodeURIComponent(r.molliePaymentId));
          ligne.etat = (p.ok && p.data) ? String(p.data.status || '') : ('introuvable (HTTP ' + (p.status || '?') + ')');
          /* EMPREINTE NON DÉBITÉE, MAIS PRESTATION PAYÉE PAR LE SECOND PAIEMENT : ce n'est
             pas « jamais abouti ». La console ne doit ni le dire, ni proposer de retirer
             la mission des comptes (relevé le 20/11/2026). */
          ligne.parLeSecond = !!(p.ok && p.data) && ligne.etat !== 'paid' && String(r.complementStatus || '') === 'paye';
          // Mollie annonce lui-même les sous-ressources d'un paiement. Si `routes` n'y
          // figure pas, le partage n'existe PAS pour ce compte — la cause n'est pas le
          // dossier du prestataire, et il est inutile de le chercher de ce côté.
          if (p.ok && p.data && p.data._links) ligne.liensRoutes = !!p.data._links.routes;
        } catch (_) {}
        /* RIEN À VERSER SUR CETTE JAMBE (IRR.jambeSansObjet) : on ne tente aucun partage
           sur un paiement qui n'a jamais débité, et on l'ÉCRIT des deux côtés — demande et
           registre — pour que le bandeau de dette et cette liste lisent la même chose. */
        if (IRR.jambeSansObjet({statutMollie: ligne.etat, complementStatus: r.complementStatus})) {
          try { await d.ref.update({molliePayout: 'sans-objet', molliePayoutIssue: '', molliePayoutMotif: ''}); } catch (e) { console.warn('payoutRetry sans-objet demande', d.id, e); }
          try { await db.collection('ledger').doc(d.id).set({molliePayout: 'sans-objet'}, {merge: true}); } catch (e) { console.warn('payoutRetry sans-objet registre', d.id, e); }
          console.log('payoutRetry ' + d.id + ' : empreinte ' + ligne.etat + ', réglée par le second paiement, rien à verser sur cette jambe');
          sansObjet++;
          continue;
        }
        // Les routes DÉJÀ posées. Si Mollie en a une, le versement est parti et c'est
        // NOTRE fiche qui est en retard — on la corrige au lieu de re-router en double.
        // On garde AUSSI la réponse en clair quand la lecture échoue : lire et écrire
        // passent par la même adresse, donc un échec en LECTURE distingue une adresse
        // que Mollie ne reconnaît pas d'un refus portant sur ce versement précis.
        try {
          const l = await mollieApi('/payments/' + encodeURIComponent(r.molliePaymentId) + '/routes');
          if (l.ok && l.data) {
            const arr = (l.data._embedded && l.data._embedded.routes) || l.data.routes || [];
            const rd = IRR.routesDecider(arr, orgId, orgPlateforme);
            ligne.routes = rd ? rd.versees : 0;
            if (rd && rd.liberees > 0) { ligne.libere = true; ligne.montantLibere = rd.montantLibere; }
            if (ligne.routes > 0) {
              ligne.verse = true;
              ligne.motif = 'déjà versé, Mollie a bien la route, notre fiche était en retard';
              try { await d.ref.update({molliePayout: 'routed', molliePayoutIssue: '', molliePayoutMotif: ''}); } catch (_) {}
              try { await db.collection('ledger').doc(d.id).set({molliePayout: 'routed'}, {merge: true}); } catch (_) {}
            }
          } else {
            ligne.lecture = 'HTTP ' + (l.status || '?')
              + ((l.data && (l.data.detail || l.data.title)) ? (', ' + String(l.data.detail || l.data.title).slice(0, 160)) : '');
          }
        } catch (_) {}
      }
      if (relance && !ligne.verse && (ligne.definitif || ligne.libere)) {
        ligne.motif = ligne.libere ? 'paiement libéré sur le solde Ti-Services : sa part se vire à la main'
          : IRR.REGLE_MOLLIE;
      } else if (relance && !ligne.verse) {
        if (r.molliePaymentId && orgId && net > 0) {
          let ok = false;
          try {
            ok = await mollieRouteNet(r.molliePaymentId, orgId, net, 'Ti-Services · '
              + (r.serviceName || r.service || 'prestation') + (r.saleInvoiceNo ? (' · ' + r.saleInvoiceNo) : ''));
          } catch (e) { console.warn('payoutRetry', d.id, e); }
          ligne.verse = ok;
          ligne.motif = ok ? '' : (routeMotif() || 'refus sans explication de Mollie');
          if (!ok) { ligne.issue = issueDuRefus(orgId); ligne.definitif = ligne.issue === IRR.ISSUE_LIAISON; }
          try {
            await d.ref.update(ok ? {molliePayout: 'routed', molliePayoutIssue: '', molliePayoutMotif: ''}
              : {molliePayoutMotif: ligne.motif, molliePayoutIssue: issueDuRefus(orgId)});
            await db.collection('ledger').doc(d.id).set({molliePayout: ok ? 'routed' : 'unrouted'}, {merge: true});
          } catch (_) {}
        } else {
          ligne.motif = !r.molliePaymentId ? 'aucun paiement Mollie sur cette prestation'
            : !orgId ? 'aucun compte Mollie connecté pour ce prestataire'
              : 'net à verser inconnu, régularisation à la main';
        }
      }
      bloques.push(ligne);
    }
    // LES SUPPLÉMENTS BLOQUÉS AUSSI. Pourboire, heures en plus, coup de pouce :
    // encaissés sur un SECOND paiement, leur versement a son propre état
    // (complementPayout) — et cet écran ne les cherchait pas. Un pourboire prélevé au
    // client mais refusé au routage restait invisible : ni listé, ni retenté, sans le
    // moindre motif. On les inventorie et on les retente exactement comme le net de la
    // mission, identifiés par « c~ » devant la demande (deux lignes possibles pour une
    // même prestation : son net ET son supplément).
    try {
      // D'abord ce que le webhook n'a jamais écrit, sinon la requête ci-dessous ne le voit pas.
      try { await ratisserComplementsSansEtat(db); } catch (e) { console.warn('payoutRetry ratissage compléments', e); }
      const qc = await db.collection('requests').where('complementPayout', '==', 'unrouted').get();
      for (const d of qc.docs) {
        const cle = 'c~' + d.id;
        if (cible && cible !== cle) continue;
        const r = d.data() || {};
        if (Array.isArray(r.refunds) && r.refunds.length
          && IRR.rembourseeNonFaite(r.refunds, await montantDeLaCommande(db, d.id, r))) {
          try { await d.ref.set({complementPayout: 'sans-objet'}, {merge: true}); } catch (e) { console.warn('payoutRetry remboursée complément', d.id, e); }
          try { await db.collection('ledger').doc(d.id).set({complementPayout: 'sans-objet'}, {merge: true}); } catch (_) {}
          if (r.providerUid) aRecalculer.add(r.providerUid);
          rembourses++;
          continue;
        }
        const montant = round2(Number(r.complementAmount) || 0);
        const net = (r.complementNet != null) ? round2(Number(r.complementNet) || 0)
          : round2(Math.max(0, montant - commissionDuComplement(r, montant)));
        if (r.providerUid) aRecalculer.add(r.providerUid);
        const art = await ficheArtisan(db, r);
        let orgId = r.mollieOrgId || art.mollieOrgId || '';
        const ligne = {
          reqId: cle, genre: 'supplement',
          serviceName: libelleVersementComplement(r),
          datePresta: MF.datePrestationISO({doneProAtMs: msDeTs(r.doneProAt), dateISO: r.dateISO}),
          providerName: String(r.providerName || ''), clientName: String(r.clientName || ''),
          net: net, invNo: String(r.saleInvoiceNo || ''), org: orgId ? 'oui' : 'non',
          motif: String(r.complementPayoutMotif || ''), etat: '', routes: -1, verse: false,
          tente: !!r.complementPayout, lecture: '', liensRoutes: null,
          issue: String(r.complementPayoutIssue || ''),
          definitif: !IRR.jambeRetentable({issue: r.complementPayoutIssue, motif: r.complementPayoutMotif}),
          libere: !!r.complementPayoutLibere, montantLibere: round2(Number(r.complementPayoutLibereMontant) || 0),
          iban: String(art.iban || ''), ibanTitulaire: String(art.ibanTitulaire || ''),
        };
        if (mollieApiConfigured() && r.complementPaymentId) {
          try {
            const p = await mollieApi('/payments/' + encodeURIComponent(r.complementPaymentId));
            ligne.etat = (p.ok && p.data) ? String(p.data.status || '') : ('introuvable (HTTP ' + (p.status || '?') + ')');
            if (p.ok && p.data && p.data._links) ligne.liensRoutes = !!p.data._links.routes;
          } catch (_) {}
          // Une route déjà posée chez Mollie = le versement est parti, c'est notre fiche
          // qui est en retard — on la corrige au lieu de re-router en double.
          try {
            const l = await mollieApi('/payments/' + encodeURIComponent(r.complementPaymentId) + '/routes');
            if (l.ok && l.data) {
              const arr = (l.data._embedded && l.data._embedded.routes) || l.data.routes || [];
              const rd = IRR.routesDecider(arr, orgId, orgPlateforme);
              ligne.routes = rd ? rd.versees : 0;
              if (rd && rd.liberees > 0) { ligne.libere = true; ligne.montantLibere = rd.montantLibere; }
              if (ligne.routes > 0) {
                ligne.verse = true;
                ligne.motif = 'déjà versé, Mollie a bien la route, notre fiche était en retard';
                try { await d.ref.update({complementPayout: 'routed', complementPayoutIssue: '', complementPayoutMotif: ''}); } catch (_) {}
                try { await db.collection('ledger').doc(d.id).set({complementPayout: 'routed'}, {merge: true}); } catch (_) {}
              }
            } else {
              ligne.lecture = 'HTTP ' + (l.status || '?')
                + ((l.data && (l.data.detail || l.data.title)) ? (', ' + String(l.data.detail || l.data.title).slice(0, 160)) : '');
            }
          } catch (_) {}
        }
        if (relance && !ligne.verse && (ligne.definitif || ligne.libere)) {
          ligne.motif = ligne.libere ? 'paiement libéré sur le solde Ti-Services : sa part se vire à la main'
            : IRR.REGLE_MOLLIE;
        } else if (relance && !ligne.verse) {
          if (r.complementPaymentId && orgId && net > 0) {
            let ok = false;
            try {
              ok = await mollieRouteNet(r.complementPaymentId, orgId, net,
                'Ti-Services · supplément · ' + (r.serviceName || r.service || 'prestation'));
            } catch (e) { console.warn('payoutRetry supplément', d.id, e); }
            ligne.verse = ok;
            ligne.motif = ok ? '' : (routeMotif() || 'refus sans explication de Mollie');
            if (!ok) { ligne.issue = issueDuRefus(orgId); ligne.definitif = ligne.issue === IRR.ISSUE_LIAISON; }
            try {
              await d.ref.update(ok ? {complementPayout: 'routed', complementPayoutIssue: '', complementPayoutMotif: ''}
                : {complementPayoutMotif: ligne.motif, complementPayoutIssue: issueDuRefus(orgId)});
              await db.collection('ledger').doc(d.id).set({complementPayout: ok ? 'routed' : 'unrouted'}, {merge: true});
            } catch (_) {}
          } else {
            ligne.motif = !r.complementPaymentId ? 'aucun paiement Mollie sur ce supplément'
              : !orgId ? 'aucun compte Mollie connecté pour ce prestataire'
                : 'net à verser nul, rien à router';
          }
        }
        bloques.push(ligne);
      }
    } catch (e) { console.warn('payoutRetry suppléments', e); }
    // Écritures dont la DEMANDE a disparu : elles doivent quand même se voir, sinon on
    // recrée exactement le trou qu'on répare. Rien à réessayer automatiquement — sans
    // demande, il n'y a plus d'identifiant de paiement à router : c'est un virement à la
    // main, puis « Je l'ai versé à la main ».
    for (const o of orphelins) {
      if (cible && o.id !== cible) continue;
      bloques.push({
        reqId: o.id, serviceName: String(o.x.serviceName || o.x.service || 'Prestation'),
        providerName: String(o.x.providerName || ''), clientName: String(o.x.clientName || ''),
        net: round2(Number(o.x.netAmount) || 0), invNo: String(o.x.invNo || ''), org: 'non',
        motif: 'La demande n\'existe plus (essai supprimé ou ménage) : le registre garde la trace du net dû, mais il n\'y a plus de paiement à partager. Virement à la main.',
        etat: 'demande absente', routes: -1, verse: false, lecture: '', liensRoutes: null, tente: false, sansDemande: true,
      });
    }
  } catch (e) {
    console.error('payoutRetry', e);
    return {erreur: String((e && e.message) || e).slice(0, 300)};
  }
  for (const uid of aRecalculer) { try { await majNetMisDeCote(db, uid); } catch (_) {} }
  const verses = bloques.filter((b) => b.verse).length;
  console.log('payoutRetry (' + (relance ? 'relance' : 'inventaire') + ') : ' + bloques.length
    + ' versement(s) bloqué(s), ' + verses + ' réglé(s), par ' + who);
  return {bloques: bloques, verses: verses, ecartees: ecartees, sansObjet: sansObjet, rembourses: rembourses};
});

/**
 * payoutManual : ACTER UN VERSEMENT FAIT À LA MAIN. Quand Mollie ne peut pas partager le
 * paiement, la totalité finit par être virée sur le compte bancaire de Ti-Services — la
 * part du prestataire comprise. Elle ne lui est pas due un peu moins pour autant : elle
 * est simplement passée par nous. Il faut alors la lui virer, et pouvoir le dire ici.
 *
 * Ce n'est PAS une exclusion comptable : la prestation, la commission et la facture
 * restent exactement ce qu'elles étaient. On note seulement que le net a été réglé
 * autrement — avec qui l'a fait, quand, et la référence du virement. Sans cette trace,
 * la console réclamerait indéfiniment un versement déjà payé, et rien ne prouverait
 * qu'il l'a été. Réservé à l'administrateur.
 */
/* LA PART D'ARRHES D'UN MÉTIER, LUE PAR LE SERVEUR. Même table que la console
 * (`settings/catalog`.`arrhes`), mêmes bornes, même défaut : 50 %. Un catalogue
 * illisible ou une valeur hors bornes retombe sur le défaut plutôt que d'appliquer un
 * nombre abîmé à une vraie carte bancaire. */
/* LES RÉGLAGES DU CATALOGUE, LUS PAR LE SERVEUR — même document que la console
 * (`settings/catalog`), une seule lecture pour les deux questions qu'on lui pose :
 * quels métiers ouvrent les catalogues propres (`metier`), et quelles sont les lignes
 * de la grille quand l'administrateur les a réglées (`catalog`).
 *
 * UN DOCUMENT ILLISIBLE NE BLOQUE RIEN : on rend des tables vides, donc « aucun métier
 * n'ouvre » et « on ne connaît pas la grille ». Le premier referme la possibilité, ce
 * qui est le côté sûr ; le second fait retomber la vérification de prix sur ce qu'elle
 * faisait hier. Dans les deux cas une commande légitime passe — refuser à tort coûte un
 * client qui paie, et c'est la prudence inverse de celle de la diffusion. */
async function reglagesCatalogueServeur(db) {
  try {
    const snap = await db.collection('settings').doc('catalog').get();
    const d = (snap && snap.exists) ? (snap.data() || {}) : {};
    return {
      metier: (d.metier && typeof d.metier === 'object') ? d.metier : {},
      catalog: (d.catalog && typeof d.catalog === 'object') ? d.catalog : {},
    };
  } catch (e) { console.warn('reglagesCatalogueServeur', e); }
  return {metier: {}, catalog: {}};
}

const ARRHES_PCT_DEFAUT = 50;
async function arrhesPctServeur(db, svcId) {
  try {
    const snap = await db.collection('settings').doc('catalog').get();
    const d = (snap && snap.exists) ? (snap.data() || {}) : {};
    const a = ((d.arrhes && typeof d.arrhes === 'object') ? d.arrhes : {})[String(svcId || '')] || {};
    const n = Math.round(Number(a.pct));
    if (isFinite(n) && n >= 0 && n <= 100) return n;
  } catch (e) { console.warn('arrhesPctServeur', e); }
  return ARRHES_PCT_DEFAUT;
}

/**
 * refundOrder : RENDRE L'ARGENT. L'application savait encaisser, capturer, verser — jamais
 * rendre. Aucune fonction de remboursement n'existait, ni serveur ni console : le seul
 * recours était le tableau de bord Mollie, hors de toute comptabilité. Sur un essai à 2 €
 * ça ne se voit pas ; face à un client mécontent, c'est une crise.
 *
 * LE MOTIF DÉCIDE DU SORT DE LA PART DU PRESTATAIRE, parce que les deux situations n'ont
 * rien à voir :
 *   • « prestation non faite » → il n'a rien à percevoir : on récupère sa part via le
 *     mécanisme de Mollie (reverseRouting sur un remboursement total, routingReversals
 *     sur un partiel), qui ramène la somme vers le solde de la plateforme ;
 *   • « geste commercial » → la prestation a bien eu lieu, il garde ce qu'il a gagné :
 *     le remboursement sort de la poche de Ti-Services, sans toucher à sa part.
 *
 * Jamais plus que ce qui a été réellement encaissé, remboursements précédents déduits.
 * Et si Mollie refuse, on garde SA raison mot pour mot : « refus » n'apprend rien.
 */
/* LE MONTANT DE LA COMMANDE, tel que le registre l'a figé au règlement (ce que le client
   a payé). Sans écriture au registre, on ne conclut rien : 0. */
async function montantDeLaCommande(db, reqId, r) {
  try {
    const lg = await db.collection('ledger').doc(String(reqId)).get();
    if (lg.exists) { const x = lg.data() || {}; return round2(Number(x.grossTotal) || Number(x.base) || 0); }
  } catch (_) {}
  return 0;
}
exports.refundOrder = onCall({secrets: ['MOLLIE_ACCESS_TOKEN']}, async (request) => {
  const who = (request.auth && request.auth.token && request.auth.token.email) || '';
  if (!who || who.toLowerCase() !== ADMIN_EMAIL.toLowerCase()) {
    throw new HttpsError('permission-denied', 'Réservé à l\'administrateur.');
  }
  if (!mollieApiConfigured()) throw new HttpsError('failed-precondition', 'Mollie n\'est pas configuré sur cet environnement.');

  const reqId = String((request.data && request.data.reqId) || '').trim().slice(0, 128);
  if (!reqId) throw new HttpsError('invalid-argument', 'Prestation manquante.');
  const motif = (String((request.data && request.data.motif) || '') === 'non_faite') ? 'non_faite' : 'geste';
  const note = String((request.data && request.data.note) || '').trim().slice(0, 200);

  const db = getFirestore();
  const ref = db.collection('requests').doc(reqId);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError('not-found', 'Prestation introuvable.');
  const r = snap.data() || {};
  /* ══ LE PAIEMENT QUI PORTE L'ARGENT, PAS FORCÉMENT L'EMPREINTE ════════════════════
   * Une commande couverte par le MANDAT (le client a enregistré sa carte à la commande,
   * cf. `commandeCouverture`) n'a aucune empreinte : la somme a été prélevée hors session
   * et vit sur le paiement de complément. Cette fonction ne connaissait que l'empreinte
   * et refusait donc de rembourser une prestation pourtant bel et bien encaissée —
   * l'administrateur n'avait plus que le tableau de bord Mollie, hors de toute trace.
   *
   * La route du prestataire se reprend sur le MÊME paiement, donc le drapeau de
   * versement suit : `molliePayout` pour l'empreinte, `complementPayout` pour l'autre. */
  if (!r.molliePaymentId && !r.complementPaymentId) {
    throw new HttpsError('failed-precondition', 'Aucun paiement encaissé sur cette prestation : rien n\'a été prélevé au client.');
  }

  // CE QUI A ÉTÉ ENCAISSÉ, PAS CE QUI A ÉTÉ FACTURÉ. Une empreinte autorisée mais jamais
  // capturée n'a rien prélevé : il n'y a rien à rendre, et le prétendre créerait une
  // dette imaginaire. On lit l'état réel chez Mollie plutôt que de faire confiance à
  // notre propre fiche, qui a déjà eu tort.
  // ET ON LIT LES DEUX PAIEMENTS (IRR.paiementARembourser) : sur une commande reprise ou à
  // l'empreinte expirée, c'est le second qui porte l'argent (l'éditeur, 30/11/2026).
  let choix = null;
  try {
    const lire = async (id) => {
      if (!id) return {id: '', statut: ''};
      const q = await mollieApi('/payments/' + encodeURIComponent(id), 'GET');
      return {id: id, statut: (q.ok && q.data) ? String(q.data.status || '') : ''};
    };
    const a = await lire(String(r.molliePaymentId || ''));
    const b = (a.statut === 'paid') ? {id: '', statut: ''} : await lire(String(r.complementPaymentId || ''));
    choix = IRR.paiementARembourser(a, b);
  } catch (_) {
    throw new HttpsError('unavailable', 'Mollie injoignable, réessayez dans un instant.');
  }
  const payId = choix ? choix.id : '';
  const champPayout = choix ? choix.champ : 'molliePayout';
  let encaisse = 0; let orgId = String(r.mollieOrgId || '');
  try {
    const p = await mollieApi('/payments/' + encodeURIComponent(payId), 'GET');
    if (!p.ok || !p.data) throw new HttpsError('failed-precondition', 'Mollie ne retrouve pas ce paiement (HTTP ' + (p.status || '?') + ').');
    if (String(p.data.status || '') !== 'paid') {
      throw new HttpsError('failed-precondition', 'Ce paiement n\'a pas été encaissé (état Mollie : ' + String(p.data.status || 'inconnu') + '), il n\'y a rien à rembourser.');
    }
    const a = p.data.amount || {};
    encaisse = round2(Number(a.value) || 0);
    const dejaM = round2(Number((p.data.amountRefunded || {}).value) || 0);
    encaisse = round2(encaisse - dejaM);
  } catch (e) {
    if (e instanceof HttpsError) throw e;
    throw new HttpsError('unavailable', 'Mollie injoignable, réessayez dans un instant.');
  }
  if (!(encaisse > 0.009)) throw new HttpsError('failed-precondition', 'Ce paiement est déjà intégralement remboursé.');

  const demande = (request.data && request.data.amount != null) ? round2(Number(request.data.amount) || 0) : encaisse;
  if (!(demande > 0.009)) throw new HttpsError('invalid-argument', 'Montant à rembourser invalide.');
  if (demande > encaisse + 0.009) {
    throw new HttpsError('invalid-argument', 'On ne peut pas rendre plus que ce qui a été encaissé (' + eurTxt(encaisse) + ' restant).');
  }
  const total = (demande >= encaisse - 0.009);
  const reprise = (motif === 'non_faite');

  const body = {
    amount: {currency: 'EUR', value: demande.toFixed(2)},
    description: ('Ti-Services · remboursement · ' + (r.serviceName || r.service || 'prestation')).slice(0, 100),
  };
  // La reprise de la part du prestataire n'a de sens que si elle lui a été routée.
  if (reprise && r[champPayout] === 'routed') {
    if (total) body.reverseRouting = true;
    else if (orgId) {
      body.routingReversals = [{amount: {currency: 'EUR', value: demande.toFixed(2)},
        source: {type: 'organization', organizationId: orgId}}];
    }
  }

  const res = await mollieApi('/payments/' + encodeURIComponent(payId) + '/refunds', 'POST', body);
  if (!res.ok) {
    // LA RAISON DE MOLLIE, MOT POUR MOT. On a déjà perdu des jours à chercher à l'aveugle
    // derrière un « refus » sans explication.
    const d = res.data || {};
    const motifM = String(d.detail || d.title || '').slice(0, 220);
    console.warn('refundOrder HTTP', res.status, reqId, motifM);
    throw new HttpsError('failed-precondition', 'Mollie a refusé le remboursement (HTTP ' + (res.status || '?') + ')'
      + (motifM ? (', ' + motifM) : '') + '.');
  }

  const ligne = {
    montant: demande, motif: motif, total: total, repriseArtisan: !!body.reverseRouting || !!body.routingReversals,
    refundId: String((res.data && res.data.id) || ''), par: who, note: note, at: Date.now(),
  };
  const cumul = round2((Number(r.refundedTotal) || 0) + demande);
  try {
    await ref.update({refundedTotal: cumul, refunds: FieldValue.arrayUnion(ligne)});
    // Le registre doit le savoir : sans ça, le justificatif continue d'annoncer un revenu
    // sur une somme rendue au client.
    await db.collection('ledger').doc(reqId).set({refundedTotal: cumul, refundMotif: motif,
      refundRepriseArtisan: ligne.repriseArtisan}, {merge: true});
  } catch (e) { console.warn('refundOrder écriture', e); }
  // PLUS RIEN À VERSER quand toute la commande est rendue comme « non faite » : les
  // versements encore en attente passent « sans-objet », sur la demande ET au registre —
  // la liste des versements bloqués et le bandeau de dette lisent ces deux champs.
  try {
    const montantCommande = await montantDeLaCommande(db, reqId, r);
    if (IRR.rembourseeNonFaite((r.refunds || []).concat([ligne]), montantCommande)) {
      const patch = {};
      ['molliePayout', 'complementPayout'].forEach((k) => { if (r[k] !== 'routed' && r[k] !== 'manuel' && (r[k] || k === 'molliePayout')) patch[k] = 'sans-objet'; });
      if (Object.keys(patch).length) {
        await ref.set(patch, {merge: true});
        await db.collection('ledger').doc(reqId).set(patch, {merge: true});
        if (r.providerUid) { try { await majNetMisDeCote(db, r.providerUid); } catch (_) {} }
      }
    }
  } catch (e) { console.warn('refundOrder sans-objet', reqId, e); }

  console.log('refundOrder ' + reqId + ', ' + demande + ' € rendus (' + motif
    + (ligne.repriseArtisan ? ', part artisan reprise' : ', absorbé par Ti-Services') + ') par ' + who);
  return {ok: true, montant: demande, total: total, repriseArtisan: ligne.repriseArtisan, restant: round2(encaisse - demande)};
});

/* ── RÉGLER MAINTENANT (l'éditeur, 23/11/2026) ──
   Le client règle LUI-MÊME ce que le prélèvement automatique n'a pas pu encaisser (un
   supplément, ou toute la prestation quand l'empreinte a expiré). Le paiement s'ouvre sur
   le moment, 3-D Secure : pas de lien envoyé qui mourrait en 15 minutes. Le serveur relit
   tout — la demande est la sienne, le montant est celui du document, borné par le total
   recalculé, et trois refus de la banque arrêtent tout (RELP). Le webhook « complement »
   fait le reste, comme pour tout second paiement : versement au prestataire, comptes. */
exports.reglerReste = onCall({secrets: ['MOLLIE_ACCESS_TOKEN']}, async (request) => {
  const uid = request.auth && request.auth.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Connexion requise.');
  const reqId = String((request.data && request.data.reqId) || '').trim().slice(0, 128);
  if (!reqId) throw new HttpsError('invalid-argument', 'Prestation non désignée.');
  if (!mollieApiConfigured()) return {simulated: true};
  const db = getFirestore();
  const ref = db.collection('requests').doc(reqId);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError('not-found', 'Prestation introuvable.');
  const r = snap.data() || {};
  if (r.clientUid !== uid) throw new HttpsError('permission-denied', 'Prestation d’un autre compte.');
  if (['echec', 'impossible', 'a_regler'].indexOf(String(r.complementStatus || '')) < 0) {
    throw new HttpsError('failed-precondition', 'Rien à régler sur cette prestation.');
  }
  const montant = round2(Number(r.complementAmount) || 0);
  if (!(montant > 0.009)) throw new HttpsError('failed-precondition', 'Rien à régler sur cette prestation.');
  const plafond = montantsDemande(r).gross;
  if (!(plafond > 0) || montant > plafond + 0.009) {
    console.warn('reglerReste au-delà du total reqId=' + reqId + ' ' + montant + ' > ' + plafond);
    throw new HttpsError('failed-precondition', 'Montant incohérent : écrivez-nous.');
  }
  if (!RELP.tentativeCarteAdmise(r.refusCarteIds)) {
    throw new HttpsError('resource-exhausted', 'Votre banque a refusé ce paiement ' + RELP.REFUS_CARTE_MAX + ' fois.');
  }
  // UN SEUL PAIEMENT À LA FOIS : celui d'avant est-il encore ouvert, ou déjà payé ?
  if (r.complementPaymentId) {
    const ex = await mollieApi('/payments/' + encodeURIComponent(String(r.complementPaymentId)), 'GET');
    if (!ex.ok) throw new HttpsError('unavailable', 'Paiement indisponible pour le moment, réessayez.');
    const st = String((ex.data && ex.data.status) || '');
    if (st === 'paid') return {deja: true};
    const lien0 = ex.data && ex.data._links && ex.data._links.checkout && ex.data._links.checkout.href;
    if (st === 'open' && lien0) return {checkoutUrl: lien0, reused: true};
  }
  let customerId = '';
  try { customerId = String(((await db.collection('users').doc(uid).get()).data() || {}).mollieCustomerId || ''); } catch (_) {}
  const out = await mollieApi('/payments', 'POST', Object.assign({
    amount: {currency: 'EUR', value: montant.toFixed(2)},
    description: ('Ti-Services · règlement · ' + (r.serviceName || r.service || 'prestation')).toString().slice(0, 100),
    redirectUrl: APP_URL.replace(/\/$/, '') + '/',
    webhookUrl: 'https://europe-west1-t-service-prod.cloudfunctions.net/mollieWebhook',
    method: 'creditcard',
    metadata: {reqId: reqId, clientUid: uid, kind: 'complement', produit: PRODUIT},
  }, customerId ? {customerId: customerId} : {}));
  const lien = out.ok && out.data && out.data._links && out.data._links.checkout && out.data._links.checkout.href;
  if (!lien) throw new HttpsError('unavailable', 'Paiement indisponible pour le moment, réessayez.');
  await ref.set({complementStatus: 'a_regler', complementPaymentId: String(out.data.id || ''), complementCheckoutUrl: lien}, {merge: true});
  console.log('reglerReste ' + reqId + ' : ' + montant + ' € ouvert par le client');
  return {checkoutUrl: lien};
});

exports.payoutManual = onCall(async (request) => {
  const who = (request.auth && request.auth.token && request.auth.token.email) || '';
  if (!who || who.toLowerCase() !== ADMIN_EMAIL.toLowerCase()) {
    throw new HttpsError('permission-denied', 'Réservé à l\'administrateur.');
  }
  const brut = String((request.data && request.data.reqId) || '').trim().slice(0, 132);
  if (!brut) throw new HttpsError('invalid-argument', 'Prestation manquante.');
  // « c~<demande> » désigne le SUPPLÉMENT de la demande (pourboire, heures en plus…) :
  // son versement a son propre état, distinct du net de la mission — acter l'un ne doit
  // jamais éteindre l'autre.
  const estComplement = brut.indexOf('c~') === 0;
  const reqId = estComplement ? brut.slice(2) : brut;
  const ref = getFirestore().collection('requests').doc(reqId);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError('not-found', 'Prestation introuvable.');
  const r = snap.data() || {};
  const champ = estComplement ? 'complementPayout' : 'molliePayout';
  if (r[champ] === 'routed') throw new HttpsError('failed-precondition', 'Ce versement est déjà parti par Mollie.');
  /* LA LIGNE QUI NE PORTE RIEN (l'éditeur, 23/11/2026) : l'empreinte a expiré sans débiter
     et le SECOND paiement a réglé toute la prestation. Acter un virement sur la jambe
     principale laissait le second « non versé » — la dette restait due en double sens. */
  if (!estComplement && String(r.complementStatus || '') === 'paye' && r.mollieCaptured !== true && r.molliePaymentCaptured !== true) {
    throw new HttpsError('failed-precondition', 'Rien à verser sur cette ligne : la prestation a été réglée par son second paiement. Actez le virement sur la ligne « Second paiement ».');
  }
  if (r[champ] === 'manuel') return {ok: true, deja: true};
  const upd = {};
  upd[champ] = 'manuel';
  upd[champ + 'ManuelPar'] = who;
  upd[champ + 'ManuelAt'] = FieldValue.serverTimestamp();
  upd[champ + 'ManuelRef'] = String((request.data && request.data.ref) || '').trim().slice(0, 140);
  await ref.update(upd);
  // Écritures au registre en toutes lettres (une par nature de versement) : le registre
  // est la source de vérité de la dette, et le harnais vérifie que chaque endroit qui
  // décide d'un versement l'y inscrit.
  try {
    if (estComplement) await ref.firestore.collection('ledger').doc(reqId).set({complementPayout: 'manuel'}, {merge: true});
    else await ref.firestore.collection('ledger').doc(reqId).set({molliePayout: 'manuel'}, {merge: true});
  } catch (_) {}
  const net = estComplement
    ? round2(Number(r.complementNet != null ? r.complementNet : r.complementAmount) || 0)
    : round2(Number(r.molliePayoutNet) || 0);
  console.log('payoutManual ' + brut + ', ' + net + ' € versés à la main par ' + who);
  return {ok: true, net: net};
});

/**
 * payoutLiberer : SORTIR UN PAIEMENT DE L'ATTENTE QUAND MOLLIE NE VERSERA JAMAIS.
 *
 * Le compte Ti-Services est en ROUTAGE DIFFÉRÉ : un paiement reste en « solde en
 * attente » tant qu'aucune route ne l'a dirigé. Quand le prestataire a relié son compte
 * APRÈS le paiement, Mollie refuse de router vers lui, et c'est définitif — c'est sa
 * règle documentée (« the destination organization must be connected to your platform at
 * payment creation »). Sans geste, l'argent dort quatre-vingt-dix jours puis bascule seul.
 *
 * On route donc le paiement ENTIER vers NOTRE organisation (ce que Mollie autorise
 * explicitement), puis on vire sa part au prestataire à la main. La jambe RESTE
 * `unrouted` : sa part lui est toujours due, et c'est « Je l'ai versé à la main » qui la
 * soldera. On note seulement qu'elle est libérée, pour ne jamais le refaire.
 *
 * QUATRE REFUS, et chacun protège de l'argent : un paiement non réglé n'a rien à
 * libérer ; une route déjà posée vers le prestataire dit qu'il est payé ; une libération
 * déjà faite ne se refait pas (deux routes dépasseraient le paiement) ; et un refus qui
 * n'est PAS définitif se retente au lieu de se libérer — libérer trop tôt ferait virer à
 * la main ce que Mollie aurait versé tout seul. Réservé à l'administrateur.
 */
const LIBERER_PHRASES = {
  'plateforme-inconnue': 'L’organisation Mollie de Ti-Services est inconnue : jeton plateforme absent ou refusé.',
  'non-paye': 'Ce paiement n’est pas réglé chez Mollie : il n’y a rien à libérer.',
  'routes-inconnues': 'Mollie n’a pas répondu sur les routes de ce paiement : réessayez dans un instant.',
  'deja-verse': 'Une route vers le prestataire existe déjà : il est payé, il n’y a rien à libérer.',
  'deja-libere': 'Ce paiement est déjà libéré sur le solde Ti-Services.',
  'montant-nul': 'Le montant de ce paiement est nul.',
  'refus-non-definitif': 'Le refus de Mollie n’est pas définitif : réessayez le versement d’abord.',
};
exports.payoutLiberer = onCall({secrets: ['MOLLIE_ACCESS_TOKEN']}, async (request) => {
  const who = (request.auth && request.auth.token && request.auth.token.email) || '';
  if (!who || who.toLowerCase() !== ADMIN_EMAIL.toLowerCase()) {
    throw new HttpsError('permission-denied', 'Réservé à l\'administrateur.');
  }
  const brut = String((request.data && request.data.reqId) || '').trim().slice(0, 132);
  if (!brut) throw new HttpsError('invalid-argument', 'Prestation manquante.');
  const estComplement = brut.indexOf('c~') === 0;
  const reqId = estComplement ? brut.slice(2) : brut;
  const db = getFirestore();
  const ref = db.collection('requests').doc(reqId);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError('not-found', 'Prestation introuvable.');
  const r = snap.data() || {};
  const champ = estComplement ? 'complementPayout' : 'molliePayout';
  const paymentId = String(estComplement ? (r.complementPaymentId || '') : (r.molliePaymentId || ''));
  if (!paymentId) throw new HttpsError('failed-precondition', 'Aucun paiement Mollie sur cette prestation.');
  if (r[champ] !== 'unrouted') throw new HttpsError('failed-precondition', 'Ce versement n’est pas en attente.');
  const art = await ficheArtisan(db, r);
  const orgPresta = r.mollieOrgId || art.mollieOrgId || '';
  const orgPlateforme = await molliePlatformOrgId();
  let statutMollie = ''; let montant = 0; let routes = null;
  try {
    const p = await mollieApi('/payments/' + encodeURIComponent(paymentId));
    if (p.ok && p.data) {
      statutMollie = String(p.data.status || '');
      // On ne route jamais plus que ce qui a été CAPTURÉ et reste encaissé : une empreinte
      // capturée en partie, ou un remboursement partiel, diminuent ce qu'il y a à libérer.
      montant = IRR.montantLiberable(p.data);
    }
    const l = await mollieApi('/payments/' + encodeURIComponent(paymentId) + '/routes');
    if (l.ok && l.data) routes = (l.data._embedded && l.data._embedded.routes) || l.data.routes || [];
  } catch (e) { console.warn('payoutLiberer lecture', brut, e); }
  const dec = IRR.libererDecider({
    orgPlateforme, orgPresta, statutMollie, routes, montant,
    issue: r[champ + 'Issue'], motif: r[champ + 'Motif'],
  });
  if (!dec.ok && dec.raison === 'deja-libere') {
    // La route existe chez Mollie mais notre fiche ne le sait pas : on la met d'aplomb.
    const upd = {}; upd[champ + 'Libere'] = true; upd[champ + 'LibereMontant'] = round2(dec.montant || 0);
    try { await ref.set(upd, {merge: true}); } catch (_) {}
    return {ok: true, deja: true, montant: round2(dec.montant || 0)};
  }
  if (!dec.ok) throw new HttpsError('failed-precondition', LIBERER_PHRASES[dec.raison] || 'Libération refusée.');
  const ok = await mollieRouteNet(paymentId, orgPlateforme, dec.montant,
    'Ti-Services · libération · ' + (r.serviceName || r.service || 'prestation') + (r.saleInvoiceNo ? (' · ' + r.saleInvoiceNo) : ''));
  if (!ok) throw new HttpsError('failed-precondition', 'Mollie a refusé la libération : ' + (routeMotif() || 'sans explication'));
  const upd = {};
  upd[champ + 'Libere'] = true;
  upd[champ + 'LibereMontant'] = dec.montant;
  upd[champ + 'LiberePar'] = who;
  upd[champ + 'LibereAt'] = FieldValue.serverTimestamp();
  await ref.set(upd, {merge: true});
  // Écritures au registre en toutes lettres (une par nature de versement), comme
  // payoutManual : la jambe reste « unrouted », sa part est toujours due.
  try {
    if (estComplement) await db.collection('ledger').doc(reqId).set({complementPayoutLibere: true, complementPayoutLibereMontant: dec.montant}, {merge: true});
    else await db.collection('ledger').doc(reqId).set({molliePayoutLibere: true, molliePayoutLibereMontant: dec.montant}, {merge: true});
  } catch (_) {}
  if (r.providerUid) { try { await majNetMisDeCote(db, r.providerUid); } catch (_) {} }
  console.log('payoutLiberer ' + brut + ', ' + dec.montant + ' € libérés sur le solde Ti-Services par ' + who);
  return {ok: true, montant: dec.montant};
});

/**
 * orderPaymentCheck : NE PLUS DÉPENDRE D'UN SEUL CANAL POUR LE MOMENT DÉCISIF.
 *
 * Une commande naît en « pending_payment » : invisible des prestataires tant que la carte
 * n'est pas autorisée. Le SEUL chemin qui la faisait basculer en « pending » — et donc qui
 * déclenchait l'alerte aux prestataires — était le webhook de Mollie. S'il se perd, arrive
 * en retard, ou tombe pendant un déploiement, la commande reste bloquée : le client voit
 * sa carte débitée (une autorisation apparaît comme un débit en attente sur son relevé),
 * il croit avoir commandé, et PERSONNE ne cherche. Le balayage quotidien ne faisait que le
 * signaler, six heures plus tard.
 *
 * Ici, c'est le client lui-même qui déclenche la vérification en revenant dans l'app : on
 * demande à Mollie l'état réel du paiement et on ouvre la demande si elle doit l'être.
 * Idempotent : si le webhook a déjà fait le travail, on ne fait rien.
 */
exports.orderPaymentCheck = onCall({secrets: ['MOLLIE_ACCESS_TOKEN']}, async (request) => {
  const uid = request.auth && request.auth.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Connexion requise.');
  const reqId = String((request.data && request.data.reqId) || '').trim().slice(0, 128);
  if (!reqId) throw new HttpsError('invalid-argument', 'Demande manquante.');
  const db = getFirestore();
  const ref = db.collection('requests').doc(reqId);
  const snap = await ref.get();
  if (!snap.exists) return {absente: true};
  const r = snap.data() || {};
  // On ne renseigne QUE le client de cette demande : l'état d'un paiement ne regarde
  // personne d'autre.
  if (r.clientUid && r.clientUid !== uid) throw new HttpsError('permission-denied', 'Demande non autorisée.');
  const st = r.status || '';
  if (st !== 'pending_payment' && st !== 'payment_failed') return {status: st, ouverte: st === 'pending'};
  if (!mollieApiConfigured()) return {status: st, attente: true};

  /* ══ RATTRAPER UN ENREGISTREMENT DE CARTE, PAS SEULEMENT UNE EMPREINTE ════════════
   * Cette fonction existe pour le cas où le webhook de Mollie ne parvient pas. Depuis
   * que la commande peut demander la CARTE au lieu de l'empreinte, une demande peut
   * n'avoir AUCUN paiement d'empreinte — et elle sortait alors par « attente », donc
   * restait « à finaliser » indéfiniment : le client avait enregistré sa carte et
   * n'aurait jamais eu de prestataire. Le rattrapage doit couvrir les deux gestes.
   *
   * ON ÉCRIT AUSSI LE MANDAT SUR LA FICHE DU CLIENT, comme le ferait le webhook : sans
   * cela sa carte lui serait annoncée « non enregistrée » alors qu'il vient de la
   * valider auprès de sa banque, et la commande suivante la redemanderait. */
  if (r.cardSetupPaymentId && !r.molliePaymentId) {
    const sp = await mollieApi('/payments/' + encodeURIComponent(r.cardSetupPaymentId));
    if (!sp.ok || !sp.data) return {status: st, attente: true};
    const et = String(sp.data.status || '');
    const mid = String(sp.data.mandateId || '');
    if (et === 'paid' && mid) {
      await ref.update({status: 'pending', couverturePar: 'mandat', mollieMandateId: mid, cardSetupStatus: 'paid'});
      try {
        const patch = {mollieMandateId: mid, mollieCardSetupAt: Date.now()};
        if (sp.data.customerId) patch.mollieCustomerId = String(sp.data.customerId);
        await db.collection('users').doc(uid).set(patch, {merge: true});
      } catch (_) {}
      console.log('orderPaymentCheck : demande ' + reqId + ' ouverte par enregistrement de carte, webhook non parvenu à temps');
      return {status: 'pending', ouverte: true, etat: et, par: 'mandat'};
    }
    // Payé sans mandat : la carte n'est PAS mémorisée, donc rien ne couvre la commande.
    // L'ouvrir enverrait un prestataire travailler sur une prestation non prélevable.
    await noterRefusCarte(ref, sp.data);
    if (et === 'paid') {
      if (st !== 'payment_failed') await ref.update({status: 'payment_failed', cardSetupStatus: 'sans-mandat'});
      return {status: 'payment_failed', echec: true, etat: 'sans-mandat'};
    }
    if (['expired', 'canceled', 'failed'].indexOf(et) >= 0) {
      if (st !== 'payment_failed') await ref.update({status: 'payment_failed', cardSetupStatus: et});
      return {status: 'payment_failed', echec: true, etat: et};
    }
    return {status: st, attente: true, etat: et};
  }
  if (!r.molliePaymentId) return {status: st, attente: true};

  const pay = await mollieApi('/payments/' + encodeURIComponent(r.molliePaymentId));
  if (!pay.ok || !pay.data) return {status: st, attente: true};
  const etat = String(pay.data.status || '');

  if (etat === 'authorized' || etat === 'paid') {
    const upd = {status: 'pending', molliePaymentStatus: etat, molliePaymentAuthorized: true};
    if (etat === 'paid') upd.molliePaymentCaptured = true;
    await ref.update(upd);
    console.log('orderPaymentCheck : demande ' + reqId + ' ouverte au pool (' + etat + '), webhook non parvenu à temps');
    return {status: 'pending', ouverte: true, etat: etat};
  }
  if (['expired', 'canceled', 'failed'].indexOf(etat) >= 0) {
    await noterRefusCarte(ref, pay.data);
    if (st !== 'payment_failed') await ref.update({status: 'payment_failed', molliePaymentStatus: etat});
    return {status: 'payment_failed', echec: true, etat: etat};
  }
  return {status: st, attente: true, etat: etat};
});

/* ══ CE QUE MOLLIE SAIT DE LA CARTE D'UN CLIENT — UNE SEULE LECTURE ═══════════════
 * « Le profil a enregistré une carte et la console me dit non » (23/10/2026), capture des
 * deux écrans à l'appui. Les deux disaient vrai de LEUR source, et c'est le défaut : le
 * profil demande à MOLLIE, la console lisait `users/{uid}.card` — un champ que seul le
 * navigateur du client écrit, et seulement par le formulaire de DÉMONSTRATION, celui qui
 * déchiffre un numéro de carte dans la page. En production la carte vit chez Mollie et
 * n'atterrit jamais dans ce champ : la console annonçait donc « aucune carte » à propos
 * de TOUS les clients réels, depuis toujours.
 *
 * LA LECTURE EST DONC EXTRAITE ICI, et les deux écrans l'appellent. Recopiée côté
 * administration, elle aurait fini par ne plus dire la même chose que le profil — c'est
 * exactement la divergence qu'on vient de corriger, par une autre porte.
 *
 * LE MANDAT INSCRIT SUR LA FICHE PASSE EN PREMIER : c'est celui que Mollie nous a NOMMÉ à
 * l'enregistrement, donc la source sûre, qui ne dépend d'aucune recherche. À défaut, le
 * mandat utile le plus récent — un mandat « valid » primant toujours un « pending ».
 *
 * LIRE N'EST PAS CRÉER : on retrouve un client Mollie orphelin par la marque qu'on y
 * laisse, on ne fabrique jamais de fiche chez notre prestataire de paiement. */
function carteDeMandat(m) {
  if (!m || ['valid', 'pending'].indexOf(m.status) < 0) return null;
  const d = m.details || {};
  return {
    id: String(m.id || ''),
    brand: String(d.cardLabel || (m.method === 'creditcard' ? 'Carte' : m.method) || 'Carte'),
    last4: String(d.cardNumber || '').slice(-4),
    exp: String(d.cardExpiryDate || '').slice(0, 7),   // AAAA-MM
    holder: String(d.cardHolder || ''),
    status: String(m.status || ''),
  };
}
async function lireCarteMollie(db, uid, connu) {
  const out = {card: null, customerId: '', mandatInscrit: '', lu: false};
  if (!uid || !mollieApiConfigured()) return out;
  let udoc = {};
  try {
    const snap = await db.collection('users').doc(uid).get();
    udoc = (snap.exists && snap.data()) || {};
  } catch (e) { console.error('lireCarteMollie: fiche illisible pour ' + uid, e); return out; }
  out.mandatInscrit = String(udoc.mollieMandateId || '');
  let customerId = String((connu && connu.customerId) || udoc.mollieCustomerId || '');
  /* RATTRAPAGE, SANS RIEN CRÉER : un client Mollie a pu naître lors d'une tentative dont
     l'identifiant ne nous est pas revenu. On le retrouve par `metadata.uid` et on
     l'inscrit — c'est une réparation de NOTRE fiche, juste quel que soit l'écran qui la
     déclenche, et c'est ce qui empêche la console et le profil de diverger de nouveau. */
  if (!customerId) {
    try {
      const liste = await mollieApi('/customers?limit=250', 'GET');
      const arr = (liste.ok && liste.data && liste.data._embedded && liste.data._embedded.customers) || [];
      const deja = arr.filter((c) => c && c.metadata && String(c.metadata.uid || '') === uid);
      if (deja.length) {
        deja.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
        customerId = String(deja[0].id);
        console.log('lireCarteMollie: client Mollie retrouvé pour ' + uid + ' → ' + customerId);
        try { await db.collection('users').doc(uid).set({mollieCustomerId: customerId}, {merge: true}); } catch (e) {
          console.error('lireCarteMollie: mollieCustomerId NON enregistré pour ' + uid, e);
        }
      }
    } catch (e) { console.warn('lireCarteMollie: recherche du client Mollie', e); }
  }
  out.customerId = customerId;
  if (!customerId) { out.lu = true; return out; }
  const base = '/customers/' + encodeURIComponent(customerId) + '/mandates';
  if (out.mandatInscrit) {
    try {
      const un = await mollieApi(base + '/' + encodeURIComponent(out.mandatInscrit), 'GET');
      const c = (un.ok && un.data) ? carteDeMandat(un.data) : null;
      if (c) { out.card = c; out.lu = true; return out; }
    } catch (_) {}
  }
  try {
    const rep = await mollieApi(base + '?limit=50', 'GET');
    /* SILENCE N'EST PAS RÉPONSE : Mollie injoignable ne veut pas dire « aucune carte ».
       Sans ce refus, une panne de réseau ferait annoncer à l'écran qu'un client n'a pas
       de moyen de paiement — et l'on reprendrait la décision là-dessus. */
    if (!rep.ok) return out;
    const arr = (rep.data && rep.data._embedded && rep.data._embedded.mandates) || [];
    const utiles = arr.filter((m) => m && ['valid', 'pending'].indexOf(m.status) >= 0);
    out.lu = true;
    if (!utiles.length) return out;
    utiles.sort((a, b) => (a.status === b.status
      ? String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      : (a.status === 'valid' ? -1 : 1)));
    out.card = carteDeMandat(utiles[0]);
  } catch (e) { console.warn('lireCarteMollie: mandats', e); }
  return out;
}

/* L'ADMINISTRATEUR VOIT LA MÊME CARTE QUE LE CLIENT, et par la même lecture. La liste
   des comptes, elle, ne demande RIEN à Mollie : des centaines d'appels pour peindre un
   écran. Elle dit ce que NOTRE fiche sait, et ce bouton va chercher le détail pour UN
   compte, à la demande. */
/* RELANCER LES PRESTATAIRES D'UNE DEMANDE QUI N'A PAS TROUVÉ PRENEUR.
 * « Il faudrait un bouton de relance pour renvoyer les notifications aux prestataires
 * concernés d'une demande non satisfaite. » La console DIT déjà pourquoi personne n'a
 * répondu — aucun prestataire disponible sur le créneau, tous hors ligne, plafond du
 * jour atteint — et la seule issue était d'attendre : rien ne permettait de renvoyer
 * l'alerte à celui qui s'est reconnecté depuis.
 *
 * ELLE NE DÉCIDE RIEN QUE LA DIFFUSION NE DÉCIDE DÉJÀ. `diffuserAuPool` choisit les
 * destinataires, et c'est la même sélection qu'à la création et à la réouverture : le
 * métier, le lieu, l'interrupteur « en ligne », la grille du créneau — donc la relance
 * ne peut pas prévenir quelqu'un que les deux autres chemins n'auraient pas prévenu.
 * Une seconde sélection écrite ici finirait par ne plus choisir les mêmes.
 *
 * ON NE RELANCE QUE CE QUI CHERCHE ENCORE. Une demande acceptée, annulée, expirée ou
 * payée n'a personne à prévenir, et renvoyer une alerte sur une mission déjà prise
 * ferait accourir des prestataires pour rien. Le statut est lu SUR LE DOCUMENT, jamais
 * reçu de l'appelant — un écran qui propose le bouton à tort ne doit pas pouvoir
 * déclencher l'envoi.
 *
 * ET LE PLAFOND DU CLIENT NE S'APPLIQUE PAS : il protège le parc d'un client qui ferait
 * partir cent alertes avec une commande, pas l'opérateur qui rattrape une demande. Mais
 * l'issue s'écrit dans le journal de la demande, sous son propre motif, de sorte qu'une
 * relance ne se confonde jamais avec une diffusion automatique. */
const RELANCE_STATUTS = ['pending'];
exports.adminRelancerDemande = onCall({secrets: [SMTP_PASS]}, async (request) => {
  const who = (request.auth && request.auth.token && request.auth.token.email) || '';
  if (!who || who.toLowerCase() !== ADMIN_EMAIL.toLowerCase()) {
    throw new HttpsError('permission-denied', 'Réservé à l\'administrateur.');
  }
  const reqId = String((request.data && request.data.reqId) || '').trim();
  if (!reqId) throw new HttpsError('invalid-argument', 'Demande manquante.');
  const db = getFirestore();
  const snap = await db.collection('requests').doc(reqId).get();
  if (!snap.exists) throw new HttpsError('not-found', 'Demande introuvable.');
  const r = snap.data() || {};
  if (RELANCE_STATUTS.indexOf(r.status) < 0) {
    return { relance: false, raison: 'statut', statut: String(r.status || '') };
  }
  const svcName = (r.serviceName || 'Une mission').toString().slice(0, 60);
  const zone = (r.zone || '').toString().slice(0, 40);
  const out = await diffuserAuPool(db, reqId, r, {
    titre: 'Espace artisan · Mission toujours à prendre',
    corps: svcName + (zone ? ' · ' + zone : '') + ', personne ne l\'a encore saisie.',
    motif: 'relancee',
  });
  console.log('Relance demande ' + reqId + ' par ' + who + ' : ' + JSON.stringify(out));
  return { relance: true, cibles: (out.uids || []).length, push: out.push || 0, mail: out.mail || 0, motif: out.motif };
});

/* ── REPRENDRE UNE COMMANDE EXPIRÉE À TORT (l'éditeur, 27/11/2026) ──
   Voir functions/reprise-commande.js : la décision vit là, une fois. Ici, l'accès, la
   transaction et la trace. Le reste — prévenir la cliente, attendre sa validation,
   régler, facturer, verser — est le circuit ordinaire, qui démarre de lui-même sur le
   passage en « done_pro ». */
exports.adminReprendreCommande = onCall(async (request) => {
  // LA MÊME PORTE QUE LES SEIZE AUTRES : l'adresse de l'administrateur. Pas de
  // `email_verified` en plus — l'app ne fait confirmer aucune adresse, la condition ne
  // devient jamais vraie (voir envoyerNewsletter) ; l'ajouter ici a fermé la console au
  // premier essai, le 27/11/2026.
  const who = String((request.auth && request.auth.token && request.auth.token.email) || '');
  if (!who || who.toLowerCase() !== ADMIN_EMAIL.toLowerCase()) {
    throw new HttpsError('permission-denied', 'Réservé à l\'administrateur.');
  }
  const reqId = String((request.data && request.data.reqId) || '').trim().slice(0, 128);
  if (!reqId) throw new HttpsError('invalid-argument', 'Commande manquante.');
  const db = getFirestore();
  const ref = db.collection('requests').doc(reqId);
  const out = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError('not-found', 'Commande introuvable.');
    const r = snap.data() || {};
    const v = REPRISE.repriseDecider(r, Date.now());
    if (!v.ok) throw new HttpsError('failed-precondition', v.motif);
    tx.update(ref, {
      status: 'done_pro',
      doneProAt: Timestamp.fromMillis(v.finMs),
      validationDepuis: FieldValue.serverTimestamp(),
      reprise: {par: who, at: FieldValue.serverTimestamp(), expireeLe: r.expiredAt || null,
        motif: 'expirée par l’appli du client alors qu’acceptée'},
      expiredAt: FieldValue.delete(),
    });
    return {finMs: v.finMs, client: String(r.clientName || ''), prestataire: String(r.providerName || '')};
  });
  console.log('adminReprendreCommande ' + reqId + ' par ' + who + ' : fin ' + new Date(out.finMs).toISOString());
  return {ok: true, finMs: out.finMs};
});

exports.adminClientCard = onCall({secrets: ['MOLLIE_ACCESS_TOKEN']}, async (request) => {
  const who = (request.auth && request.auth.token && request.auth.token.email) || '';
  if (!who || who.toLowerCase() !== ADMIN_EMAIL.toLowerCase()) {
    throw new HttpsError('permission-denied', 'Réservé à l\'administrateur.');
  }
  const uid = String((request.data && request.data.uid) || '').trim();
  if (!uid) throw new HttpsError('invalid-argument', 'Compte manquant.');
  if (!mollieApiConfigured()) return {card: null, simulated: true, lu: false};
  const r = await lireCarteMollie(getFirestore(), uid);
  return {card: r.card, customerId: r.customerId, mandatInscrit: r.mandatInscrit, lu: r.lu};
});

/* LE BOUTON DE LA CONSOLE : inscrire un prestataire chez Mollie à sa place.
 *
 * SANS `confirmer`, IL NE FAIT RIEN CHEZ MOLLIE. Il rend ce qui PARTIRAIT, pour que
 * l'administrateur le lise avant. C'est la discipline de toute écriture faite à partir
 * d'une source qu'on ne maîtrise pas : on montre, puis on écrit. Et ici la source est une
 * fiche remplie par quelqu'un d'autre, à destination d'un établissement de paiement.
 *
 * LE PAYS EST CONFIRMÉ PAR UN HUMAIN, JAMAIS DEVINÉ (voir `clientLinkProposition`).
 *
 * ET CE QUI MANQUE SE DIT AU LIEU DE PARTIR À MOITIÉ : une proposition incomplète est
 * rendue telle quelle, avec la liste des champs, pour qu'on la fasse compléter — plutôt
 * qu'un compte Mollie à demi rempli qui bloquera son propriétaire trois écrans plus loin,
 * sans qu'il sache pourquoi. */
exports.adminMollieInscrire = onCall({secrets: ['MOLLIE_ACCESS_TOKEN', 'MOLLIE_CLIENTS_TOKEN', 'MOLLIE_CLIENT_ID', 'MOLLIE_CLIENT_SECRET']}, async (request) => {
  const who = (request.auth && request.auth.token && request.auth.token.email) || '';
  if (!who || who.toLowerCase() !== ADMIN_EMAIL.toLowerCase()) {
    throw new HttpsError('permission-denied', 'Réservé à l\'administrateur.');
  }
  const uid = String((request.data && request.data.uid) || '').trim();
  if (!uid) throw new HttpsError('invalid-argument', 'Compte manquant.');
  const pays = String((request.data && request.data.pays) || '').trim();
  const confirmer = (request.data && request.data.confirmer) === true;
  const db = getFirestore();
  const snap = await db.collection('artisans').doc(uid).get();
  if (!snap.exists) throw new HttpsError('not-found', 'Prestataire introuvable.');
  const a = snap.data() || {};
  /* LE NOM DU RESPONSABLE PEUT SE CONFIRMER DEPUIS LA CONSOLE, et il n'y a à cela qu'une
   * raison : il n'existe nulle part dans le parc — l'inscription ne demande qu'un champ,
   * « nom / raison sociale ». L'éditeur l'a au téléphone au moment où il prépare le compte.
   * C'est une déclaration à un établissement de paiement : elle se CONFIRME, comme le pays,
   * elle ne se devine pas — rien n'est déduit du nom de l'entreprise. Et elle s'écrit dans
   * la fiche en même temps que le lien, pour que personne ne la retape la fois d'après.
   * DEUX CHAMPS ET NON UN : l'ordre d'un nom ne se devine pas, et une identité inversée
   * déclarée à un établissement de paiement se découvre au contrôle, des jours plus tard. */
  const mot = (v) => String(v == null ? '' : v).trim().slice(0, 80);
  const rGiven = mot(request.data && request.data.repGiven);
  const rFamily = mot(request.data && request.data.repFamily);
  /* L'ADRESSE SE CONFIRME AUSSI, et pour la raison que la documentation a donnée le
   * 30/10/2026 : le parcours préparé « relie une organisation NOUVELLE OU EXISTANTE », et
   * c'est sur l'écran de connexion que le prestataire se reconnaît. Si son compte Mollie
   * est sous une AUTRE adresse que sa fiche, c'est la seule porte par laquelle un second
   * compte pourrait encore naître — on la lui demande au téléphone plutôt que de la
   * supposer. Une adresse sans « @ » n'en est pas une : on l'ignore et la fiche reprend
   * la main, plutôt que de déclarer une valeur abîmée à un établissement de paiement. */
  const mMail = mot(request.data && request.data.mollieEmail).toLowerCase();
  const mailOk = mMail.indexOf('@') > 0;
  const surcouche = {};
  if (rGiven && rFamily) { surcouche.repGiven = rGiven; surcouche.repFamily = rFamily; }
  if (mailOk) surcouche.mollieEmail = mMail;
  const fiche = Object.keys(surcouche).length ? Object.assign({}, a, surcouche) : a;
  /* DÉJÀ RELIÉ : il n'y a rien à créer, et en créer une seconde organisation serait le pire
   * résultat possible — deux comptes Mollie pour un seul prestataire, dont un seul reçoit
   * les versements, sans que personne sache lequel. */
  if (a.mollieOrgId) return {deja: true, orgId: String(a.mollieOrgId), statut: String(a.mollieStatus || '')};
  /* UN LIEN ENCORE BON NE SE REFAIT PAS. Chaque appel à `/client-links` ouvre un NOUVEAU
   * client chez Mollie : recliquer le bouton, c'est en semer un second — orphelin s'il n'y
   * est pas encore allé, et PIRE s'il a déjà commencé son parcours sur le premier, puisque
   * la fiche ne garde que le dernier identifiant et que c'est lui qui recommencerait à
   * zéro. La fraîcheur se juge par `clientLinkFrais`, la règle que `mollieOnboardingLink`
   * emploie DÉJÀ pour décider de refabriquer : une seconde écrite ici finirait par ne plus
   * dire la même chose. Refaire reste possible, mais DEMANDÉ. */
  const refaire = (request.data && request.data.refaire) === true;
  const lienAt = Number(a.mollieClientLinkAt) || 0;
  const lienFrais = !!a.mollieClientLinkHref && clientLinkFrais(lienAt, Date.now());
  const P = clientLinkProposition(fiche, pays, 'fr_FR');
  if (!confirmer) {
    /* ON N'A AUCUN MOYEN DE SAVOIR S'IL A DÉJÀ UN COMPTE MOLLIE non relié : rien dans sa
     * fiche ne le dit, et Mollie ne répond pas à cette question sur une adresse (ce serait
     * un outil d'énumération de comptes). Le seul qui le sache est LUI. La console pose donc
     * le fait avant de créer, au lieu de le supposer — et son bouton garde de toute façon la
     * porte qui RELIE, pour que l'erreur reste sans conséquence. */
    return {apercu: true, pret: P.pret, manques: P.manques, charge: P.charge,
      dejaPrepare: !!a.mollieClientLinkHref, lienFrais: lienFrais, lienAt: lienAt};
  }
  if (!P.pret) return {pret: false, manques: P.manques, charge: P.charge};
  if (!mollieApiConfigured()) return {pret: true, cree: false, repli: 'autorisation', raison: 'Mollie non configuré'};
  /* ON NE CRÉE RIEN S'IL Y A DÉJÀ DE QUOI FAIRE. Son bouton recompose la requête signée
   * au moment où il appuie : il n'a besoin d'aucun lien neuf. */
  if (lienFrais && !refaire) return {pret: true, cree: false, deja: 'lien', at: lienAt};
  const out = await mollieCreerClientLink(P.charge);
  if (!out.ok) {
    /* LE REPLI N'EST PAS UN ÉCHEC. Le prestataire garde le chemin d'aujourd'hui, celui qui
     * relie un compte Mollie existant, et le motif du refus est DIT : c'est lui qui se
     * porte à Mollie (accès client links non ouvert, jeton insuffisant), pas un constat
     * d'impuissance. Le jour où Mollie répond oui, ce bouton s'allume sans mise en ligne. */
    return {pret: true, cree: false, repli: 'autorisation', raison: out.raison};
  }
  /* ON NE GARDE QUE L'ADRESSE NUE. La requête signée se recompose au moment où le
   * prestataire appuie (`mollieLienClient`) : son `state` ne vit que trente minutes. */
  /* LE PAYS CONFIRMÉ SE GARDE. Il a été lu et validé par un humain au moment de préparer
   * le compte ; le réemployer pour refaire le MÊME lien, pour la MÊME personne, n'est pas
   * le deviner — c'est ne pas redemander ce qui a déjà été répondu. Sans lui, un lien
   * périmé ne pourrait pas se refabriquer et le prestataire retomberait sur l'autorisation. */
  const ecrire = {mollieClientLinkHref: out.href, mollieClientLinkId: out.id,
    mollieClientLinkAt: Date.now(), mollieClientLinkPays: pays};
  if (rGiven && rFamily && (rGiven !== String(a.repGiven || '').trim() || rFamily !== String(a.repFamily || '').trim())) {
    ecrire.repGiven = rGiven; ecrire.repFamily = rFamily;
  }
  /* ON N'ÉCRIT QUE CE QUI DIFFÈRE DE SON ADRESSE DE COMPTE. Confirmer la même adresse ne
   * pose pas de clé : une fiche qui porterait `mollieEmail` égale à `email` ferait croire
   * à une confirmation qui n'a rien confirmé, et c'est `email` qui doit continuer de
   * commander tant que personne n'a dit autre chose. */
  if (mailOk && mMail !== String(a.email || '').trim().toLowerCase()) ecrire.mollieEmail = mMail;
  await db.collection('artisans').doc(uid).set(ecrire, {merge: true});
  /* ET LA CONSOLE NE REÇOIT AUCUN LIEN. Il serait tentant de le lui rendre pour l'envoyer
   * par message — mais son `state` ne vit que trente minutes : un lien copié dans une
   * conversation serait mort avant d'être lu, et le prestataire retrouverait un écran qui
   * ne marche pas, c'est-à-dire exactement le défaut que ce lot corrige. Le lien se compose
   * au moment où IL appuie, et nulle part ailleurs. */
  return {pret: true, cree: true, id: out.id};
});

exports.clientCard = onCall({secrets: ['MOLLIE_ACCESS_TOKEN']}, async (request) => {
  const uid = request.auth && request.auth.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Connexion requise.');
  if (!mollieApiConfigured()) return {card: null, simulated: true};
  // Cette fonction n'avait PAS de `db` : chaque `db.collection(...)` levait une
  // ReferenceError, avalée par les try/catch alentour. L'identifiant du client Mollie
  // n'était donc jamais relu ni jamais écrit — la carte enregistrée chez Mollie restait
  // introuvable chez nous, indéfiniment, et sans la moindre trace.
  const db = getFirestore();
  const action = String((request.data && request.data.action) || 'get');
  let customerId = '';
  let udoc = {};
  try {
    const snap = await db.collection('users').doc(uid).get();
    udoc = (snap.exists && snap.data()) || {};
    customerId = udoc.mollieCustomerId || '';
  } catch (e) { console.error('clientCard: fiche client illisible pour ' + uid, e); }

  // Le « client Mollie » porte les cartes mémorisées. Il naissait au premier paiement —
  // mais on doit pouvoir enregistrer sa carte AVANT toute commande, justement pour ne
  // pas la saisir le jour J. On le crée donc ici, à la demande.
  const memoriser = async (id) => {
    customerId = String(id);
    // Écriture NON silencieuse : c'est elle qui manquait, et son échec muet a fait
    // disparaître des cartes réellement enregistrées chez Mollie.
    try { await db.collection('users').doc(uid).set({mollieCustomerId: customerId}, {merge: true}); } catch (e) {
      console.error('clientCard: mollieCustomerId NON enregistré pour ' + uid, e);
    }
    return customerId;
  };
  // RATTRAPAGE, SANS RIEN CRÉER : un client Mollie a pu être créé lors d'une tentative
  // précédente sans que son identifiant nous revienne. On le retrouve par la marque qu'on
  // y laisse (metadata.uid) plutôt que d'en créer un second — sinon la carte déjà
  // enregistrée resterait accrochée à un client orphelin.
  const trouverCustomer = async () => {
    if (customerId) return customerId;
    try {
      const liste = await mollieApi('/customers?limit=250', 'GET');
      const arr = (liste.ok && liste.data && liste.data._embedded && liste.data._embedded.customers) || [];
      const deja = arr.filter((c) => c && c.metadata && String(c.metadata.uid || '') === uid);
      if (deja.length) {
        deja.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
        console.log('clientCard: client Mollie retrouvé pour ' + uid + ' → ' + deja[0].id);
        return await memoriser(deja[0].id);
      }
    } catch (e) { console.warn('clientCard: recherche du client Mollie', e); }
    return '';
  };
  /* LIRE N'EST PAS CRÉER (21/09/2026). Relevé par l'éditeur dans son tableau de bord
     Mollie : une fiche client créée, aucune transaction, quelqu'un inscrit comme CLIENT
     qui n'a jamais rien commandé. La cause tient à ce que cette fonction faisait DEUX
     choses sous un seul nom — chercher, puis créer faute d'avoir trouvé — et que le
     simple AFFICHAGE de l'écran de paiement l'appelait « pour voir si Mollie connaît déjà
     ce client ». Tout visiteur de cet écran laissait donc son nom et son adresse chez
     notre prestataire de paiement, pour toujours, sans avoir rien demandé. La recherche
     est maintenant séparée de la création : on ne crée qu'au moment où l'on ENREGISTRE
     une carte, qui est le geste par lequel quelqu'un le demande. */
  const ensureCustomer = async () => {
    if (customerId) return customerId;
    const trouve = await trouverCustomer();
    if (trouve) return trouve;
    const body = {name: String(udoc.name || 'Client Ti-Services').slice(0, 100), metadata: {uid: uid}};
    const em = String(udoc.email || (request.auth.token && request.auth.token.email) || '').slice(0, 100);
    if (em) body.email = em;
    const cust = await mollieApi('/customers', 'POST', body);
    if (cust.ok && cust.data && cust.data.id) return await memoriser(cust.data.id);
    return customerId;
  };

  // La carte mémorisée = un mandat Mollie valide. Deux chemins, dans cet ordre :
  //   1. le mandat que Mollie nous a NOMMÉ à l'enregistrement (inscrit sur la fiche par le
  //      webhook) — la source sûre, qui ne dépend d'aucune recherche ;
  //   2. à défaut, le mandat valide le plus récent du client.
  // Le premier chemin existe parce que le second pouvait ne rien rendre : le client
  // validait son enregistrement auprès de sa banque et retrouvait « Aucune carte
  // mémorisée ».
  // On accepte AUSSI un mandat « pending ». Après une autorisation à 0,00 €, Mollie peut
  // ne le rendre « valid » qu'une fois sa vérification faite : le filtrer sans le dire
  // revenait à annoncer « Aucune carte » à quelqu'un qui venait de l'enregistrer. On le
  // remonte donc avec son état, et l'écran dit lequel des deux c'est.
  /* LA LECTURE DE LA CARTE VIT HORS D'ICI (`lireCarteMollie`), et la console l'appelle
     aussi : c'est ce qui garantit que les deux écrans ne pourront plus se contredire.
     On lui passe le client Mollie DÉJÀ résolu par ce qui précède, pour qu'elle ne
     recommence pas la recherche. */
  const readCard = async () => {
    const r = await lireCarteMollie(db, uid, {customerId: customerId});
    if (r.customerId && !customerId) customerId = r.customerId;
    return r.card;
  };

  // Peut-on proposer l'enregistrement ? On interrogeait l'API Methods avec un montant
  // nul ; sur ce compte elle répondait VIDE, et le bouton ne s'affichait donc jamais —
  // le client ne pouvait pas enregistrer sa carte, sans qu'aucune erreur soit visible.
  // On le propose désormais, et on ne le retire que si Mollie a réellement refusé une
  // fois, refus consigné (avec son motif) sur la fiche du client.
  const setupMethods = () => ['creditcard'];

  // DIAGNOSTIC. Trois causes plausibles ont été corrigées sans que l'enregistrement
  // aboutisse : il faut cesser de supposer et REGARDER. On renvoie ici, pour le seul
  // compte appelant et sur ses seules données, ce que Mollie répond vraiment — identifiant
  // client, mandat inscrit sur la fiche, et la liste des mandats avec leur état. Aucun
  // numéro de carte, aucune donnée d'un tiers.
  if (action === 'diag') {
    // Un diagnostic RAPPORTE un état, il n'en fabrique pas : ici non plus on ne crée rien.
    if (!customerId) { try { await trouverCustomer(); } catch (_) {} }
    const out = {customerId: customerId || '', mandatInscrit: String(udoc.mollieMandateId || ''),
      cardSetupAt: Number(udoc.mollieCardSetupAt) || 0, dernierRefus: String(udoc.cardSetupReason || ''),
      mandats: [], httpMandats: 0, erreur: ''};
    if (!customerId) { out.erreur = 'aucun client Mollie sur la fiche'; return out; }
    try {
      const r = await mollieApi('/customers/' + encodeURIComponent(customerId) + '/mandates?limit=50', 'GET');
      out.httpMandats = r.status || (r.ok ? 200 : 0);
      const arr = (r.ok && r.data && r.data._embedded && r.data._embedded.mandates) || [];
      out.mandats = arr.map((m) => ({id: String(m.id || ''), statut: String(m.status || ''),
        methode: String(m.method || ''), cree: String(m.createdAt || '').slice(0, 19),
        detail: !!(m.details && (m.details.cardNumber || m.details.cardLabel))}));
      if (!r.ok) out.erreur = 'Mollie a refusé la lecture des mandats (HTTP ' + out.httpMandats + ')';
      else if (!arr.length) out.erreur = 'Mollie ne rattache AUCUN mandat à ce client';
    } catch (e) { out.erreur = String((e && e.message) || e).slice(0, 160); }
    return out;
  }

  if (action === 'revoke') {
    const cur = await readCard();
    if (!cur || !cur.id) return {card: null, revoked: false, setupMethods: setupMethods()};
    // Mollie répond 204 sans corps : mollieApi renvoie {ok:true, data:null}.
    const del = await mollieApi('/customers/' + encodeURIComponent(customerId) + '/mandates/' + encodeURIComponent(cur.id), 'DELETE');
    // Le mandat nommé sur la fiche n'existe plus : sans ce nettoyage, la lecture suivante
    // irait interroger un mandat révoqué.
    if (del.ok && String(udoc.mollieMandateId || '') === cur.id) {
      udoc.mollieMandateId = '';
      try { await db.collection('users').doc(uid).set({mollieMandateId: ''}, {merge: true}); } catch (_) {}
    }
    return {card: await readCard(), revoked: !!del.ok, setupMethods: setupMethods()};
  }

  // ENREGISTREMENT AVANT TOUTE RÉSERVATION : Mollie accepte un « premier paiement » de
  // 0,00 € en carte — la carte est vérifiée (3-D Secure) et le mandat créé, SANS aucun
  // débit ni empreinte. Le client peut donc enregistrer sa carte dès l'inscription ;
  // elle sera proposée d'office à sa première commande.
  if (action === 'setup') {
    // Un client qui n'a encore rien commandé n'a pas de « client Mollie » : on le crée
    // ici, sinon l'enregistrement de la carte serait réservé à ceux qui ont déjà payé.
    await ensureCustomer();
    if (!customerId) return {checkoutUrl: null, error: 'setup_refused', reason: 'client Mollie non créé'};
    const returnUrl = String((request.data && request.data.returnUrl) || '').slice(0, 400);
    const appUrl = APP_URL.replace(/\/$/, '');
    const body = {
      amount: {currency: 'EUR', value: '0.00'},
      description: 'Ti-Services · enregistrement de votre carte',
      redirectUrl: /^https:\/\//.test(returnUrl) ? returnUrl : (appUrl + '/?card=1'),
      webhookUrl: 'https://europe-west1-t-service-prod.cloudfunctions.net/mollieWebhook',
      method: 'creditcard',            // seules la carte et PayPal acceptent le 0,00 €
      sequenceType: 'first',
      customerId: customerId,
      metadata: {clientUid: uid, cardSetup: true, produit: PRODUIT},
    };
      // Un seul essai, et en carte. Le repli qui laissait Mollie choisir la méthode pouvait
    // créer un mandat PayPal : il n'aurait pas porté l'empreinte d'une commande, et la
    // carte annoncée au client n'aurait pas existé. Un refus est désormais dit, pas
    // contourné par un moyen de paiement que le reste du parcours ne sait pas honorer.
    const out = await mollieApi('/payments', 'POST', body);
    if (!out.ok || !out.data) {
      // On remonte le motif Mollie (message technique sur NOTRE usage de l'API, aucune
      // donnée personnelle) : sans lui, l'échec est indiagnosticable côté exploitation.
      const d = out.data || {};
      const reason = String(d.detail || d.title || ('HTTP ' + (out.status || '?'))).slice(0, 160);
      console.warn('clientCard setup refusé', out.status, reason);
      // Refus CONSERVÉ mais pas bloquant : on garde la trace (motif, date) pour
      // l'exploitation, sans condamner le bouton. Un refus peut tenir à un réglage Mollie
      // qui change du jour au lendemain ; masquer définitivement l'enregistrement sur un
      // seul échec priverait le client d'une fonction redevenue disponible.
      try { await db.collection('users').doc(uid).set({cardSetupReason: reason, cardSetupAt: Date.now()}, {merge: true}); } catch (_) {}
      try {
        await sendMail(db, ADMIN_EMAIL, {
          subject: 'Enregistrement de carte refusé par Mollie',
          html: '<p>Un client a tenté d\'enregistrer sa carte (autorisation à 0,00 €) et Mollie a refusé.</p>'
            + '<ul><li><b>Client :</b> ' + escHtmlS(String(udoc.email || uid)) + '</li>'
            + '<li><b>Statut HTTP :</b> ' + escHtmlS(String(out.status || '?')) + '</li>'
            + '<li><b>Motif Mollie :</b> ' + escHtmlS(reason) + '</li></ul>'
            + '<p>Le bouton ne lui est plus proposé. Sa carte lui sera demandée à la réservation.</p>',
        });
      } catch (_) {}
      return {checkoutUrl: null, error: 'setup_refused', reason: reason};
    }
    const link = out.data._links && out.data._links.checkout && out.data._links.checkout.href;
    return {checkoutUrl: link || null, paymentId: String(out.data.id || '')};
  }
  // Aperçu : si la fiche ne porte pas encore d'identifiant, on va voir si Mollie connaît
  // déjà ce client — une carte enregistrée ne doit jamais rester invisible. On CHERCHE,
  // on ne crée pas : personne n'a rien demandé, il ouvre un écran.
  if (!customerId) { try { await trouverCustomer(); } catch (_) {} }
  return {card: await readCard(), setupMethods: setupMethods()};
});

/**
 * createClientPayment : pose l'EMPREINTE bancaire (autorisation Mollie, capture
 * manuelle) pour une demande. Le client passe par le parcours sécurisé Mollie ; RIEN
 * n'est débité — le débit réel n'a lieu qu'à la capture, déclenchée à la validation de
 * la prestation (settleCommission). Montant = total FIGÉ côté serveur (jamais une
 * valeur envoyée par le client) → « jamais plus que le montant annoncé ». Inerte si
 * Mollie n'est pas configuré (renvoie {simulated:true}) : la bêta continue de simuler.
 */
exports.createClientPayment = onCall({secrets: ['MOLLIE_ACCESS_TOKEN']}, async (request) => {
  const uid = request.auth && request.auth.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Connexion requise.');
  const reqId = ((request.data && request.data.reqId) || '').toString();
  const returnUrl = ((request.data && request.data.returnUrl) || '').toString();
  if (!reqId) throw new HttpsError('invalid-argument', 'reqId manquant.');
  if (!mollieApiConfigured()) return {simulated: true};

  const db = getFirestore();
  const snap = await db.collection('requests').doc(reqId).get();
  if (!snap.exists) throw new HttpsError('not-found', 'Demande introuvable.');
  const r = snap.data() || {};
  if (r.clientUid !== uid) throw new HttpsError('permission-denied', 'Demande d\u2019un autre compte.');
  /* ══ LE PRIX DES LIGNES SE VÉRIFIE CONTRE LE CATALOGUE QUI FAIT FOI ═══════════════
   * `montantsDemande` chiffre depuis `r.acts[].price`, que le NAVIGATEUR a écrit. Les
   * règles figent ces valeurs après acceptation (`prixKeys`) mais personne ne vérifiait
   * leur valeur d'ORIGINE. Tant qu'il n'y avait qu'une grille l'écart se voyait ; avec
   * un catalogue par personne, il faut une autorité — et c'est ici qu'elle sert, juste
   * avant que la carte soit autorisée.
   *
   * ON NE CORRIGE RIEN, ON REFUSE. Recalculer en silence prélèverait une somme que le
   * client n'a jamais vue à l'écran, ce qui est exactement ce qu'on protège.
   *
   * ET DANS LE DOUTE ON LAISSE PASSER : le serveur ne connaît les lignes de la grille
   * que si l'administrateur les a réglées (`settings/catalog`.`catalog`). Sans autorité,
   * on retombe sur ce qui se faisait hier — le minimum des deux chiffres — et on le DIT
   * dans le journal. Refuser à tort coûte un client qui paie. */
  /* UNE DEMANDE ADRESSÉE À QUELQU'UN QU'ON NE PEUT PAS COMMANDER SE REFUSE AVANT
     L'EMPREINTE, à l'acte comme à l'heure : hors grille sans carte, il n'a aucun prix
     (CATP.commandable, l'éditeur, 19/11/2026). Seulement tant qu'elle n'est pas acceptée
     — une prestation déjà prise se paie, quoi qu'il arrive. */
  if (!r.providerUid && r.preferredProviderUid) {
    let refus = false;
    try {
      const REGD = await reglagesCatalogueServeur(db);
      const ds = await db.collection('artisans').doc(String(r.preferredProviderUid)).get();
      const svcD = String(r.service || '');
      if (ds.exists && !CATP.commandable(ds.data() || {}, svcD, REGD.metier[svcD])) refus = true;
    } catch (e) { console.warn('createClientPayment contrôle du prestataire impossible reqId=' + reqId, e); }
    if (refus) {
      console.warn('createClientPayment PRESTATAIRE NON COMMANDABLE reqId=' + reqId + ' service=' + String(r.service || ''));
      throw new HttpsError('failed-precondition',
        'Ce prestataire ne propose pas encore ses prix pour ce service. Choisissez-en un autre.');
    }
  }
  if (Array.isArray(r.acts) && r.acts.length) {
    try {
      const REGV = await reglagesCatalogueServeur(db);
      const svcV = String(r.service || '');
      const proV = String(r.providerUid || r.preferredProviderUid || '');
      let art = null;
      if (proV) { const ds = await db.collection('artisans').doc(proV).get(); if (ds.exists) art = ds.data() || {}; }
      const grilleV = REGV.catalog[svcV];
      const faitFoi = CATP.catalogueQuiFaitFoi(art, svcV, grilleV, REGV.metier[svcV]);
      /* ON JUGE SUR L'UNION : son catalogue ET la grille. Une commande passée avant qu'il
         pose sa carte porte des lignes de la grille, et elle est légitime — sans cela, le
         jour de la mise en ligne, chaque commande en cours du parc aurait été refusée. */
      const connues = CATP.lignesConnues(faitFoi.lignes, grilleV);
      if (connues.length) {
        const v = CATP.prixAttendu(r.acts, connues);
        if (CATP.prixBloque(v)) {
          console.warn('createClientPayment PRIX REFUSÉ reqId=' + reqId + ' motif=' + v.motif
            + ' ecarts=' + JSON.stringify(v.ecarts).slice(0, 300));
          throw new HttpsError('failed-precondition',
            'Cette commande porte une prestation qui n\'est à aucun catalogue. Reprenez-la depuis le service.');
        }
        if (!v.ok) {
          // UN PRIX QUI A BOUGÉ APRÈS LA COMMANDE N'EST PAS UNE ANOMALIE : on le dit, on
          // ne bloque pas le paiement d'une prestation déjà faite. Voir `prixBloque`.
          console.log('createClientPayment prix différent du catalogue (non bloquant) reqId=' + reqId
            + ' motif=' + v.motif + ' ecarts=' + JSON.stringify(v.ecarts).slice(0, 300));
        }
      } else {
        console.log('createClientPayment prix non vérifiable (catalogue inconnu) reqId=' + reqId + ' service=' + svcV);
      }
    } catch (e) {
      if (e instanceof HttpsError) throw e;
      console.warn('createClientPayment vérification du prix impossible reqId=' + reqId, e);
    }
  }
  const MT = montantsDemande(r);
  const annonce = round2(Number(r.total) || 0);
  const amount = annonce > 0 ? annonce : MT.gross;
  if (!(amount > 0)) throw new HttpsError('failed-precondition', 'Montant invalide.');
  /* ══ LE MONTANT CONSENTI S'ÉCRIT, IL N'EST PLUS UN EFFET DE BORD DE L'EMPREINTE ════
   * `autoValidate` promet au client que le silence ne vaut accord QUE jusqu'à la somme
   * qu'il a vue — et son plafond était `molliePaymentAmount`, c'est-à-dire le montant de
   * l'empreinte. Une commande SANS empreinte (le client enregistre sa carte, cf.
   * `commandeCouverture`) rendait donc ce plafond INERTE : un total supérieur à ce qui
   * avait été annoncé pouvait être validé par son silence, puis prélevé hors session,
   * sans écran ni 3-D Secure. Le consentement doit donc être écrit pour lui-même.
   *
   * C'EST LE PLUS RESTRICTIF DES DEUX SOURCES, et c'est tout l'intérêt. `r.total` est ce
   * que l'ÉCRAN a montré (« jamais plus que X ») mais il est écrit par le navigateur ;
   * `MT.gross` est ce que le SERVEUR recalcule des champs que les règles protègent
   * désormais (`acts`, `options`, `boost`). Prendre le minimum fait qu'aucun des deux
   * côtés ne peut gonfler le plafond — ni un client qui s'annoncerait un gros total, ni
   * une dérive de formule qui en calculerait un. Le commentaire de cette fonction jurait
   * « total FIGÉ côté serveur » alors qu'elle lisait `r.total` : il devient vrai. */
  const consenti = (annonce > 0 && MT.gross > 0) ? round2(Math.min(annonce, MT.gross)) : round2(annonce || MT.gross);
  // Un écart se DIT : c'est soit une dérive entre les deux formules, soit un total
  // annoncé que le serveur ne retrouve pas. On ne choisit pas en silence.
  if (annonce > 0 && MT.gross > 0 && Math.abs(annonce - MT.gross) > 0.009) {
    console.warn('createClientPayment ÉCART annoncé/recalculé reqId=' + reqId
      + ' annonce=' + annonce + ' recalcul=' + MT.gross + ' → consenti=' + consenti);
  }
  try { await db.collection('requests').doc(reqId).set({totalConsenti: consenti, totalConsentiAt: Date.now()}, {merge: true}); } catch (e) {
    console.error('createClientPayment: montant consenti NON écrit reqId=' + reqId, e);
  }

  // Idempotence — mais SEULEMENT quand les fonds sont réellement retenus. Un paiement
  // « authorized » a bloqué la somme : on renvoie son lien, sûrement pas une seconde
  // empreinte. Un paiement resté « open » ou « pending » n'a rien bloqué, et son écran
  // de règlement ne vit qu'un temps : le resservir renvoyait le client sur un « page
  // not found » chez Mollie, sans aucun moyen d'en sortir. On l'annule et on repart sur
  // un lien neuf — aucun risque de double blocage, puisque rien n'était retenu.
  let empStatut = '';
  if (r.molliePaymentId) {
    const ex = await mollieApi('/payments/' + encodeURIComponent(r.molliePaymentId), 'GET');
    const st = (ex.ok && ex.data) ? ex.data.status : '';
    empStatut = st;
    if (st === 'authorized') {
      const link = ex.data._links && ex.data._links.checkout && ex.data._links.checkout.href;
      if (link) return {paymentId: ex.data.id, checkoutUrl: link, status: st, reused: true};
    }
    if (st === 'open' || st === 'pending') {
      try {
        if (ex.data.isCancelable) await mollieApi('/payments/' + encodeURIComponent(r.molliePaymentId), 'DELETE');
      } catch (_) {}
      console.log('Empreinte inaboutie remplacée reqId=' + reqId + ' (' + st + ')');
    }
  }

  /* TROIS REFUS DE LA BANQUE, ET ON S'ARRÊTE (l'éditeur, 23/11/2026). Une série de
     paiements refusés sur le même commerçant se remarque chez Mollie et chez les réseaux
     de cartes. Le client contacte sa banque, ou repasse commande avec une autre carte. */
  if (!RELP.tentativeCarteAdmise(r.refusCarteIds)) {
    console.warn('createClientPayment : ' + RELP.REFUS_CARTE_MAX + ' refus de la banque, plus de tentative reqId=' + reqId);
    throw new HttpsError('resource-exhausted', 'Votre banque a refusé ce paiement ' + RELP.REFUS_CARTE_MAX + ' fois.');
  }
  const appUrl = APP_URL.replace(/\/$/, '');
  const redirectUrl = returnUrl || (appUrl + '/?paid=' + encodeURIComponent(reqId));
  const webhookUrl = 'https://europe-west1-t-service-prod.cloudfunctions.net/mollieWebhook';
  // CARTE ENREGISTRÉE : on rattache un « client Mollie » (créé une seule fois et mémorisé
  // sur users/{uid}.mollieCustomerId). Au paiement suivant, la carte déjà utilisée est
  // proposée en un clic — le client ne la ressaisit plus.
  let customerId = '';
  try {
    const uref = db.collection('users').doc(uid);
    const usnap = await uref.get();
    const ud = (usnap.exists && usnap.data()) || {};
    customerId = ud.mollieCustomerId || '';
    if (!customerId) {
      const custBody = {name: (r.clientName || ud.name || 'Client Ti-Services').toString().slice(0, 100), metadata: {uid: uid}};
      const em = (ud.email || '').toString().slice(0, 100);
      if (em) custBody.email = em;
      const cust = await mollieApi('/customers', 'POST', custBody);
      if (cust.ok && cust.data && cust.data.id) {
        customerId = cust.data.id;
        try { await uref.set({mollieCustomerId: customerId}, {merge: true}); } catch (_) {}
      }
    }
  } catch (_) {}

  /* ══ UN SEUL ÉCRAN, ET C'EST CELUI QUI PORTE ══════════════════════════════════════
   * Mollie ne combine pas l'empreinte et la création du mandat (mesuré, cf. plus bas) :
   * la commande doit donc CHOISIR. `commandeCouverture` décide, cette fonction exécute.
   *
   * SANS MOYEN MÉMORISÉ → on enregistre la carte (0,00 € + 3-D Secure). Aucun débit,
   * aucune empreinte : le mandat est le seul des deux qui soit encore vivant le jour de
   * la prestation, et c'est lui que le règlement saura prélever (`reglementDecider` rend
   * « hors session » dès que l'empreinte ne porte rien). Le prestataire est payé par la
   * route posée sur ce prélèvement (`complementPayout`), comme pour un pourboire.
   *
   * AVEC UN MANDAT VALIDE → l'empreinte, comme avant. Elle ne coûte rien de plus et le
   * mandat reste le filet. */
  const MAND = await mandatDuClient(db, uid);
  const COUV = commandeCouverture({
    empreinte: {statut: empStatut},
    mandat: MAND.mandat,
    moisPrestation: String(r.dateISO || '').slice(0, 7),
    // `cardSetupStatus` est écrit par le serveur seul (webhook, rattrapage ; règles).
    enregistrementRefuse: String(r.cardSetupStatus || '') === 'failed',
    recurrente: !!SERIE.recurrencePropre(r.recurrence),
  });
  if (COUV.motif === 'carte-refusee') {
    // L'enregistrement raté avait noté « couverte par le mandat » : ce n'est plus vrai.
    try { await db.collection('requests').doc(reqId).set({couverturePar: 'empreinte', couvertureMotif: 'carte-refusee'}, {merge: true}); } catch (_) {}
    console.log('Commande ' + reqId + ' : enregistrement de carte refusé par la banque, empreinte du montant réel');
  }
  // Un enregistrement est DÉJÀ en cours (le client revient de sa banque, Mollie n'a pas
  // encore basculé le mandat en « valid ») : on ne lui redemande pas sa carte et on ne
  // pose pas d'empreinte par-dessus. Il attend, l'app interroge `orderPaymentCheck`.
  if (COUV.geste === 'attendre') return {geste: 'attendre', motif: COUV.motif};
  /* RIEN À DEMANDER — ET SURTOUT PAS UNE SECONDE EMPREINTE. Trouvé en éprouvant : le
   * garde-fou d'idempotence ci-dessus ne rend la main que s'il retrouve un LIEN de
   * règlement chez Mollie. Une empreinte « authorized » dont le lien a expiré — ce qui
   * arrive, l'écran de règlement ne vit qu'un temps — tombait donc jusqu'ici et faisait
   * poser une SECONDE empreinte, pendant que la première retient encore les fonds : deux
   * blocages sur la carte du client pour une seule commande. Maintenant qu'on lit l'état
   * avant de décider, il n'y a plus de raison de le faire. La demande est de toute façon
   * déjà ouverte (webhook), et `orderPaymentCheck` la rattrape sinon. */
  if (COUV.geste === 'rien') {
    console.log('createClientPayment : empreinte déjà autorisée reqId=' + reqId + ', rien à redemander');
    return {geste: 'rien', motif: COUV.motif, status: empStatut};
  }
  if (COUV.geste === 'carte') {
    if (!customerId) {
      console.warn('createClientPayment : pas de client Mollie, enregistrement impossible reqId=' + reqId);
    } else {
      const setup = await mollieApi('/payments', 'POST', {
        amount: {currency: 'EUR', value: '0.00'},
        description: 'Ti-Services · enregistrement de votre carte',
        redirectUrl: redirectUrl,
        webhookUrl: webhookUrl,
        method: 'creditcard',          // seule la carte accepte le 0,00 €
        sequenceType: 'first',         // c'est lui qui crée le mandat
        customerId: customerId,
        // `reqId` EST la nouveauté : jusqu'ici un enregistrement ne savait rien de la
        // commande, et le webhook n'avait donc aucun moyen d'ouvrir la demande aux
        // prestataires. Sans lui, la réservation resterait « à finaliser » pour toujours.
        metadata: {reqId: reqId, clientUid: uid, cardSetup: true, produit: PRODUIT},
      });
      const lien = setup.ok && setup.data && setup.data._links
        && setup.data._links.checkout && setup.data._links.checkout.href;
      if (setup.ok && setup.data && lien) {
        try {
          await db.collection('requests').doc(reqId).set({
            cardSetupPaymentId: String(setup.data.id || ''), cardSetupAt: Date.now(),
            couverturePar: 'mandat', couvertureMotif: COUV.motif,
          }, {merge: true});
        } catch (_) {}
        console.log('Commande ' + reqId + ' : enregistrement de carte demandé (' + COUV.motif + ')');
        return {geste: 'carte', checkoutUrl: lien, paymentId: String(setup.data.id || ''), motif: COUV.motif};
      }
      // UN REFUS NE BLOQUE PAS LA RÉSERVATION. Mollie a pu refuser le 0,00 € (réglage de
      // compte, méthode indisponible) : on retombe sur l'empreinte, qui est le
      // comportement d'hier, et on le DIT — sinon le client resterait devant une commande
      // qu'il ne peut pas finaliser, pour une cause qui n'est pas la sienne.
      const dd = (setup.data || {});
      const motifMollie = String(dd.detail || dd.title || ('HTTP ' + (setup.status || '?'))).slice(0, 160);
      console.warn('createClientPayment : enregistrement refusé reqId=' + reqId + ' → empreinte · ' + motifMollie);
      try {
        await sendMail(db, ADMIN_EMAIL, {
          subject: 'Enregistrement de carte refusé à la commande',
          html: '<p>Mollie a refusé l\'autorisation à 0,00 € au moment d\'une commande. La réservation s\'est poursuivie avec une EMPREINTE&nbsp;: elle expirera (7 jours sur Visa/Amex, 30 sur Mastercard).</p>'
            + '<ul><li><b>Demande :</b> ' + escHtmlS(reqId) + '</li>'
            + '<li><b>Motif Mollie :</b> ' + escHtmlS(motifMollie) + '</li></ul>'
            + '<p>Si la prestation est lointaine, le solde devra être prélevé hors session&nbsp;: sans mandat, il partira en lien de paiement.</p>',
        });
      } catch (_) {}
    }
  }

  // CARTE UNIQUEMENT, et c'est structurel. Tout le modèle repose sur trois choses que
  // seule la carte permet : autoriser sans débiter (l'empreinte), débiter plus tard à la
  // validation du client, et prélever hors session un pourboire ou des heures en plus.
  // Sans cette contrainte, le client se verrait proposer TOUTES les méthodes activées sur
  // le compte Mollie de Ti-Services — Mollie peut en ouvrir de nouvelles de son côté — et
  // une commande réglée autrement ferait tomber la garantie sans que personne le voie.
  const payBody = {
    amount: {currency: 'EUR', value: amount.toFixed(2)},
    description: ('Ti-Services \u00b7 ' + (r.serviceName || r.service || 'prestation')).toString().slice(0, 100),
    redirectUrl: redirectUrl,
    webhookUrl: webhookUrl,
    captureMode: 'manual',
    method: 'creditcard',
    metadata: {reqId: reqId, clientUid: uid, produit: PRODUIT},
  };
  if (customerId) payBody.customerId = customerId;
  // PAS de `sequenceType:'first'` ici. Mémoriser la carte et poser une empreinte (capture
  // manuelle) sont deux choses que Mollie ne combine pas : la demande passait, mais
  // l'écran de règlement s'ouvrait VIDE — et seulement au tout premier paiement d'un
  // client, donc au pire moment. L'empreinte ne fait qu'une chose : autoriser la somme.
  // La carte se mémorise par le chemin dédié (Profil → moyen de paiement, autorisation à
  // 0 €), qui crée un mandat propre ; le `customerId` suffit d'ailleurs à ce que Mollie
  // propose la carte déjà connue.
  const out = await mollieApi('/payments', 'POST', payBody);
  if (!out.ok || !out.data) throw new HttpsError('internal', 'Création du paiement Mollie échouée.');
  const pay = out.data;
  await db.collection('requests').doc(reqId).set({
    molliePaymentId: pay.id, molliePaymentStatus: pay.status || 'open', molliePaymentAmount: amount,
  }, {merge: true});
  const checkout = pay._links && pay._links.checkout && pay._links.checkout.href;
  return {paymentId: pay.id, checkoutUrl: checkout || null, status: pay.status || 'open'};
});

/**
 * mollieWebhook : Mollie POSTe l'id du paiement à chaque changement d'état. On
 * re-interroge Mollie (source de vérité) et on reflète l'état sur la demande. On ne
 * débite jamais ici : la capture se fait à la validation (settleCommission). On répond
 * toujours 200 pour éviter les relances en boucle de Mollie.
 */
exports.mollieWebhook = onRequest({secrets: ['MOLLIE_ACCESS_TOKEN']}, async (req, res) => {
  try {
    if (!mollieApiConfigured()) { res.status(200).send('ok'); return; }
    const id = (req.body && req.body.id) || (req.query && req.query.id) || '';
    if (!id) { res.status(400).send('missing id'); return; }
    const out = await mollieApi('/payments/' + encodeURIComponent(id), 'GET');
    if (out.ok && out.data) {
      const pay = out.data;
      const reqId = (pay.metadata && pay.metadata.reqId) || '';
      const genre = (pay.metadata && pay.metadata.kind) || '';
      // ENREGISTREMENT DE CARTE (autorisation à 0,00 €). Mollie confirme ici, et LUI SEUL
      // sait quel mandat vient d'être créé : il le donne sur le paiement. On l'inscrit
      // donc tout de suite sur la fiche du client, au lieu d'aller le redemander plus tard
      // en fouillant la liste des mandats — une recherche qui pouvait ne rien rendre et
      // laissait le client devant « Aucune carte mémorisée » alors qu'il venait de la
      // valider auprès de sa banque.
      if ((pay.metadata && pay.metadata.cardSetup) || genre === 'cardSetup') {
        const uid = String((pay.metadata && pay.metadata.clientUid) || '');
        if (uid && pay.status === 'paid') {
          const db = getFirestore();
          const patch = {mollieCardSetupAt: Date.now()};
          if (pay.customerId) patch.mollieCustomerId = String(pay.customerId);
          if (pay.mandateId) patch.mollieMandateId = String(pay.mandateId);
          try { await db.collection('users').doc(uid).set(patch, {merge: true}); } catch (_) {}
          console.log('Carte enregistrée uid=' + uid + ' mandat=' + (pay.mandateId || '(absent)'));
          // La carte vient d'arriver : tout supplément resté en souffrance (pourboire,
          // heures en plus, coup de pouce) se prélève maintenant, sans rien redemander.
          if (pay.mandateId) {
            try { await relancerComplements(db, uid); } catch (e) { console.warn('relance après carte', e); }
          }
          // Aucun mandat sur un paiement d'enregistrement réussi : anomalie côté Mollie,
          // le client croirait sa carte mémorisée sans qu'elle le soit. On le signale.
          /* ══ UN ENREGISTREMENT FAIT À LA COMMANDE OUVRE LA DEMANDE ══════════════════
           * Depuis que la commande peut demander la CARTE au lieu de l'empreinte
           * (`commandeCouverture`), ce paiement à 0,00 € est le geste qui finalise la
           * réservation. Sans cette branche, la demande resterait « à finaliser » —
           * invisible des prestataires — pour toujours : le client aurait enregistré sa
           * carte et n'aurait jamais de prestataire, sans que rien ne le dise.
           *
           * ON N'OUVRE QUE SI QUELQUE CHOSE COUVRE. Un enregistrement « paid » SANS
           * mandat (anomalie Mollie, signalée juste en dessous) ne mémorise aucune carte :
           * ouvrir la demande enverrait un prestataire travailler sur une commande que
           * rien ne pourra prélever. On la marque alors en échec, ce que l'écran du client
           * sait dire et reprendre.
           *
           * ET ON NE TOUCHE QU'À LA SIENNE, et seulement si elle attend encore : un
           * enregistrement refait depuis le Profil ne doit pas rouvrir une commande
           * annulée ni réécrire une prestation en cours. */
          const reqSetup = String((pay.metadata && pay.metadata.reqId) || '');
          if (reqSetup) {
            try {
              const rref = db.collection('requests').doc(reqSetup);
              const rs = await rref.get();
              const rr = rs.exists ? (rs.data() || {}) : null;
              const attend = rr && (rr.status === 'pending_payment' || rr.status === 'payment_failed');
              if (rr && rr.clientUid === uid && attend) {
                if (pay.mandateId) {
                  await rref.set({status: 'pending', couverturePar: 'mandat',
                    mollieMandateId: String(pay.mandateId), cardSetupStatus: 'paid'}, {merge: true});
                  console.log('Commande ' + reqSetup + ' ouverte au pool par enregistrement de carte');
                } else {
                  await rref.set({status: 'payment_failed', cardSetupStatus: 'sans-mandat'}, {merge: true});
                  console.warn('Commande ' + reqSetup + ' : enregistrement payé SANS mandat, demande non ouverte');
                }
              }
            } catch (e) { console.warn('mollieWebhook cardSetup → demande', e); }
          }
          if (!pay.mandateId) {
            try {
              await sendMail(db, ADMIN_EMAIL, {
                subject: 'Enregistrement de carte payé mais SANS mandat',
                html: '<p>Un client a validé l\'autorisation à 0,00 € (paiement <code>' + escHtmlS(String(pay.id || '')) + '</code>) mais Mollie n\'a rattaché aucun mandat.</p>'
                  + '<p>Sa carte ne sera donc pas proposée à la réservation. À vérifier dans le tableau de bord Mollie.</p>',
              });
            } catch (_) {}
          }
        }
        // L'ENREGISTREMENT A ÉCHOUÉ : la commande qui l'attendait doit le savoir. Sans
        // cela elle reste « à finaliser » en guettant un webhook qui ne viendra pas, et
        // le client n'a aucun moyen de reprendre.
        if (['failed', 'canceled', 'expired'].indexOf(String(pay.status || '')) >= 0) {
          const reqEchec = String((pay.metadata && pay.metadata.reqId) || '');
          const uidEchec = String((pay.metadata && pay.metadata.clientUid) || '');
          if (reqEchec) {
            try {
              const db2 = getFirestore();
              const rref2 = db2.collection('requests').doc(reqEchec);
              const rs2 = await rref2.get();
              const rr2 = rs2.exists ? (rs2.data() || {}) : null;
              if (rr2 && rr2.clientUid === uidEchec) await noterRefusCarte(rref2, pay);
              if (rr2 && rr2.clientUid === uidEchec && rr2.status === 'pending_payment') {
                await rref2.set({status: 'payment_failed', cardSetupStatus: String(pay.status || '')}, {merge: true});
                console.log('Commande ' + reqEchec + ' : enregistrement de carte ' + pay.status);
              }
            } catch (e) { console.warn('mollieWebhook cardSetup échec', e); }
          }
        }
        res.status(200).send('ok');
        return;
      }
      // SUPPLÉMENT (heures en plus, pourboire, coup de pouce ajouté après coup). C'est un
      // SECOND paiement, distinct de l'empreinte : il doit être traité avant le garde-fou
      // ci-dessous, qui écarte justement tout paiement autre que celui de la demande.
      // Tant qu'il n'est pas encaissé, sa part n'est PAS versée à l'artisan.
      if (reqId && genre === 'complement') {
        const db = getFirestore();
        const ref = db.collection('requests').doc(reqId);
        const snap = await ref.get();
        const r = snap.exists ? (snap.data() || {}) : {};
        if (r.complementPaymentId && r.complementPaymentId !== pay.id) { res.status(200).send('ok'); return; }
        if (pay.status === 'paid') {
          const montant = round2(Number((pay.amount && pay.amount.value) || r.complementAmount) || 0);
          // La commission de la PRESTATION a été retenue sur l'empreinte ; celle du
          // POURBOIRE se retient ici, sur le paiement qui le transporte. Elle couvre les
          // frais bancaires de ce second encaissement (reversé en entier, chaque
          // pourboire coûtait de l'argent à Ti-Services) — et la route ne porte plus
          // jamais 100 % du paiement.
          const commC = commissionDuComplement(r, montant);
          const netC = round2(Math.max(0, montant - commC));
          let verse = false; let orgId = '';
          try {
            orgId = r.mollieOrgId || (r.providerUid
              ? (await db.collection('artisans').doc(r.providerUid).get()).get('mollieOrgId') : '');
            if (orgId && netC > 0) {
              verse = await mollieRouteNet(pay.id, orgId, netC,
                'Ti-Services · supplément · ' + (r.serviceName || r.service || 'prestation'));
            }
          } catch (e) { console.warn('mollieWebhook complement route', e); }
          // LE MOTIF DU REFUS EST CONSERVÉ sur la demande (comme pour le net de la
          // mission) : « non reversé » sans explication fait chercher à l'aveugle, et le
          // net figé (`complementNet`) permet au rattrapage de re-router le bon montant.
          try {
            await ref.set({complementStatus: 'paye', complementPaidAt: Date.now(),
              complementCommission: commC, complementNet: netC,
              complementPayout: verse ? 'routed' : 'unrouted',
              complementPayoutIssue: verse ? '' : issueDuRefus(orgId),
              complementPayoutMotif: verse ? '' : (routeMotif() || '')}, {merge: true});
          } catch (_) {}
          try { await db.collection('ledger').doc(reqId).set({complementPayout: verse ? 'routed' : 'unrouted', complementNet: netC}, {merge: true}); } catch (_) {}
          /* LE SECOND PAIEMENT ENTRE AUX COMPTES DÈS QU'IL EST PAYÉ : c'est souvent la
             prestation entière (empreinte expirée). On relève les deux paiements tout de
             suite plutôt que d'attendre le rapprochement du lendemain. */
          try {
            const lg = await db.collection('ledger').doc(reqId).get();
            if (lg.exists) await recordMollieFee(db, reqId, String(r.molliePaymentId || ''), (lg.data() || {}).commissionAmount);
          } catch (_) {}
          if (!verse) {
            try {
              await sendMail(db, ADMIN_EMAIL, {
                subject: 'Supplément encaissé mais non reversé, ' + escHtmlS(r.serviceName || r.service || 'prestation'),
                html: '<p>Le supplément a bien été prélevé au client, mais le versement à l\'artisan n\'a pas pu être routé.</p>'
                  + '<ul><li><b>Demande :</b> ' + escHtmlS(reqId) + '</li>'
                  + '<li><b>Encaissé :</b> ' + eurTxt(montant) + '</li>'
                  + '<li><b>Net à reverser :</b> ' + eurTxt(netC) + (commC ? (' (commission pourboire ' + eurTxt(commC) + ')') : '') + '</li>'
                  + '<li><b>Cause :</b> ' + (orgId ? (routeMotif() ? escHtmlS(routeMotif()) : 'routage refusé par Mollie, sans explication') : 'aucune organisation Mollie connectée') + '</li></ul>'
                  + (IRR.refusDefinitif(routeMotif())
                    ? '<p><b>Refus définitif de Mollie :</b> ' + escHtmlS(IRR.REGLE_MOLLIE) + ' Console → Factures → «&nbsp;Versements prestataires bloqués&nbsp;» : libérer le paiement sur le solde Ti-Services, puis virer sa part à la main.</p>'
                    : '<p>L\'argent est en sécurité sur le solde plateforme. Console → Factures → «&nbsp;Versements prestataires bloqués&nbsp;»&nbsp;: réessayer, ou acter un virement manuel.</p>'),
              });
            } catch (_) {}
          }
          console.log('Supplément payé reqId=' + reqId + ' ' + montant + ' € (net ' + netC + '), versement ' + (verse ? 'ok' : 'à régulariser'));
        } else if (['failed', 'canceled', 'expired'].indexOf(pay.status) >= 0) {
          // Non encaissé : on le dit, et surtout on ne verse rien qu'on n'a pas.
          /* « failed » = LA BANQUE A REFUSÉ. On le retient, avec la carte refusée : le
             passage du matin ne reprélèvera plus seul (RELP.relanceDecider) ; seule une
             AUTRE carte relance. Un paiement sans mandat (un lien) ne nomme aucune carte :
             on GARDE alors celle d'avant — sans quoi la carte refusée passerait pour une
             nouvelle et serait reprélevée (relevé en relecture, 23/11/2026). Un lien
             expiré ou abandonné n'est pas un refus. Jamais d'écriture sur une demande
             supprimée : `set` la recréerait. */
          const refusB = pay.status === 'failed';
          const premierRefus = refusB && r.complementRefusBanque !== true;
          // Tout refus de la banque compte dans les trois de la commande (RELP).
          if (refusB) await noterRefusCarte(ref, pay);
          if (snap.exists) {
            try {
              await ref.set(Object.assign({complementStatus: 'echec'}, refusB ? {complementRefusBanque: true,
                complementRefusMandat: String(pay.mandateId || r.complementRefusMandat || ''), complementRefusAt: Date.now()} : {}), {merge: true});
            } catch (_) {}
          }
          // LE CLIENT EST PRÉVENU UNE FOIS, et on lui dit le seul geste qui règle : une
          // autre carte, qui relance le prélèvement d'elle-même (webhook d'enregistrement).
          if (premierRefus && snap.exists && r.clientUid) {
            const txtC = 'Votre banque a refusé le prélèvement de ' + eurTxt(Number(r.complementAmount) || 0)
              + ' pour votre prestation. Ouvrez Ti-Services et touchez « Régler maintenant », ou ajoutez une autre carte dans Profil → Moyen de paiement : le règlement se fera alors automatiquement.';
            try {
              const tokC = await userPushTokens(db, r.clientUid);
              if (tokC.length) {
                await pushMulticast(tokC, 'Paiement refusé par votre banque', txtC, '/',
                  (tok) => db.collection('users').doc(r.clientUid).update({pushTokens: FieldValue.arrayRemove(tok)}).catch(() => {}));
              }
            } catch (_) {}
            try {
              const mailC = String(((await db.collection('users').doc(r.clientUid).get()).data() || {}).email || '').trim();
              if (/.+@.+\..+/.test(mailC)) {
                await sendMail(db, mailC, {subject: 'Ti-Services · Paiement refusé par votre banque',
                  html: '<p>Bonjour,</p><p>' + escHtmlS(txtC) + '</p><p>L’équipe Ti-Services</p>',
                  cta: {label: 'Ouvrir Ti-Services', url: APP_URL.replace(/\/$/, '') + '/'}});
              }
            } catch (_) {}
          }
          try {
            await sendMail(db, ADMIN_EMAIL, {
              subject: 'Supplément NON encaissé, ' + escHtmlS(r.serviceName || r.service || 'prestation'),
              html: '<p>Le prélèvement du supplément a échoué (' + escHtmlS(pay.status || '') + ').</p>'
                + '<ul><li><b>Demande :</b> ' + escHtmlS(reqId) + '</li>'
                + '<li><b>Montant :</b> ' + eurTxt(Number(r.complementAmount) || 0) + '</li></ul>'
                + '<p>L\'artisan n\'a PAS été réglé de cette part. À voir avec le client.</p>',
            });
          } catch (_) {}
        }
        res.status(200).send('ok');
        return;
      }
      if (reqId) {
        const db = getFirestore();
        // Un paiement qui n'est PLUS celui de la demande ne doit plus parler en son nom.
        // Quand une tentative inaboutie est remplacée, Mollie nous notifie son annulation :
        // sans ce garde-fou, cette notification marquait la demande « paiement non abouti »
        // alors que le client était en train de régler la nouvelle — et l'écran repartait
        // en boucle sur « Réessayer ».
        try {
          const cur0 = await db.collection('requests').doc(reqId).get();
          const enCours = cur0.exists ? ((cur0.data() || {}).molliePaymentId || '') : '';
          if (enCours && enCours !== pay.id) {
            console.log('Webhook ignoré : paiement remplacé reqId=' + reqId + ' ' + pay.id + ' (' + (pay.status || '') + ')');
            res.status(200).send('ok');
            return;
          }
        } catch (_) {}
        const upd = {molliePaymentStatus: pay.status || ''};
        if (pay.status === 'authorized') upd.molliePaymentAuthorized = true;
        if (pay.status === 'paid') upd.molliePaymentCaptured = true;
        // VERROU PAIEMENT : une demande n'est ouverte aux prestataires (status 'pending')
        // qu'UNE FOIS la carte du client autorisée. Avant ça elle est en 'pending_payment'
        // (invisible du pool). Aucun prestataire ne peut donc accepter/réaliser une
        // prestation non garantie financièrement.
        if (pay.status === 'authorized' || pay.status === 'paid') {
          try {
            const cur = await db.collection('requests').doc(reqId).get();
            const st = cur.exists && (cur.data() || {}).status;
            // Ouverture au pool, y compris après une tentative précédente expirée (le client
            // a fini par autoriser sa carte). On n'ouvre jamais une demande déjà accept./réglée.
            if (st === 'pending_payment' || st === 'payment_failed') upd.status = 'pending';
          } catch (_) {}
        }
        // Empreinte expirée / annulée / échouée avant autorisation : la demande n'a jamais
        // été ouverte, on la marque pour purge côté client (elle ne partira jamais au pool).
        if (['expired', 'canceled', 'failed'].indexOf(pay.status) >= 0) {
          try {
            const cur = await db.collection('requests').doc(reqId).get();
            if (cur.exists && (cur.data() || {}).status === 'pending_payment') upd.status = 'payment_failed';
          } catch (_) {}
          await noterRefusCarte(db.collection('requests').doc(reqId), pay);
        }
        // NE JAMAIS RESSUSCITER UNE DEMANDE SUPPRIMÉE. `set(..., {merge:true})` CRÉE le
        // document quand il n'existe plus. Un client qui annule supprime sa demande ; si
        // l'empreinte Mollie s'autorisait ensuite — ce qui arrive, le webhook est différé —
        // la demande renaissait, sans statut, et le notificateur de création la traitait
        // comme « pending » : TOUS les prestataires étaient alertés d'une prestation
        // annulée, qu'aucun ne pouvait honorer. On écrit donc en `update`, qui échoue
        // proprement sur un document absent.
        try { await db.collection('requests').doc(reqId).update(upd); }
        catch (e) {
          if (e && e.code === 5) console.log('mollieWebhook : demande ' + reqId + ' supprimée (annulée), rien à mettre à jour');
          else console.warn('mollieWebhook update', e);
        }
      }
    }
    res.status(200).send('ok');
  } catch (e) { console.warn('mollieWebhook', e); res.status(200).send('ok'); }
});

// Départ SÉCURISÉ du parcours Mollie : fonction AUTHENTIFIÉE. Seul l'artisan connecté
// obtient un lien signé pour SA propre fiche (uid = request.auth.uid, jamais fourni par le
// client). Renvoie l'URL OAuth Mollie ; l'app y redirige. Remplace l'ancien endpoint public.
exports.mollieOnboardingLink = onCall({secrets: ['MOLLIE_CLIENT_ID', 'MOLLIE_CLIENT_SECRET', 'MOLLIE_ACCESS_TOKEN', 'MOLLIE_CLIENTS_TOKEN']}, async (request) => {
  const uid = request.auth && request.auth.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Connexion requise.');
  if (!mollieOAuthConfigured()) throw new HttpsError('failed-precondition', 'Mollie non configuré.');
  /* UNE SEULE PORTE, DEUX SOURCES. Le prestataire n'a qu'un bouton, et c'est celui-là : ce
   * qui change est ce qu'il trouve derrière. Si la console lui a préparé un client link —
   * son compte Mollie est déjà rempli de ses informations et n'attend que son identité —
   * c'est ce lien-là qui s'ouvre. Sinon le lien d'autorisation d'aujourd'hui, qui relie un
   * compte Mollie EXISTANT. Un second bouton côté prestataire l'obligerait à savoir laquelle
   * des deux situations est la sienne, et c'est exactement ce qu'on lui retire. */
  /* ET IL PEUT DEMANDER LE CHEMIN QUI RELIE, quoi qu'on ait préparé pour lui.
   * CE QU'ON NE SAIT PAS : si Mollie, sur un lien préparé, reconnaît un compte EXISTANT et
   * l'autorise — ou s'il en crée un SECOND, préremplis. Sa documentation est hors d'atteinte
   * depuis ce conteneur et son code publié n'en dit rien (relevé, y compris dans ses
   * épreuves). C'est le seul cas où se tromper coûte deux comptes Mollie pour un prestataire,
   * dont un seul reçoit les versements. On ne devine donc pas : on laisse la porte qui RELIE
   * à un toucher, nommée, et le prestataire — qui est le seul à savoir s'il a déjà un compte
   * — la prend. Ce paramètre ne peut que RESTREINDRE (il redemande le chemin d'hier) : l'uid
   * vient toujours de l'authentification, jamais du client. */
  const forcer = String((request.data && request.data.voie) || '') === 'autorisation';
  let href = '';
  if (!forcer) try {
    const db0 = getFirestore();
    const a = (await db0.collection('artisans').doc(uid).get()).data() || {};
    if (!a.mollieOrgId) {
      href = String(a.mollieClientLinkHref || '');
      /* UN LIEN PÉRIMÉ NE SE SERT PAS, IL SE REFAIT. Trente jours passent vite quand on
       * n'est pas pressé d'ouvrir un compte de paiement, et l'adresse morte rendrait
       * exactement l'écran sans issue que ce travail a supprimé. On en refabrique un depuis
       * la fiche et le pays DÉJÀ confirmé ; si quoi que ce soit manque ou si Mollie refuse,
       * on retombe sur l'autorisation — le chemin d'hier, qui marche toujours. Ce n'est
       * jamais pire qu'avant, et c'est pour cela que ce rattrapage peut vivre ici, dans un
       * geste du prestataire. */
      if (href && !clientLinkFrais(a.mollieClientLinkAt, Date.now())) {
        href = '';
        const paysGarde = String(a.mollieClientLinkPays || '').trim();
        if (paysGarde) {
          const P = clientLinkProposition(a, paysGarde, 'fr_FR');
          if (P.pret) {
            const out = await mollieCreerClientLink(P.charge);
            if (out.ok) {
              href = out.href;
              try {
                await db0.collection('artisans').doc(uid).set({mollieClientLinkHref: out.href,
                  mollieClientLinkId: out.id, mollieClientLinkAt: Date.now(),
                  mollieClientLinkPays: paysGarde}, {merge: true});
              } catch (e2) { console.warn('mollieOnboardingLink refait écriture', e2); }
            } else { console.warn('mollieOnboardingLink refait refusé :', out.raison); }
          }
        }
      }
    }
  } catch (e) { console.warn('mollieOnboardingLink fiche', e); }
  // CE QU'ON NE SAIT PAS LIRE NE FERME RIEN : fiche illisible, lien absent, on repart sur
  // l'autorisation. Le prestataire ne reste jamais devant un bouton sans issue.
  if (href.indexOf('https://') === 0) return {url: mollieLienClient(href, uid, 'auto'), voie: 'client-link'};
  const url = MOLLIE_AUTHORIZE +
    '?client_id=' + encodeURIComponent(process.env.MOLLIE_CLIENT_ID) +
    '&redirect_uri=' + encodeURIComponent(MOLLIE_RETURN_URL) +
    '&state=' + encodeURIComponent(signMollieState(uid)) +
    '&scope=' + encodeURIComponent(MOLLIE_SCOPES.join(' ')) +
    // approval_prompt=force : Mollie affiche TOUJOURS l'écran de consentement. L'artisan voit
    // explicitement quelle organisation il relie (et peut annuler / changer de compte) au lieu
    // d'une validation silencieuse qui reliait par erreur le compte déjà ouvert sur l'appareil.
    '&response_type=code&approval_prompt=force';
  return {url: url, voie: 'autorisation'};
});

// PONT DE COMPATIBILITÉ : ancien départ public (uid en clair), désormais abandonné pour la
// sécurité. On IGNORE totalement le paramètre `uid` (non fiable) et on renvoie l'utilisateur
// dans l'app avec le drapeau `?mollie=start`. L'app (version à jour, rechargée depuis le
// réseau car c'est une navigation) relance alors le parcours par la fonction AUTHENTIFIÉE
// `mollieOnboardingLink` — seule à pouvoir produire un lien signé pour la fiche de l'artisan
// CONNECTÉ. Sans ce pont, les clients encore en cache (ancienne version) qui pointaient vers
// cet endpoint retombaient bêtement sur l'accueil sans jamais atteindre Mollie.
exports.mollieOnboardingStart = onRequest((req, res) => {
  res.redirect(302, MOLLIE_APP_RETURN + '?mollie=start');
});

/**
 * mollieOnboardingReturn : retour du parcours Mollie. On échange le `code` contre un
 * jeton, on lit l'organisation connectée de l'artisan et on l'enregistre sur sa fiche
 * (mollieOrgId + mollieStatus). Puis on renvoie l'artisan dans l'app.
 * Inerte tant que Mollie n'est pas configuré.
 */
exports.mollieOnboardingReturn = onRequest({secrets: ['MOLLIE_CLIENT_ID', 'MOLLIE_CLIENT_SECRET', 'MOLLIE_ACCESS_TOKEN', SMTP_PASS]}, async (req, res) => {
  if (!mollieOAuthConfigured()) { res.status(503).json({error: 'Mollie non configuré'}); return; }
  const code = (req.query.code || '').toString();
  // Le `state` DOIT être un jeton signé par notre serveur (mollieOnboardingLink). Sinon on
  // refuse : impossible de lier une organisation Mollie à un uid forgé par un tiers.
  const uid = verifyMollieState(req.query.state);
  if (!code || !uid) { res.redirect(302, MOLLIE_APP_RETURN + (code ? '?mollie=error' : '')); return; }
  try {
    const redirectUri = MOLLIE_RETURN_URL;
    const basic = Buffer.from(process.env.MOLLIE_CLIENT_ID + ':' + process.env.MOLLIE_CLIENT_SECRET).toString('base64');
    const tokRes = await fetch(MOLLIE_TOKEN, {
      method: 'POST',
      headers: {'Authorization': 'Basic ' + basic, 'Content-Type': 'application/x-www-form-urlencoded'},
      body: 'grant_type=authorization_code&code=' + encodeURIComponent(code) + '&redirect_uri=' + encodeURIComponent(redirectUri),
    });
    if (!tokRes.ok) { console.warn('mollie token', tokRes.status, await tokRes.text()); res.redirect(302, MOLLIE_APP_RETURN + '?mollie=error'); return; }
    const tok = await tokRes.json();
    // Lit l'organisation connectée avec le jeton d'accès obtenu.
    const orgRes = await fetch(MOLLIE_API + '/organizations/me', {headers: {'Authorization': 'Bearer ' + tok.access_token}});
    const org = orgRes.ok ? await orgRes.json() : {};
    const orgId = org.id || '';
    // GARDE-FOU anti-liaison croisée : l'artisan était connecté au compte Mollie de la
    // PLATEFORME (Ti-Services/CCS) → l'OAuth a renvoyé NOTRE organisation. On REFUSE : ne
    // rien enregistrer, ne jamais marquer « actif », et renvoyer un message explicite pour
    // qu'il se déconnecte de ce compte Mollie et recommence avec le SIEN.
    const platformOrg = await molliePlatformOrgId();
    if (orgId && platformOrg && orgId === platformOrg) {
      console.warn('mollieOnboardingReturn: liaison REFUSÉE (compte plateforme CCS) pour uid', uid);
      res.redirect(302, MOLLIE_APP_RETURN + '?mollie=platform');
      return;
    }
    // « active » = dossier Mollie réellement terminé (identité + IBAN vérifiés). Sinon
    // « pending ». Mais accepter une mission ne demande QUE l'autorisation d'encaisser
    // (mollieCanWork) : Mollie ne finit sa vérification qu'après une première transaction,
    // exiger le dossier complet enfermerait l'artisan dans un cercle sans issue.
    const ready = orgId ? await mollieOnboardingReady(tok.access_token) : {ok: false, status: 'needs-data', dashboard: ''};
    /* ON POSE CE QU'ON SAIT, PENDANT QUE MOLLIE L'ACCEPTE ENCORE. Les données d'onboarding
     * ne prennent effet que tant que le dossier est `needs-data` — au-delà, Mollie les
     * ignore, et il est inutile d'appeler. C'est donc ICI, à l'instant où elle revient de
     * l'autorisation, et nulle part ailleurs.
     * ET CE N'EST PAS UNE ÉCRITURE À SA PLACE : Mollie n'écrase jamais ce qu'un marchand a
     * saisi lui-même, et tout ce qu'on pose lui est montré dans son tableau de bord, où
     * elle peut le changer. On lui épargne trois recopies, on ne décide pas pour elle. */
    if (orgId && ready.status === 'needs-data') {
      try {
        const fiche = (await getFirestore().collection('artisans').doc(uid).get()).data() || {};
        const prof = onboardingProfil(fiche, TI_SITE);
        const pose = await mollieSoumettreProfil(tok.access_token, prof);
        if (!pose.ok) console.warn('mollieOnboardingReturn profil non posé :', pose.raison);
      } catch (e3) { console.warn('mollieOnboardingReturn profil', e3); }
    }
    const db = getFirestore();
    // Fiche AVANT écriture : ce chemin est le premier à voir un compte déjà vérifié
    // (« active » dès la liaison). Sans lecture préalable, il consommait la transition —
    // ni notification « paiements activés », ni rattrapage des versements en attente,
    // et les synchros suivantes ne pouvaient plus les déclencher (prevStatus déjà actif).
    let avant = {};
    try { avant = (await db.collection('artisans').doc(uid).get()).data() || {}; } catch (_) {}
    const patch = {
      mollieOrgId: orgId,
      mollieStatus: (orgId && ready.ok) ? 'active' : 'pending',
      mollieOnboardingStatus: ready.status,
      mollieCanPay: ready.canPay !== false,
      mollieCanSettle: ready.canSettle !== false,
      mollieCanWork: !!(orgId && ready.canPay === true),
      mollieDashboardUrl: ready.dashboard || '',
      mollieOnboardedAt: FieldValue.serverTimestamp(),
    };
    if (orgId && ready.ok && avant.mollieActiveNotified !== true) patch.mollieActiveNotified = true;
    await db.collection('artisans').doc(uid).set(patch, {merge: true});
    if (orgId && ready.ok && avant.mollieActiveNotified !== true) {
      try { await notifyArtisanMollieActivated(db, uid); } catch (e) { console.warn('return notify', e && e.message); }
    }
    if (orgId && ready.canSettle === true) {
      try { await rerouteArtisanPayouts(db, uid, orgId); } catch (e) { console.warn('return reroute', e && e.message); }
    }
    // Refresh-token conservé CÔTÉ SERVEUR UNIQUEMENT (collection verrouillée, illisible par
    // le client) : permet de re-vérifier le statut plus tard — l'artisan finit souvent sa
    // vérification Mollie APRÈS être revenu dans l'app (statut « in-review » au retour).
    if (tok.refresh_token) {
      try { await db.collection('mollieTokens').doc(uid).set({refresh: tok.refresh_token, updatedAt: FieldValue.serverTimestamp()}, {merge: true}); } catch (_) {}
    }
    // ANTI-BOUCLE. Après consentement, le parcours OAuth peut rebondir aussitôt : sans
    // ce garde-fou, un artisan au dossier incomplet retombait en boucle sur son profil
    // Ti-Services sans jamais pouvoir finir. Désormais :
    //  - completed  -> retour app « activé » ;
    //  - needs-data -> redirection vers la page Mollie de COMPLÉTION (dashboard hébergé)
    //                  pour qu'il saisisse ses informations manquantes ;
    //  - in-review  -> Mollie vérifie, rien à faire : retour app « en vérification ».
    // La mise à jour du statut est ensuite captée par le webhook onboarding, le balayage
    // planifié (15 min) et la re-vérification à l'ouverture de l'écran paiements.
    if (orgId && ready.ok) {
      res.redirect(302, MOLLIE_APP_RETURN + '?mollie=active');
    } else if (ready.status === 'needs-data' && ready.dashboard) {
      res.redirect(302, ready.dashboard);
    } else {
      res.redirect(302, MOLLIE_APP_RETURN + '?mollie=pending');
    }
  } catch (e) { console.warn('mollieOnboardingReturn', e); res.redirect(302, MOLLIE_APP_RETURN + '?mollie=error'); }
});

/**
 * mollieCheckStatus : re-vérifie l'onboarding Mollie de l'artisan connecté et met à jour
 * sa fiche (mollieStatus 'active' UNIQUEMENT si l'onboarding est réellement « completed »).
 * Appelée par l'app quand le prestataire ouvre son écran « paiements » ou revient du
 * parcours Mollie : indispensable car la vérification Mollie se termine souvent APRÈS le
 * retour dans l'app. Utilise le refresh-token conservé côté serveur. Fail-safe : en cas
 * de doute, on laisse « pending » (l'artisan reste bloqué à l'acceptation).
 */
exports.mollieCheckStatus = onCall({secrets: ['MOLLIE_CLIENT_ID', 'MOLLIE_CLIENT_SECRET', 'MOLLIE_ACCESS_TOKEN', SMTP_PASS]}, async (request) => {
  const uid = request.auth && request.auth.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Connexion requise.');
  if (!mollieOAuthConfigured()) return {status: 'unconfigured', active: false};
  const db = getFirestore();
  const res = await syncArtisanMollie(db, uid);
  return res || {status: 'unknown', active: false};
});

/**
 * mollieOnboardingWebhook : TEMPS RÉEL. Mollie appelle cette URL dès que le statut
 * d'onboarding d'une organisation connectée change (dossier validé, refusé, infos
 * requises). On re-synchronise l'artisan concerné SUR-LE-CHAMP → l'alerte (ou la bonne
 * nouvelle) part à la seconde, sans que l'artisan ait à rouvrir l'app.
 *
 * À CONFIGURER UNE FOIS côté Mollie : dans les réglages de l'application Mollie Connect,
 * renseigner l'URL de webhook « onboarding » :
 *   https://europe-west1-t-service-prod.cloudfunctions.net/mollieOnboardingWebhook
 * Répond toujours 200 (comme le webhook paiement) pour éviter les relances en boucle.
 */
exports.mollieOnboardingWebhook = onRequest({secrets: ['MOLLIE_CLIENT_ID', 'MOLLIE_CLIENT_SECRET', 'MOLLIE_ACCESS_TOKEN', SMTP_PASS]}, async (req, res) => {
  try {
    if (!mollieOAuthConfigured()) { res.status(200).send('ok'); return; }
    const db = getFirestore();
    // Mollie transmet l'identifiant de l'organisation concernée (selon les intégrations :
    // body.id / body.organizationId / query). On l'utilise pour cibler l'artisan.
    const orgId = ((req.body && (req.body.id || req.body.organizationId)) ||
                   (req.query && (req.query.id || req.query.organizationId)) || '').toString();
    if (orgId) {
      const q = await db.collection('artisans').where('mollieOrgId', '==', orgId).limit(1).get();
      if (!q.empty) { try { await syncArtisanMollie(db, q.docs[0].id); } catch (e) { console.warn('onboardingWebhook sync', e); } }
    } else {
      // Pas d'organisation identifiée dans l'appel : par sécurité, on re-synchronise tous
      // les dossiers encore en attente (petit volume tant que le réseau démarre).
      const pend = await db.collection('artisans').where('mollieStatus', '==', 'pending').get();
      for (const d of pend.docs) { if ((d.data() || {}).mollieOrgId) { try { await syncArtisanMollie(db, d.id); } catch (_) {} } }
    }
    res.status(200).send('ok');
  } catch (e) { console.warn('mollieOnboardingWebhook', e); res.status(200).send('ok'); }
});

/**
 * mollieOnboardingSweep : FILET DE SÉCURITÉ planifié. Même si le webhook n'était pas
 * configuré (ou manquait un événement), on re-vérifie régulièrement les dossiers Mollie
 * encore « en attente » et on notifie tout changement. Garantit qu'aucun artisan ne
 * reste bloqué en silence. Volume faible → coût négligeable.
 */
/* ── Rappel 1 h avant : push au prestataire pour chaque mission acceptée qui
   démarre dans l'heure (balayage toutes les 15 min, heure de Saint-Barthélemy). ── */
exports.missionReminders = onSchedule({schedule: 'every 15 minutes', secrets: [SMTP_PASS]}, async () => {
  const db = getFirestore();
  const nowMs = Date.now();
  // Aujourd'hui ET demain en heure locale (une mission de 00:30 se rappelle la veille à 23:30).
  const dayISO = (ms) => new Date(ms - 4 * 3600 * 1000).toISOString().slice(0, 10);
  const days = [dayISO(nowMs), dayISO(nowMs + 24 * 3600 * 1000)];
  const snap = await db.collection('requests').where('status', '==', 'accepted').where('dateISO', 'in', days).get();
  for (const doc of snap.docs) {
    const r = doc.data() || {};
    if (r.reminded1h || !r.providerUid) continue;
    const slot = /^\d{1,2}:\d{2}$/.test(r.acceptedSlot || '') ? r.acceptedSlot : (/^\d{1,2}:\d{2}$/.test(r.slot || '') ? r.slot : null);
    if (!slot || r.unit === 'j') continue;
    const startMs = Date.parse(r.dateISO + 'T' + (slot.length < 5 ? '0' : '') + slot + ':00-04:00');
    const delta = startMs - nowMs;
    if (!(delta > 0 && delta <= 60 * 60 * 1000)) continue;
    // PRESTATAIRE : push, et REPLI E-MAIL s'il n'a aucun appareil — avant, le drapeau
    // reminded1h était posé AVANT l'envoi : un artisan sans jeton perdait son rappel
    // pour toujours, sans même une trace.
    try {
      const u = (await db.collection('users').doc(r.providerUid).get()).data() || {};
      const tokens = (u.notifOn === false) ? [] : (u.pushTokens || []);
      const first = (((r.clientName || '').trim().split(/\s+/)[0]) || 'votre client');
      const where = (r.locationMode === 'salon') ? 'dans votre salon' : ('à ' + (r.zone || 'Saint-Barthélemy'));
      const corps = slot + ', ' + first + ' ' + where + '.';
      if (tokens.length) {
        await pushMulticast(tokens, 'Dans 1 h · ' + (r.serviceName || 'Mission'), corps, '/?open=promissions',
          (tok) => db.collection('users').doc(r.providerUid).update({ pushTokens: FieldValue.arrayRemove(tok) }), 'ti-rappel-' + doc.id);
      } else if (u.email) {
        await sendMail(db, u.email, {
          subject: 'Dans 1 h · ' + (r.serviceName || 'Mission') + ', ' + slot,
          html: '<p>Rappel : votre mission « ' + escHtmlS(r.serviceName || 'Mission') + ' » commence à ' + escHtmlS(slot) + ' (' + escHtmlS(corps) + ').</p>',
        });
      }
      // CLIENT : lui aussi a rendez-vous — il n'avait AUCUN rappel.
      if (r.clientUid) {
        const ctokens = await userPushTokens(db, r.clientUid);
        const qui = (r.providerName || 'Votre prestataire').toString().slice(0, 60);
        await pushMulticast(ctokens, 'Dans 1 h · ' + (r.serviceName || 'votre prestation'),
          slot + ', ' + qui + ' arrive comme prévu.', '/?open=wallet&r=' + doc.id,
          (tok) => db.collection('users').doc(r.clientUid).update({ pushTokens: FieldValue.arrayRemove(tok) }), 'ti-rappel-' + doc.id);
      }
      await doc.ref.update({ reminded1h: true });
      console.log('Rappel 1 h envoyé pour ' + doc.id);
    } catch (e) { console.warn('missionReminders', doc.id, e); }
  }
  /* LE POINTAGE OUBLIÉ (l'éditeur, 25/11/2026 : « on relance 1 h après le manque de
     pointage »). La règle est dans `relance-pointage.js` ; ici on lit, on envoie, et on
     note la relance pour ne jamais la refaire. Hier ET aujourd'hui : une mission du soir
     se termine après minuit. */
  const veille = [dayISO(nowMs - 24 * 3600 * 1000), dayISO(nowMs)];
  for (const st of ['accepted', 'working', 'done_pro']) {
    let docs = [];
    try { docs = (await db.collection('requests').where('status', '==', st).where('dateISO', 'in', veille).get()).docs; }
    catch (e) { console.warn('missionReminders pointage lecture', st, e); continue; }
    for (const doc of docs) {
      const r = doc.data() || {};
      const msDe = (v) => (v && v.toMillis) ? v.toMillis() : (Number(v) || 0);
      const geste = RPT.relancePointageDecider(Object.assign({}, r, {workingAtMs: msDe(r.workingAt), doneProAtMs: msDe(r.doneProAt)}), nowMs);
      if (!geste) continue;
      if (geste === 'validation') {
        // AU CLIENT : la prestation est terminée depuis 1 h et il n'a pas validé.
        if (!r.clientUid) continue;
        try {
          const svc = (r.serviceName || 'votre prestation').toString().slice(0, 60);
          const qui = (((r.providerName || '').trim().split(/\s+/)[0]) || 'Votre prestataire');
          const titre = 'Validez votre prestation · ' + svc;
          const corps = qui + ' a terminé. Tout s’est bien passé ? Validez dans l’app, ou signalez un souci.';
          const u = (await db.collection('users').doc(r.clientUid).get()).data() || {};
          const tokens = (u.notifOn === false) ? [] : (u.pushTokens || []);
          if (tokens.length) {
            await pushMulticast(tokens, titre, corps, '/?open=' + encodeURIComponent(doc.id),
              (tok) => db.collection('users').doc(r.clientUid).update({ pushTokens: FieldValue.arrayRemove(tok) }), 'ti-valider-' + doc.id);
          } else if (u.email) {
            await sendMail(db, u.email, { subject: 'Ti-Services · ' + titre, html: '<p>' + escHtmlS(corps) + '</p>' });
          }
          await doc.ref.update({ relanceValidationAt: FieldValue.serverTimestamp() });
          console.log('Relance de validation envoyée au client pour ' + doc.id);
        } catch (e) { console.warn('missionReminders validation', doc.id, e); }
        continue;
      }
      if (!r.providerUid) continue;
      try {
        const svc = (r.serviceName || 'Mission').toString().slice(0, 60);
        const first = (((r.clientName || '').trim().split(/\s+/)[0]) || 'le client');
        const titre = geste === 'demarrage' ? ('Mission démarrée ? · ' + svc) : ('Mission terminée ? · ' + svc);
        const corps = geste === 'demarrage'
          ? ('Appuyez sur « Démarrer » dans l’app, ' + first + ' vous attend.')
          : ('Appuyez sur « Terminer » pour que ' + first + ' valide et que vous soyez payé.');
        const u = (await db.collection('users').doc(r.providerUid).get()).data() || {};
        const tokens = (u.notifOn === false) ? [] : (u.pushTokens || []);
        if (tokens.length) {
          await pushMulticast(tokens, titre, corps, '/?open=promissions',
            (tok) => db.collection('users').doc(r.providerUid).update({ pushTokens: FieldValue.arrayRemove(tok) }), 'ti-pointage-' + doc.id);
        } else if (u.email) {
          await sendMail(db, u.email, { subject: titre, html: '<p>' + escHtmlS(corps) + '</p>' });
        }
        await doc.ref.update(geste === 'demarrage' ? { relanceDemarrageAt: FieldValue.serverTimestamp() } : { relanceFinAt: FieldValue.serverTimestamp() });
        console.log('Relance de pointage (' + geste + ') envoyée pour ' + doc.id);
      } catch (e) { console.warn('missionReminders pointage', doc.id, e); }
    }
  }
});

/* ══ LES PASSAGES D'UNE COMMANDE RÉCURRENTE ══════════════════════════════════════════
   (l'éditeur, 25/11/2026). La règle est dans `serie-recurrente.js` ; ici on lit, on crée,
   on recopie l'adresse privée. Une série ne produit des passages que si :
   - elle est active (`serieEtat`) ;
   - un prestataire s'y est engagé (la commande d'origine a été acceptée) ;
   - le client a une carte enregistrée VALIDE : chaque passage se prélève dessus, après
     sa validation, comme tout règlement sans empreinte (`reglementDecider`).
   Chaque passage a un identifiant par jour (`SERIE.idPassage`) et se CRÉE (create) :
   deux passages du même jour sont impossibles, même si deux balayages se croisent. */
const jourSbh = (ms) => new Date(ms - 4 * 3600 * 1000).toISOString().slice(0, 10);
async function genererPassagesDeLaSerie(db, parentDoc, maintenant) {
  const r = parentDoc.data() || {};
  const bilan = {crees: 0, motif: ''};
  if (!SERIE.recurrencePropre(r.recurrence)) { bilan.motif = 'sans-rythme'; return bilan; }
  if (!r.providerUid) { bilan.motif = 'sans-prestataire'; return bilan; }
  const M = await mandatDuClient(db, r.clientUid);
  if (!(M.mandat && M.mandat.statut === 'valid')) { bilan.motif = 'sans-carte'; return bilan; }
  const deja = (await db.collection('requests').where('serieId', '==', parentDoc.id).get()).docs
    .map((d) => String((d.data() || {}).dateISO || ''));
  const dates = SERIE.passagesACreer({recurrence: r.recurrence, etat: r.serieEtat,
    aujourdhui: jourSbh(maintenant), existants: deja});
  if (!dates.length) return bilan;
  let prive = null;
  try { const pd = await parentDoc.ref.collection('private').doc('details').get(); prive = pd.exists ? (pd.data() || null) : null; } catch (_) {}
  for (const d of dates) {
    const ref = db.collection('requests').doc(SERIE.idPassage(parentDoc.id, d));
    try {
      await ref.create(Object.assign(SERIE.passageDepuis(r, d, parentDoc.id), {
        createdAt: FieldValue.serverTimestamp(), acceptedAt: FieldValue.serverTimestamp(),
        couverturePar: 'mandat', couvertureMotif: 'serie',
      }));
      if (prive) { try { await ref.collection('private').doc('details').set(prive, {merge: true}); } catch (e) { console.warn('serie privé', ref.id, e); } }
      bilan.crees++;
    } catch (e) {
      // ALREADY_EXISTS : un autre balayage l'a créé — c'est le but de `create`.
      if (!(e && (e.code === 6 || /already exists/i.test(String(e.message || ''))))) console.warn('serie création', ref.id, e);
    }
  }
  return bilan;
}
exports.genererPassagesRecurrents = onSchedule({schedule: 'every 6 hours'}, async () => {
  const db = getFirestore();
  const now = Date.now();
  let series = [];
  try { series = (await db.collection('requests').where('serieEtat', '==', 'active').get()).docs; }
  catch (e) { console.warn('genererPassagesRecurrents lecture', e); return; }
  let crees = 0; const bloquees = {};
  for (const doc of series) {
    try {
      const b = await genererPassagesDeLaSerie(db, doc, now);
      crees += b.crees; if (b.motif) bloquees[b.motif] = (bloquees[b.motif] || 0) + 1;
    } catch (e) { console.warn('genererPassagesRecurrents', doc.id, e); }
  }
  console.log('genererPassagesRecurrents : ' + series.length + ' série(s), ' + crees + ' passage(s) créé(s)' +
    (Object.keys(bloquees).length ? ', en attente : ' + JSON.stringify(bloquees) : ''));
});
/* PAUSE OU SUPPRESSION : les passages déjà créés et à venir s'annulent, SANS PÉNALITÉ
   (l'éditeur : « on n'applique pas de pénalité sur les engagements récurrents »). Ceux
   du jour même restent : la prestation a pu commencer. La reprise (« active ») laisse le
   balayage recréer les suivants ; on le lance tout de suite pour ne pas attendre 6 h. */
exports.serieChangeEtat = onDocumentUpdated('requests/{reqId}', async (event) => {
  const before = (event.data && event.data.before && event.data.before.data()) || {};
  const after = (event.data && event.data.after && event.data.after.data()) || {};
  if (before.serieEtat === after.serieEtat || !SERIE.recurrencePropre(after.recurrence)) return;
  const db = getFirestore();
  const id = event.params.reqId;
  if (after.serieEtat === 'active') {
    try { await genererPassagesDeLaSerie(db, event.data.after, Date.now()); } catch (e) { console.warn('serieChangeEtat reprise', id, e); }
    return;
  }
  if (after.serieEtat !== 'pause' && after.serieEtat !== 'supprimee') return;
  const demain = SERIE.ajouterJours(jourSbh(Date.now()), 1);
  const motif = after.serieEtat === 'pause' ? 'serie-pause' : 'serie-supprimee';
  const cibles = (await db.collection('requests').where('serieId', '==', id).get()).docs;
  // Le premier passage (la commande d'origine) aussi, s'il est encore à venir.
  cibles.push(event.data.after);
  let n = 0;
  for (const d of cibles) {
    const x = d.data() || {};
    if ((x.status !== 'accepted' && x.status !== 'pending' && x.status !== 'declined') || String(x.dateISO || '') < demain) continue;
    try {
      await d.ref.update({status: 'cancelled', lateCancel: false, cancelFee: 0, feeDecision: 'none', cancelledAt: Date.now(), annulationMotif: motif});
      n++;
    } catch (e) { console.warn('serieChangeEtat annulation', d.id, e); }
  }
  console.log('serieChangeEtat ' + id + ' → ' + after.serieEtat + ' : ' + n + ' passage(s) à venir annulé(s) sans pénalité');
});

/* ── Rappel de re-commande : pour les prestations récurrentes par nature, si la
   dernière prestation validée d'un client date de 3 à 5 semaines et qu'il n'a rien
   re-commandé depuis, une notification l'invite à refaire en 1 clic (lien ?rebook=svc
   → commande pré-remplie, même prestataire). Garde-fous : 1 rappel max par service
   et par mois (users.rebookNudges), 50 envois max par passage. ── */
const REBOOK_SVCS = ['menage', 'jardin', 'piscine', 'baby', 'coach', 'massage',
  'coiffure', 'beaute', 'manucure', 'epilation', 'epilationdef', 'animaux'];
/* « TRANSMISE AU SEUL PRESTATAIRE RETENU, PUIS SUPPRIMÉE APRÈS LE RETRAIT. »
 * L'écran du retrait de colis le promet au client. Rien ne le tenait : la pièce
 * d'identité du destinataire (recto et verso) part dans `requests/{id}/private/details`
 * et n'en sortait qu'à la PURGE DU COMPTE ENTIER — c'est-à-dire, en pratique, jamais.
 * Une promesse sur une donnée d'identité qui ne se vérifie pas est pire que pas de
 * promesse : le client la lit, et nous renseigne sur cette foi.
 *
 * ON EFFACE CE QU'ON A PROMIS D'EFFACER, ET RIEN D'AUTRE. Seuls les deux champs d'image
 * partent ; l'adresse, le nom du destinataire et le reste de la fiche restent, ils
 * servent à la facture et au litige. On attend que la mission soit TERMINÉE (ou annulée,
 * ou refusée : la pièce n'a alors jamais servi) et un délai de grâce, parce qu'un retrait
 * contesté se règle dans les jours qui suivent et que la pièce en est la preuve.
 * Une demande encore en cours n'est jamais touchée. */
const COLIS_ID_ETATS = ['done', 'rated', 'cancelled', 'declined', 'refuse'];
const COLIS_ID_GRACE_J = 7;
exports.purgerPiecesIdentite = onSchedule({schedule: 'every day 03:30'}, async () => {
  const db = getFirestore();
  const limite = Date.now() - COLIS_ID_GRACE_J * 86400 * 1000;
  let vus = 0, effaces = 0;
  const snap = await db.collection('requests').where('service', '==', 'colis').get();
  for (const d of snap.docs) {
    const r = d.data() || {};
    if (COLIS_ID_ETATS.indexOf(String(r.status || '')) < 0) continue;
    const fin = Number(r.doneAt) || Number(r.cancelledAt) || Number(r.updatedAt) ||
      ((r.createdAt && r.createdAt.toMillis) ? r.createdAt.toMillis() : 0);
    if (!fin || fin > limite) continue;
    vus++;
    try {
      const ref = d.ref.collection('private').doc('details');
      const det = await ref.get();
      if (!det.exists) continue;
      const c = (det.data() || {}).colis;
      if (!c || (!c.idFront && !c.idBack)) continue;
      await ref.update({'colis.idFront': FieldValue.delete(), 'colis.idBack': FieldValue.delete()});
      effaces++;
    } catch (e) { console.warn('purgerPiecesIdentite', d.id, e && e.message); }
  }
  console.log('[pieces] ' + effaces + ' pièce(s) d\'identité effacée(s) sur ' + vus + ' demande(s) éligible(s)');
});
exports.rebookNudges = onSchedule({schedule: 'every day 14:00'}, async () => {
  const db = getFirestore();
  const nowMs = Date.now();
  const dayISO = (ms) => new Date(ms - 4 * 3600 * 1000).toISOString().slice(0, 10);
  const from = dayISO(nowMs - 35 * 86400 * 1000);
  const to = dayISO(nowMs - 21 * 86400 * 1000);
  const snap = await db.collection('requests').where('dateISO', '>=', from).where('dateISO', '<=', to).get();
  // Dernière prestation validée par (client, service) dans la fenêtre.
  const best = {};
  snap.docs.forEach((doc) => {
    const r = doc.data() || {};
    if (['paid', 'rated'].indexOf(r.status) < 0) return;
    if (!r.clientUid || REBOOK_SVCS.indexOf(r.service) < 0) return;
    const k = r.clientUid + '|' + r.service;
    if (!best[k] || String(r.dateISO) > String(best[k].dateISO)) best[k] = r;
  });
  let sent = 0;
  for (const k of Object.keys(best)) {
    if (sent >= 50) break;
    const r = best[k];
    // Le client a déjà re-commandé ce service depuis ? Alors aucun rappel.
    let later = false;
    try {
      const q = await db.collection('requests').where('clientUid', '==', r.clientUid).where('service', '==', r.service).get();
      later = q.docs.some((d) => { const x = d.data() || {}; return String(x.dateISO || '') > String(r.dateISO) && x.status !== 'cancelled'; });
    } catch (_) {}
    if (later) continue;
    const uref = db.collection('users').doc(r.clientUid);
    let u = {};
    try { u = (await uref.get()).data() || {}; } catch (_) { continue; }
    if (u.role && u.role !== 'client') continue;
    const nudges = u.rebookNudges || {};
    if (nudges[r.service] && (nowMs - nudges[r.service]) < 30 * 86400 * 1000) continue;
    const tokens = u.pushTokens || [];
    if (!tokens.length) continue;
    const first = String(r.providerName || '').trim().split(/\s+/)[0];
    const svcNm = String(r.serviceName || 'Votre prestation').slice(0, 40);
    const weeks = Math.max(3, Math.round((nowMs - Date.parse(r.dateISO + 'T12:00:00-04:00')) / (7 * 86400 * 1000)));
    await pushMulticast(tokens, 'Envie de refaire ?',
      svcNm + (first ? (' avec ' + first) : '') + ', c\'était il y a ' + weeks + ' semaines. Re-commandez en 1 clic.',
      '/?rebook=' + encodeURIComponent(r.service),
      (tok) => uref.update({ pushTokens: FieldValue.arrayRemove(tok) }).catch(() => {}));
    await uref.set({ rebookNudges: Object.assign({}, nudges, (() => { const o = {}; o[r.service] = nowMs; return o; })()) }, { merge: true });
    sent++;
  }
  console.log('rebookNudges : ' + sent + ' rappel(s) envoyé(s)');
});

/**
 * mollieActivationReminder : RELANCE HEBDOMADAIRE des prestataires VALIDÉS qui ne peuvent
 * pas encore encaisser.
 *
 * Ce qu'elle répare : un prestataire validé sans compte de paiement connecté voit les
 * demandes arriver et ne peut en accepter AUCUNE — la règle Firestore l'exige. L'e-mail de
 * validation le dit déjà, mais une seule fois, le jour même. Beaucoup remettent à plus tard
 * et n'y reviennent jamais ; on ne s'en aperçoit que le jour de l'ouverture aux clients.
 *
 * Une fois par semaine, pas plus : c'est un rappel, pas du harcèlement. Il s'arrête de
 * lui-même dès que les paiements sont actifs, la sélection ne retenant que ceux qui ne le
 * sont pas. `mollieRelances` alimente la console (« relancé 3 fois »).
 * Lundi 13 h UTC = 9 h à Saint-Barthélemy : jour ouvré, heure ouvrable.
 */
exports.mollieActivationReminder = onSchedule({schedule: 'every monday 13:00',
  // Les secrets OAuth servent à REVÉRIFIER chaque dossier avant de relancer : sans eux,
  // on relancerait sur un souvenir, et l'on dirait « il te reste une étape » à quelqu'un
  // qui a terminé depuis.
  secrets: ['MOLLIE_CLIENT_ID', 'MOLLIE_CLIENT_SECRET', 'MOLLIE_ACCESS_TOKEN', SMTP_PASS]}, async () => {
  const db = getFirestore();
  const nowMs = Date.now();
  const snap = await db.collection('artisans').where('status', '==', 'valide').get();
  const attachments = [];
  try {
    const logo = require('fs').readFileSync(require('path').join(__dirname, 'mail-logo.png'));
    attachments.push({filename: 'ti-services.png', content: logo, cid: 'tilogo'});
  } catch (_) {}
  let sent = 0; let actifs = 0;
  for (const d of snap.docs) {
    let a = d.data() || {};
    if (a.mollieStatus === 'active') { actifs++; continue; }
    // On relit chez Mollie AVANT de juger : c'est une relance hebdomadaire sur un parc
    // réduit, l'aller-retour ne coûte rien et il évite de réclamer une démarche déjà
    // faite. Si la lecture échoue, on garde ce qu'on sait — mais on ne dira rien de plus
    // que ce que l'on sait (voir `cas` plus bas).
    let relu = false;
    if (a.mollieOrgId) {
      try {
        const frais = await syncArtisanMollie(db, d.id);
        if (frais) { relu = true; a = (await d.ref.get()).data() || a; }
      } catch (e) { console.warn('mollieActivationReminder resync', d.id, e); }
    }
    if (a.mollieStatus === 'active') { actifs++; continue; }
    // Celui qui peut déjà encaisser et à qui Mollie ne réclame aucune pièce n'a RIEN à
    // faire : il attend seulement la validation. Le relancer serait un reproche sans objet
    // — et il peut déjà accepter des missions.
    if (a.mollieCanWork === true && a.mollieOnboardingStatus !== 'needs-data') { actifs++; continue; }
    // CELUI QUI PEUT DÉJÀ TRAVAILLER N'A PAS « UNE ÉTAPE » DEVANT LUI : il a un document
    // à fournir, et ses virements attendent. Deux messages différents, parce que ce sont
    // deux situations différentes — et l'on ne réclame une pièce que si on vient de le
    // VÉRIFIER auprès de Mollie.
    const cas = (a.mollieCanWork === true && a.mollieOnboardingStatus === 'needs-data') ? 'piece' : 'paiements';
    if (cas === 'piece' && !relu) {
      console.log('mollieActivationReminder : ' + d.id + ' non relancé, dossier non revérifié auprès de Mollie');
      continue;
    }
    // Garde-fou : jamais deux relances à moins de 6 jours, même si la tâche est rejouée à
    // la main ou si l'ordonnanceur double un déclenchement.
    const last = Number(a.mollieRelanceAt) || 0;
    if (last && (nowMs - last) < 6 * 86400 * 1000) continue;
    const n = (Number(a.mollieRelances) || 0) + 1;
    // Notification : le canal qui porte le mieux sur un téléphone.
    /* ACCEPTER N'EXIGE PLUS MOLLIE : « sans cette étape tu ne peux accepter aucune
       mission » est devenu FAUX, et une relance qui dit faux se fait ignorer. Ce qui est
       vrai, et bien plus fort : ce qu'il a déjà gagné l'attend. */
    const du = await majNetMisDeCote(db, d.id);
    const duTxt = du > 0 ? ARGENT.eurTexte(du) : '';
    /* UN SEUL CANAL (l'éditeur, 07/11/2026) : la notification pour qui l'a activée,
       l'e-mail pour les autres. Les deux à la fois, c'est deux fois le même message. */
    let pushParti = false;
    try {
      const u = (await db.collection('users').doc(d.id).get()).data() || {};
      const tokens = u.pushTokens || [];
      if (tokens.length) {
        pushParti = true;
        await pushMulticast(tokens,
          duTxt ? (duTxt + ' t’attendent')
            : (cas === 'piece' ? 'Un document pour ouvrir tes virements' : 'Tes paiements ne sont pas encore activés'),
          duTxt
            ? ('Ton gain est mis de côté : il part sur ton compte dès que tes paiements sont activés. Quelques minutes suffisent.')
            : (cas === 'piece'
              ? 'Tu peux accepter des missions ; Mollie attend une pièce pour te verser. Ce qui est gagné est mis de côté.'
              : 'Tu peux accepter des missions, mais ton gain sera mis de côté au lieu de t’être versé. Quelques minutes suffisent.'),
          '/?open=missions',
          (tok) => db.collection('users').doc(d.id).update({pushTokens: FieldValue.arrayRemove(tok)}).catch(() => {}));
      }
    } catch (e) { console.warn('mollieActivationReminder push', d.id, e); }
    // E-mail : le seul canal qui atteigne encore quelqu'un ayant désinstallé l'application.
    if (a.email && !pushParti) {
      try {
        await sendMail(db, a.email, {
          subject: duTxt ? (duTxt + ' t’attendent sur Ti-Services')
            : (cas === 'piece' ? 'Un document pour ouvrir tes virements' : 'Il te reste une étape pour être payé'),
          html: mollieReminderHtml(String(a.name || '').trim(), n, cas, duTxt),
          attachments,
        });
      } catch (e) { console.warn('mollieActivationReminder mail', d.id, e); }
    }
    try { await d.ref.set({mollieRelances: n, mollieRelanceAt: nowMs}, {merge: true}); } catch (_) {}
    sent++;
  }
  console.log('mollieActivationReminder : ' + sent + ' relance(s), ' + actifs + ' déjà actif(s) sur ' + snap.size + ' validé(s).');
});

exports.mollieOnboardingSweep = onSchedule({schedule: 'every 15 minutes', secrets: ['MOLLIE_CLIENT_ID', 'MOLLIE_CLIENT_SECRET', 'MOLLIE_ACCESS_TOKEN', SMTP_PASS]}, async () => {
  if (!mollieOAuthConfigured()) return;
  const db = getFirestore();
  const pend = await db.collection('artisans').where('mollieStatus', '==', 'pending').get();
  for (const d of pend.docs) {
    if (!(d.data() || {}).mollieOrgId) continue;
    try { await syncArtisanMollie(db, d.id); } catch (e) { console.warn('mollieSweep', d.id, e); }
  }
  // FILET : les versements restés « unrouted » (mission ou supplément) chez des artisans
  // dont les virements sont OUVERTS. Le rattrapage ne se déclenchait que sur la
  // transition canSettle false→true observée par une synchro ; un refus ponctuel de
  // Mollie (ou une transition consommée par le retour OAuth) laissait l'argent bloqué
  // pour toujours. Ici, on retente à chaque passage — zéro document = zéro coût.
  try {
    // Le second paiement dont l'état n'a jamais été écrit n'a pas de clé à chercher :
    // on le relit chez Mollie et on lui donne la sienne AVANT de collecter.
    try { await ratisserComplementsSansEtat(db); } catch (e) { console.warn('sweep ratissage compléments', e); }
    const uids = new Set();
    // La jambe des ARRHES entre dans le rattrapage : son net se route sur SON paiement
    // (voir `reglementDecider`), elle peut donc échouer comme les deux autres.
    for (const champ of ['molliePayout', 'complementPayout', 'arrhesPayout']) {
      const q = await db.collection('requests').where(champ, '==', 'unrouted').limit(50).get();
      q.forEach((d) => { const u = (d.data() || {}).providerUid; if (u) uids.add(u); });
    }
    for (const uid of uids) {
      const a = (await db.collection('artisans').doc(uid).get()).data() || {};
      if (a.mollieOrgId && a.mollieCanSettle === true) {
        try { await rerouteArtisanPayouts(db, uid, a.mollieOrgId); } catch (e) { console.warn('sweep reroute', uid, e); }
      }
    }
  } catch (e) { console.warn('sweep filet unrouted', e); }
  console.log('mollieOnboardingSweep : ' + pend.size + ' dossier(s) en attente re-vérifié(s).');
});

/**
 * paymentReconciliation : RÉCONCILIATION QUOTIDIENNE de l'argent, en LECTURE SEULE.
 * Ne modifie rien, ne débite rien — balaye les demandes et signale à l'admin, par
 * e-mail, tout ce qui « coince » dans le circuit de paiement :
 *   1. commandes bloquées au paiement (pending_payment / payment_failed > 6 h) ;
 *   2. missions actives dont l'EMPREINTE bancaire vieillit (autorisée depuis > 5 jours,
 *      jamais capturée) — une autorisation Mollie finit par EXPIRER : si elle expire
 *      avant la validation, le client ne pourrait plus être débité ;
 *   3. prestations terminées côté pro mais jamais validées par le client (> 72 h) —
 *      l'argent n'est ni capturé ni versé ;
 *   4. versements artisan non routés (molliePayout = 'unrouted') pas encore régularisés.
 * Aucune anomalie => aucun e-mail. Tourne chaque matin à ~5 h (heure de Saint-Barth).
 */
/**
 * autoValidate : VALIDATION AUTOMATIQUE APRÈS 48 H.
 *
 * Une prestation terminée par le prestataire attend la validation du client pour être
 * débitée et versée. Un client qui ne fait simplement rien bloquait donc son prestataire
 * INDÉFINIMENT — et l'empreinte bancaire finissait par expirer, si bien que plus personne
 * ne pouvait être payé. Passé 48 h sans réponse, la prestation est considérée comme
 * acceptée : elle passe en « payée », ce qui déclenche le règlement habituel (capture de
 * l'empreinte, facture, versement du net au prestataire).
 *
 * Deux garde-fous, parce qu'un débit automatique n'est acceptable que prévenu et évitable :
 *   • à 24 h, un rappel part au client — notification et e-mail — indiquant la date et
 *     l'heure exactes de la validation automatique, et comment contester avant ;
 *   • une prestation CONTESTÉE (statut « disputed ») n'est jamais validée automatiquement :
 *     le litige se règle d'abord.
 * Le délai court depuis l'horodatage SERVEUR de la fin de prestation, jamais depuis une
 * date envoyée par un téléphone.
 */
const AUTO_VALID_H = 48, AUTO_RAPPEL_H = 24;
/* LA PURGE QUE LE CODE PROMETTAIT DÉJÀ. `settleCancellation` annonce, noir sur blanc,
   une demande « non honorée, purgée 12 h après son créneau » — et rien ne la purgeait :
   aucune tâche n'expirait une demande que personne n'avait prise. Des demandes d'essai
   de quatre-vingts jours étaient donc toujours comptées « en cours » dans la console, et
   une vraie demande oubliée gardait l'empreinte bancaire de son client réservée.

   SEULEMENT CE QUI CHERCHE ENCORE (`pending`). Une demande acceptée qui dérape est une
   annulation — un prestataire s'est engagé, une indemnité peut être due : cela ne se
   décide pas dans un balayage. Et `pending_payment` a déjà son alerte à part.

   DEPUIS LA RELANCE, LA DÉCISION N'EST PLUS ICI. Les deux tâches lisent le même noyau
   (`functions/creneau-depasse.js`) : la fin du créneau, la clé du rendez-vous annoncé et
   les trois issues y sont écrites UNE fois. Deux calculs voisins finissaient par ne plus
   tomber sur la même seconde, et l'une fermait alors ce que l'autre n'avait pas encore
   annoncé. Ce qui reste ici est le balayage, la transaction et la trace.

   Passer en « expired » suffit : `settleCancellation` écoute déjà cette transition,
   libère l'empreinte et prévient les deux parties. */
const PURGE_MAX = 200;
exports.expirerDemandesNonHonorees = onSchedule({schedule: 'every day 04:10', secrets: [SMTP_PASS]}, async () => {
  const db = getFirestore();
  let snap;
  try { snap = await db.collection('requests').where('status', '==', 'pending').get(); }
  catch (e) { console.warn('expirerDemandes : lecture', e); return; }
  const now = Date.now();
  let n = 0;
  const motifs = {};
  for (const d of snap.docs) {
    if (n >= PURGE_MAX) break;
    const r = d.data() || {};
    const v = DEPASSE.creneauDepasse(r, now);
    motifs[v.motif] = (motifs[v.motif] || 0) + 1;
    if (!v.expirer) continue;
    try {
      await db.runTransaction(async (tx) => {
        const cur = await tx.get(d.ref);
        // ON REVÉRIFIE AVEC LE MÊME NOYAU, pas avec un bout de condition recopié : la
        // demande a pu être acceptée, déplacée ou relancée pendant le balayage.
        if (!cur.exists || !DEPASSE.creneauDepasse(cur.data() || {}, now).expirer) return;
        tx.update(d.ref, { status: 'expired', expiredBy: 'auto', expiredAt: FieldValue.serverTimestamp() });
      });
      n++;
    } catch (e) { console.warn('expirerDemandes', d.id, e); }
  }
  console.log('expirerDemandesNonHonorees : ' + n + ' demande(s) expirée(s) sur ' + snap.size
    + ' en recherche. ' + JSON.stringify(motifs));
});

/* LA RELANCE QUAND LE CRÉNEAU EST PASSÉ.
   « Quand la prestation souhaitée est dépassée dans le temps voulu, il faut que le client
   reçoive une notification qui lui propose de mettre une nouvelle date ou de l'annuler. »

   TOUTES LES HEURES, ET NON UNE FOIS PAR NUIT. La purge tourne à 04:10 : un créneau passé
   à 09:00 n'aurait été vu qu'à quatre heures du matin le lendemain, dix-neuf heures plus
   tard, c'est-à-dire déjà expirable. La relance arriverait alors en même temps que la
   fermeture, ou après. Elle doit donc avoir sa propre horloge, et serrée.

   ON ÉCRIT D'ABORD, ON PRÉVIENT ENSUITE. Une notification partie deux fois est pire
   qu'une notification partie une fois sans trace : le client ne saurait plus combien de
   demandes attendent sa réponse. La transaction pose la clé du créneau et l'horodatage,
   et c'est ce qui tient l'idempotence — l'envoi qui suit peut échouer sans rien casser,
   la demande vit alors ses douze heures et se ferme comme avant.

   PUSH ET COURRIEL, LES DEUX. Un compte sans jeton de notification est le cas ORDINAIRE,
   pas l'exception : c'est tout le sujet de « les notifications ne partent presque jamais ».
   Une relance qui n'atteint personne vaut l'ancienne fermeture muette. */
const RELANCE_MAX = 120;
exports.relancerDemandesDepassees = onSchedule({schedule: 'every 1 hours', secrets: [SMTP_PASS]}, async () => {
  const db = getFirestore();
  let snap;
  try { snap = await db.collection('requests').where('status', '==', 'pending').get(); }
  catch (e) { console.warn('relance : lecture', e); return; }
  const now = Date.now();
  let partis = 0, muets = 0;
  for (const d of snap.docs) {
    if (partis + muets >= RELANCE_MAX) break;
    const r = d.data() || {};
    if (!DEPASSE.creneauDepasse(r, now).relancer) continue;
    const cle = DEPASSE.cleCreneau(r);
    if (!cle) continue;
    let ecrit = false;
    try {
      await db.runTransaction(async (tx) => {
        const cur = await tx.get(d.ref);
        if (!cur.exists || !DEPASSE.creneauDepasse(cur.data() || {}, now).relancer) return;
        tx.update(d.ref, { relancePour: cle, relanceAt: now });
        ecrit = true;
      });
    } catch (e) { console.warn('relance', d.id, e); continue; }
    if (!ecrit) continue;

    const T = DEPASSE.texteRelance(r);
    const clientUid = r.clientUid;
    let touche = false;
    if (clientUid) {
      try {
        const tokens = await userPushTokens(db, clientUid);
        if (tokens.length) {
          await pushMulticast(tokens, T.titre, T.corps, '/?open=wallet&r=' + d.id,
            (tok) => db.collection('users').doc(clientUid).update({ pushTokens: FieldValue.arrayRemove(tok) }),
            'ti-relance-' + d.id);
          touche = true;
        }
      } catch (e) { console.warn('relance push', d.id, e); }
      try {
        const u = (await db.collection('users').doc(clientUid).get()).data() || {};
        if (u.email) {
          await sendMail(db, u.email, {
            subject: 'Ti-Services · ' + T.titre,
            html: '<p>' + escHtmlS(T.corps) + '</p>'
              + '<p>Ouvrez votre demande pour choisir une nouvelle date, ou pour l\'annuler :</p>'
              + '<p><a href="https://ti-services.fr/?open=wallet&r=' + escHtmlS(d.id) + '">Voir ma demande</a></p>'
              + '<p>Sans réponse de votre part, elle se fermera d\'elle-même et rien ne vous sera prélevé.</p>',
          });
          touche = true;
        }
      } catch (e) { console.warn('relance mail', d.id, e); }
    }
    if (touche) partis++; else muets++;
  }
  console.log('relancerDemandesDepassees : ' + partis + ' client(s) prévenu(s), ' + muets
    + ' sans moyen de contact, sur ' + snap.size + ' en recherche.');
});

exports.autoValidate = onSchedule({schedule: 'every 1 hours', secrets: [SMTP_PASS]}, async () => {
  const db = getFirestore();
  const now = Date.now();
  const ms = (ts) => { try { return (ts && ts.toMillis) ? ts.toMillis() : (Number(ts) || 0); } catch (_) { return 0; } };
  let valides = 0; let rappels = 0;
  let docs = [];
  try { docs = (await db.collection('requests').where('status', '==', 'done_pro').get()).docs; } catch (e) { console.warn('autoValidate scan', e); return; }
  for (const d of docs) {
    const r = d.data() || {};
    // Une commande REPRISE depuis la console porte la fin du jour du ménage (pour la
    // facture) : le délai part de la reprise, pas de cette date (reprise-commande.js).
    const depuis = REPRISE.debutValidationMs(r, ms);
    if (!depuis) continue;                    // pas d'horodatage serveur → on ne décide rien
    const heures = (now - depuis) / 3600000;

    // JAMAIS AU-DELÀ DE CE QUI A ÉTÉ ACCEPTÉ. L'écran de validation promet au client
    // qu'un ajustement À LA HAUSSE exige son feu vert : pas de silence valant accord sur
    // une somme qu'il n'a pas vue. On écarte donc les heures revues à la hausse, et tout
    // total qui dépasserait l'empreinte posée à la commande.
    const hausse = (r.finalHours != null && Number(r.finalHours) > (Number(r.duration) || 0));
    // LE PLAFOND DU SILENCE EST CE QUI A ÉTÉ CONSENTI, et non le montant de l'empreinte.
    // `molliePaymentAmount` n'existe que s'il y a eu une empreinte : sur une commande
    // couverte par le MANDAT (le client a enregistré sa carte, cf. `commandeCouverture`)
    // il vaut zéro, et ce plafond devenait INERTE — un total supérieur à celui qu'il a vu
    // pouvait être validé par son silence, puis prélevé hors session, sans écran ni
    // 3-D Secure. `totalConsenti` est écrit à la commande ; le repli sur l'empreinte vaut
    // pour les demandes antérieures à ce champ, qui, elles, en ont toujours une.
    const autorise = round2(Number(r.totalConsenti) || Number(r.molliePaymentAmount) || 0);
    const duTotal = montantsDemande(r).gross;
    // Montant revu à la hausse : pas de validation automatique — mais SURTOUT pas le
    // silence. Le `continue` d'avant sautait AUSSI le rappel : c'était précisément le
    // cas qui exige l'accord du client, et le seul où il ne recevait aucune relance
    // (la demande restait en done_pro pour toujours, l'artisan jamais payé).
    const accordRequis = hausse || (autorise > 0 && duTotal > autorise + 0.009);

    if (!accordRequis && heures >= AUTO_VALID_H) {
      // On relit dans une transaction : si le client valide à la seconde près, c'est lui
      // qui gagne — on ne double jamais une validation.
      try {
        const fait = await db.runTransaction(async (tx) => {
          const s = await tx.get(d.ref);
          const cur = s.data() || {};
          if (cur.status !== 'done_pro') return false;
          tx.update(d.ref, {
            status: 'paid',
            validationAuto: true,
            validationAutoAt: FieldValue.serverTimestamp(),
            paidAt: FieldValue.serverTimestamp(),
          });
          return true;
        });
        if (!fait) continue;
        valides++;
        console.log('autoValidate : ' + d.id + ' validée automatiquement après ' + Math.round(heures) + ' h');
        // On le dit au client — un débit qu'on découvre sur son relevé n'est pas acceptable.
        try {
          const u = (await db.collection('users').doc(r.clientUid).get()).data() || {};
          const nom = (r.serviceName || r.service || 'votre prestation').toString().slice(0, 60);
          if ((u.pushTokens || []).length) {
            await pushMulticast(u.pushTokens, 'Prestation validée automatiquement',
              nom + ', sans réponse de votre part sous ' + AUTO_VALID_H + ' h, la prestation a été validée et réglée.',
              '/?paid=' + encodeURIComponent(d.id),
              (tok) => db.collection('users').doc(r.clientUid).update({pushTokens: FieldValue.arrayRemove(tok)}).catch(() => {}));
          }
          if (u.email) {
            await sendMail(db, u.email, {
              subject: 'Ti-Services · ' + nom + ', prestation validée automatiquement',
              html: '<p>Bonjour,</p><p>Votre prestataire a déclaré la prestation « ' + escHtmlS(nom) + ' » terminée il y a plus de ' + AUTO_VALID_H + '&nbsp;heures. Sans réponse de votre part, elle a été <b>validée automatiquement</b> et le montant convenu a été prélevé sur votre carte, comme prévu par nos conditions générales.</p>'
                + '<p>Votre facture est disponible dans l\'application, rubrique « Historique &amp; factures ».</p>'
                + '<p><b>Un problème sur cette prestation&nbsp;?</b> Répondez à cet e-mail ou écrivez-nous depuis l\'application&nbsp;: nous examinons chaque situation.</p>'
                + '<p>L\'équipe Ti-Services</p>',
            });
          }
        } catch (e) { console.warn('autoValidate avis client', e); }
      } catch (e) { console.warn('autoValidate', d.id, e); }
      continue;
    }

    if (heures >= AUTO_RAPPEL_H && !r.autoValidRappel) {
      // Rappel unique, à mi-parcours : la date exacte, et la porte de sortie. Quand le
      // montant a été revu à la hausse (accordRequis), pas d'échéance automatique à
      // annoncer : on demande simplement la validation explicite.
      try {
        const limite = new Date(depuis + AUTO_VALID_H * 3600000);
        // Saint-Barthélemy est à UTC−4 : on annonce l'heure locale, pas l'heure serveur.
        const loc = new Date(limite.getTime() - 4 * 3600000);
        const quand = String(loc.getUTCDate()).padStart(2, '0') + '/' + String(loc.getUTCMonth() + 1).padStart(2, '0') +
          ' à ' + String(loc.getUTCHours()).padStart(2, '0') + 'h' + String(loc.getUTCMinutes()).padStart(2, '0');
        const nom = (r.serviceName || r.service || 'votre prestation').toString().slice(0, 60);
        const u = (await db.collection('users').doc(r.clientUid).get()).data() || {};
        const corpsPush = accordRequis
          ? (nom + ', le montant a été ajusté : votre validation est nécessaire pour régler votre prestataire.')
          : (nom + ', sans réponse, elle sera validée et réglée automatiquement le ' + quand + '.');
        if (u.notifOn !== false && (u.pushTokens || []).length) {
          await pushMulticast(u.pushTokens, 'Validez votre prestation', corpsPush,
            '/?open=' + encodeURIComponent(d.id),
            (tok) => db.collection('users').doc(r.clientUid).update({pushTokens: FieldValue.arrayRemove(tok)}).catch(() => {}));
        }
        if (u.email) {
          await sendMail(db, u.email, {
            subject: 'Ti-Services · ' + nom + (accordRequis ? ', votre validation est attendue' : ', à valider avant le ' + quand),
            html: '<p>Bonjour,</p><p>Votre prestataire a déclaré la prestation « ' + escHtmlS(nom) + ' » terminée.</p>'
              + (accordRequis
                ? '<p>La durée déclarée dépasse ce qui était prévu à la commande&nbsp;: <b>rien ne sera prélevé sans votre accord</b>. Ouvrez l\'application pour vérifier le détail, puis validez, votre prestataire n\'est payé qu\'à ce moment-là.</p>'
                : '<p>Sans réponse de votre part, elle sera <b>validée automatiquement le ' + escHtmlS(quand) + '</b> (heure de Saint-Barthélemy) et le montant convenu sera prélevé sur votre carte.</p>')
              + '<p><b>Tout s\'est bien passé&nbsp;?</b> Validez dès maintenant depuis l\'application&nbsp;: votre prestataire est payé immédiatement.</p>'
              + '<p><b>Un souci&nbsp;?</b> Signalez-le depuis l\'application&nbsp;: rien ne sera prélevé tant que la situation n\'est pas réglée.</p>'
              + '<p>L\'équipe Ti-Services</p>',
          });
        }
        await d.ref.update({autoValidRappel: true, autoValidRappelAt: FieldValue.serverTimestamp()});
        rappels++;
      } catch (e) { console.warn('autoValidate rappel', d.id, e); }
    }
  }
  if (valides || rappels) console.log('autoValidate : ' + valides + ' validée(s), ' + rappels + ' rappel(s).');
});

exports.paymentReconciliation = onSchedule({schedule: '0 9 * * *', secrets: [SMTP_PASS]}, async () => {
  const db = getFirestore();
  const now = Date.now();
  /* JOURNAL DES DÉPARTS : à l'échéance on RÉDUIT la ligne, on ne la supprime plus.
     « Le prestataire s'appelait sunnyregards mais il apparaît absolument nulle part. »
     La suppression confondait la COORDONNÉE (ce qu'un effacement vise) et le FAIT
     (quelqu'un a été référencé ici, de telle date à telle date, et il est parti de
     lui-même). L'adresse part, le fait reste — et l'archive des conversations, elle,
     n'expirait déjà pas : on gardait ce qu'une personne avait DIT en oubliant qu'elle
     avait EXISTÉ. Le détail de la règle est dans `journal-departs.js`. */
  try {
    const vieux = await db.collection('comptesSupprimes').where('expireLe', '<=', now).limit(400).get();
    for (const d of vieux.docs) {
      // Écriture SANS fusion : c'est ce qui fait partir les champs retirés, `expireLe`
      // compris — un `merge` les laisserait en place et la ligne reviendrait chaque nuit.
      try { await d.ref.set(DEP.reduireDepart(d.data() || {}, now)); } catch (_) {}
    }
    if (vieux.size) console.log('journal des départs : ' + vieux.size + ' ligne(s) réduite(s), le fait est gardé');
  } catch (e) { console.warn('réduction journal départs', e && e.message); }
  /* COMPTEURS DU JOUR : ils ne servent qu'au jour qu'ils portent. On garde une semaine
     (de quoi lire ce qui s'est passé si une alerte tombe un vendredi soir), puis on
     efface — sans quoi la collection grossit d'une ligne par client et par jour, pour
     toujours. Le nom du document PORTE le jour : aucune lecture de champ n'est
     nécessaire pour savoir ce qui est échu. */
  try {
    const limite = jourStBarth(new Date(now - 7 * 86400000));
    const q = await db.collection('quotas').limit(500).get();
    let n = 0;
    for (const d of q.docs) {
      const j = (d.id.split('__')[1] || '');
      if (j && j < limite) { try { await d.ref.delete(); n++; } catch (_) {} }
    }
    if (n) console.log('compteurs anti-abus : ' + n + ' ligne(s) échue(s) effacée(s)');
  } catch (e) { console.warn('purge quotas', e && e.message); }
  const H = 3600 * 1000;
  const ageH = (ts) => {
    let t = 0;
    try { t = (ts && ts.toMillis) ? ts.toMillis() : (Number(ts) || 0); } catch (_) { t = 0; }
    return t ? Math.round((now - t) / H) : null;   // null = horodatage absent → ignoré
  };
  const row = (id, r, extra) => '<li><b>' + escHtmlS(r.serviceName || r.service || 'prestation') + '</b>, ' +
    escHtmlS(r.clientName || '?') + ' / ' + escHtmlS(r.providerName || 'aucun pro') +
    ', ' + eurTxt(Number(r.total) || 0) + ', <code>' + escHtmlS(id) + '</code>' + (extra ? ', ' + extra : '') + '</li>';
  const sections = [];
  const scan = async (status) => { try { return (await db.collection('requests').where('status', '==', status).get()).docs; } catch (e) { console.warn('reco scan', status, e); return []; } };

  // 1. Bloquées au paiement (> 6 h) — le client croit peut-être avoir commandé.
  {
    const items = [];
    for (const st of ['pending_payment', 'payment_failed']) {
      for (const d of await scan(st)) {
        const r = d.data() || {}; const a = ageH(r.createdAt);
        if (a !== null && a >= 6) items.push(row(d.id, r, st + ' depuis ' + a + ' h'));
      }
    }
    if (items.length) sections.push('<h3>🛒 Commandes bloquées au paiement (' + items.length + ')</h3><ul>' + items.join('') + '</ul><p>Le pool de prestataires ne les voit pas. Le client doit finaliser (ou la demande expirer).</p>');
  }
  // 2. Empreintes qui vieillissent (> 5 jours sans capture) — risque d'expiration.
  //    SÉPARÉES SELON CE QU'IL Y A DERRIÈRE (empreinteSeau) : une carte enregistrée se
  //    prélèvera toute seule, une commande sans moyen demande un geste. Les ranger dans
  //    le même seau, c'était faire chercher à la main lesquelles comptent.
  {
    const bruts = [];
    for (const st of ['accepted', 'working', 'done_pro']) {
      for (const d of await scan(st)) {
        const r = d.data() || {};
        if (!r.molliePaymentId || r.mollieCaptured) continue;
        const a = ageH(r.acceptedAt || r.createdAt);
        if (a !== null && a >= 5 * 24) bruts.push({id: d.id, r: r, j: Math.round(a / 24), st: st});
      }
    }
    if (bruts.length) {
      /* UN APPEL PAR CLIENT, PAS PAR COMMANDE : deux commandes du même client partagent
       * son mandat. Et un plafond, parce que c'est une tâche de nuit — au-delà on ne va
       * pas chercher, et on le DIT plutôt que de ranger au hasard. */
      const RECO_MANDATS_MAX = 40;
      const uids = [];
      bruts.forEach((b) => { const u = String(b.r.clientUid || ''); if (u && uids.indexOf(u) < 0) uids.push(u); });
      const vus = uids.slice(0, RECO_MANDATS_MAX);
      const parUid = {};
      for (const u of vus) {
        try { parUid[u] = await mandatDuClient(db, u); }
        catch (e) { console.warn('reco mandat', u, e); parUid[u] = {lu: false, mandat: null}; }
      }
      const seaux = {couverte: [], attente: [], relancer: [], inconnu: []};
      for (const b of bruts) {
        const M = parUid[String(b.r.clientUid || '')] || {lu: false, mandat: null};
        const s2 = empreinteSeau({lu: M.lu, mandat: M.mandat, moisPrestation: String(b.r.dateISO || '').slice(0, 7)});
        seaux[s2].push(row(b.id, b.r, 'autorisée il y a ' + b.j + ' j (' + b.st + ')'));
      }
      const bloc = (t, l, ph) => (l.length
        ? '<h4 style="margin:12px 0 4px">' + t + ' (' + l.length + ')</h4><ul>' + l.join('') + '</ul><p>' + ph + '</p>'
        : '');
      // CE QUI APPELLE UN GESTE PASSE DEVANT CE QUI SE CONSTATE.
      sections.push('<h3>⏳ Empreintes bancaires qui vieillissent (' + bruts.length + ')</h3>'
        + bloc('🔴 Rien derrière — à relancer', seaux.relancer,
          'Aucune carte enregistrée, ou une carte qui expire avant la prestation. Si l\'autorisation expire, il faudra envoyer un lien de paiement et <b>attendre</b>, pendant que le prestataire a déjà travaillé. Relancer la validation de la prestation.')
        + bloc('🟢 Couvertes par une carte enregistrée', seaux.couverte,
          'Si l\'autorisation expire, le solde sera prélevé hors session sur la carte du client. Rien à faire.')
        + bloc('🟡 Enregistrement de carte en cours', seaux.attente,
          'Le client a commencé à enregistrer sa carte, Mollie n\'a pas encore validé le mandat. À revoir demain.')
        + bloc('⚪ Mandat non lu', seaux.inconnu,
          'Mollie n\'a pas répondu' + (uids.length > vus.length ? ', ou le plafond de ' + RECO_MANDATS_MAX + ' clients par rapport a été atteint (' + uids.length + ' clients concernés)' : '')
          + ' : on ne sait pas si ces commandes sont couvertes. Elles ne sont rangées ni d\'un côté ni de l\'autre.'));
    }
  }
  
// 3. Terminées côté pro, jamais validées (> 72 h).
  {
    const items = [];
    // Depuis la validation automatique à 48 h, rester ici plus longtemps est ANORMAL :
    // soit l'horodatage serveur de fin de prestation manque, soit la validation
    // automatique échoue. Dans les deux cas le prestataire n'est pas payé.
    for (const d of await scan('done_pro')) {
      const r = d.data() || {}; const a = ageH(r.doneProAt || r.acceptedAt || r.createdAt);
      if (a !== null && a >= AUTO_VALID_H + 2) {
        items.push(row(d.id, r, 'terminée depuis ' + a + ' h' + (r.doneProAt ? '' : ', fin de prestation jamais horodatée')));
      }
    }
    if (items.length) sections.push('<h3>⚠️ Prestations non validées au-delà du délai automatique (' + items.length + ')</h3><ul>' + items.join('') + '</ul><p>Elles auraient dû être validées et réglées automatiquement au bout de ' + AUTO_VALID_H + '&nbsp;h. Ni capture ni versement tant qu\'elles restent ici, consulter les journaux de <code>autoValidate</code>.</p>');
  }
  // 4. Versements artisan non routés, à régulariser.
  /* LES MÊMES PORTES QUE LA CONSOLE (l'éditeur, 02/12/2026). Le rapport appelait
     « supplément » une prestation entière portée par le second paiement, ne datait rien
     (deux ménages d'une même cliente se lisaient comme un doublon), affichait tantôt ce
     qu'a payé le client, tantôt ce qui est dû, et conseillait de re-router un paiement
     que Mollie ne versera jamais. Chaque ligne dit désormais : la prestation
     (libelleVersementComplement), sa date (MF.datePrestationISO), le NET dû, la cause et
     le geste (IRR.gesteVersement). */
  {
    const items = [];
    const ligneVersement = (id, r, libelle, net, issue, motif) => {
      const quand = MF.datePrestationISO({doneProAtMs: msDeTs(r.doneProAt), dateISO: r.dateISO});
      const G = IRR.gesteVersement({issue: issue, motif: motif});
      return '<li><b>' + escHtmlS(libelle) + '</b>' + (quand ? ' du ' + escHtmlS(MF.dateFrLongue(quand)) : '') + ', '
        + escHtmlS(r.clientName || '?') + ' / ' + escHtmlS(r.providerName || 'aucun pro')
        + ', <b>' + eurTxt(net) + ' dû au prestataire</b>, <code>' + escHtmlS(id) + '</code><br>'
        + escHtmlS(G.raison) + ' → <b>' + (G.geste === 'main' ? 'à virer à la main' : 'à réessayer depuis la console') + '</b></li>';
    };
    try {
      for (const d of (await db.collection('requests').where('molliePayout', '==', 'unrouted').get()).docs) {
        const r = d.data() || {};
        let net = round2(Number(r.molliePayoutNet) || 0);
        if (!(net > 0)) { try { const lg = await db.collection('ledger').doc(d.id).get(); if (lg.exists) net = round2(Number((lg.data() || {}).netAmount) || 0); } catch (_) {} }
        items.push(ligneVersement(d.id, r, String(r.serviceName || r.service || 'Prestation'), net, r.molliePayoutIssue, r.molliePayoutMotif));
      }
    } catch (e) { console.warn('reco unrouted', e); }
    // Le SECOND paiement (supplément, ou toute la prestation quand l'empreinte a expiré).
    try {
      for (const d of (await db.collection('requests').where('complementPayout', '==', 'unrouted').get()).docs) {
        const r = d.data() || {};
        const montant = round2(Number(r.complementAmount) || 0);
        const net = (r.complementNet != null) ? round2(Number(r.complementNet) || 0)
          : round2(Math.max(0, montant - commissionDuComplement(r, montant)));
        items.push(ligneVersement(d.id, r, libelleVersementComplement(r), net, r.complementPayoutIssue, r.complementPayoutMotif));
      }
    } catch (e) { console.warn('reco unrouted complements', e); }
    if (items.length) sections.push('<h3>💸 Versements prestataires à régulariser (' + items.length + ')</h3><ul>' + items.join('') + '</ul><p>Le client a payé, le prestataire n\'a pas reçu son net&nbsp;: la somme est sur le solde Ti-Services. Une fois le virement fait, Console → Factures → «&nbsp;Versements prestataires bloqués&nbsp;» → «&nbsp;Je l\'ai versé à la main&nbsp;».</p>');
  }
  // 5. Suppléments facturés mais non encaissés — pourboire, heures en plus, coup de pouce.
  //    Une somme qui figure sur une facture sans avoir été prélevée ne doit jamais
  //    dormir : ni le client ne l'a payée, ni l'artisan ne l'a touchée.
  {
    const items = [];
    const mots = {impossible: 'aucun prélèvement possible', echec: 'prélèvement refusé', a_regler: 'lien de paiement en attente'};
    // On RETENTE avant de se plaindre : entre-temps le client a pu mémoriser sa carte.
    try {
      const clients = new Set();
      for (const st of ['impossible', 'echec', 'a_regler']) {
        for (const d of (await db.collection('requests').where('complementStatus', '==', st).get()).docs) {
          const c = (d.data() || {}).clientUid; if (c) clients.add(c);
        }
      }
      for (const c of clients) { try { await relancerComplements(db, c); } catch (_) {} }
    } catch (e) { console.warn('reco relance complements', e); }
    try {
      for (const st of ['impossible', 'echec', 'a_regler']) {
        for (const d of (await db.collection('requests').where('complementStatus', '==', st).get()).docs) {
          const r = d.data() || {};
          items.push(row(d.id, r, eurTxt(Number(r.complementAmount) || 0) + ', ' + mots[st] +
            (r.complementIssue ? (' (' + escHtmlS(r.complementIssue) + ')') : '')));
        }
      }
    } catch (e) { console.warn('reco complements', e); }
    if (items.length) sections.push('<h3>💛 Suppléments facturés mais non encaissés (' + items.length + ')</h3><ul>' + items.join('') + '</ul><p>Ces montants figurent sur la facture du client sans avoir été prélevés. Ils ne sont pas versés à l\'artisan tant qu\'ils ne sont pas encaissés.</p>');
  }

  // 6. PRESTATIONS PAYÉES MAIS JAMAIS INSCRITES AU REGISTRE — rattrapage automatique.
  //    Une prestation réglée par le client dont le règlement serveur n'a pas abouti n'a
  //    ni numéro de facture, ni commission, ni versement : elle est invisible dans la
  //    console et l'artisan n'est pas payé. On ne se contente pas de le signaler : on
  //    touche la demande, ce qui relance `settleCommission` (rejouable tant que
  //    `commissionSettled` est absent). On signale ensuite ce qui résiste.
  {
    const items = [];
    try {
      let relances = 0;
      for (const d of await scan('paid')) {
        const r = d.data() || {};
        if (r.commissionSettled) continue;
        if (!r.providerUid) continue;            // sans prestataire, rien à régler
        const a = ageH(r.paidAt || r.settledAt || r.acceptedAt || r.createdAt);
        try { await d.ref.update({resettleAt: FieldValue.serverTimestamp()}); relances++; } catch (_) {}
        items.push(row(d.id, r, 'jamais inscrite au registre' + (a !== null ? (' depuis ' + a + ' h') : '') + ', règlement relancé'));
      }
      if (relances) console.log('paymentReconciliation : ' + relances + ' règlement(s) relancé(s).');
    } catch (e) { console.warn('reco resettle', e); }
    if (items.length) sections.push('<h3>🧾 Prestations payées jamais inscrites au registre (' + items.length + ')</h3><ul>' + items.join('') + '</ul><p>Le client a payé mais aucune facture n\'a été numérotée et aucune commission n\'a été prélevée. Le règlement vient d\'être relancé automatiquement, si la ligne revient demain, c\'est qu\'il échoue à chaque fois : consulter les journaux de <code>settleCommission</code>.</p>');
  }

  // BACKFILL DES FRAIS MOLLIE RÉELS : le règlement (settlementAmount) n'est souvent connu
  // qu'un jour ou deux après la prestation. On complète ici, chaque matin, les frais des
  // prestations réglées dont le frais Mollie n'est pas encore renseigné (200 plus récentes).
  try {
    const led = await lireRegistre(db, 0, REGISTRE_ENCAISSABLE);
    let filled = 0;
    for (const d of led) {
      const e = d.data() || {};
      if (!e.molliePaymentId) continue;
      // On relève l'état réel tant que le frais n'est pas connu OU que Mollie n'a pas
      // encore dit « payé » : une empreinte autorisée aujourd'hui peut être capturée
      // demain, et une autorisation non capturée finira par expirer. Les comptes suivent.
      if (e.mollieFee == null || e.mollieEncaisse !== true) {
        if (await recordMollieFee(db, d.id, e.molliePaymentId, e.commissionAmount)) filled++;
      }
    }
    if (filled) console.log('paymentReconciliation : ' + filled + ' écriture(s) rapprochée(s) de Mollie.');
  } catch (e) { console.warn('reco mollieFee backfill', e); }
  try { await rattraperGrilleTravaillee(db); } catch (e) { console.warn('reco grilleTravaillee', e); }

  // 7. ÉCRITURES QUE MOLLIE N'A JAMAIS ENCAISSÉES. Après rapprochement, une prestation
  //    facturée dont le paiement n'est pas « paid » chez Mollie n'a rien à faire dans la
  //    comptabilité — et surtout, elle signale que personne n'a été débité.
  try {
    const items = [];
    const led = await lireRegistre(db, 0, REGISTRE_ENCAISSABLE);
    for (const d of led) {
      const e = d.data() || {};
      if (e.exclu) continue;
      if (e.mollieEncaisse === true) continue;
      items.push('<li><b>' + escHtmlS(e.serviceName || e.service || 'prestation') + '</b>, ' +
        escHtmlS(e.clientName || '?') + ' / ' + escHtmlS(e.providerName || '?') + ', ' +
        eurTxt(Number(e.grossTotal) || 0) + ', facture ' + escHtmlS(e.invNo || '—') +
        ', état Mollie : <b>' + escHtmlS(e.mollieStatus || (e.molliePaymentId ? 'non relevé' : 'aucun paiement')) + '</b></li>');
    }
    if (items.length) sections.push('<h3>🏦 Facturé mais jamais encaissé chez Mollie (' + items.length + ')</h3><ul>' + items.join('') + '</ul><p>Ces prestations <b>ne comptent pas</b> dans le chiffre d\'affaires ni dans les commissions&nbsp;: les comptes se calquent sur ce que Mollie a réellement encaissé. Une empreinte « authorized » peut encore être capturée&nbsp;; « expired » ou « failed » veut dire que personne n\'a été débité.</p>');
  } catch (e) { console.warn('reco non encaissees', e); }

  if (!sections.length) { console.log('paymentReconciliation : aucune anomalie ✓'); return; }
  try {
    await sendMail(db, ADMIN_EMAIL, {
      subject: 'Ti-Services · Réconciliation paiements, ' + sections.length + ' point(s) à vérifier',
      html: '<p>Contrôle quotidien automatique du circuit de paiement :</p>' + sections.join('') +
            '<p style="color:#888">E-mail envoyé uniquement quand une anomalie est détectée. Aucune action automatique n\'a été faite.</p>',
    });
    console.log('paymentReconciliation : ' + sections.length + ' section(s) signalée(s) à l\'admin.');
  } catch (e) { console.warn('paymentReconciliation mail', e); }
});

/* ============================================================================
 * FACTURE CLIENT PAR E-MAIL — envoi AUTOMATIQUE à la fin de chaque mission.
 *
 * À la bascule « commission réglée » (le n° de facture est alors figé côté
 * serveur), on génère la facture CLIENT (au nom du prestataire, mandat de
 * facturation) en PDF VECTORIEL léger (pdf-lib, ~30-60 Ko, texte net) et on
 * la met en file dans la collection `mail` (extension Trigger Email) en PIÈCE
 * JOINTE base64. Le PDF n'est PAS stocké en permanence → impact stockage
 * négligeable (l'e-mail et sa pièce jointe sont transitoires).
 *
 * On n'envoie QUE la facture client (justificatif de la prestation). Les
 * factures de COMMISSION (Ti-Services ↔ artisan) restent internes, non
 * envoyées au client. Idempotent via `invoiceEmailed`.
 * ========================================================================== */
function eurTxt(x) { return (Math.round((Number(x) || 0) * 100) / 100).toFixed(2).replace('.', ',') + ' €'; }
function escHtmlS(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
function frDate(ts) {
  let d;
  try { d = (ts && ts.toDate) ? ts.toDate() : (ts ? new Date(ts) : new Date()); } catch (_) { d = new Date(); }
  if (!d || isNaN(d.getTime())) d = new Date();
  // Le JOUR À SAINT-BARTHÉLEMY (UTC−4), pas celui du serveur : un règlement à 22 h sur
  // l'île tombait au lendemain sur la facture.
  return MF.dateFrLongue(MF.jourSbhISO(d.getTime()));
}
// Lignes et total de la facture — calculés par la SOURCE UNIQUE (montantsDemande), la
// même que celle du règlement. Chacun calculait de son côté et ils divergeaient : la
// facture ajoutait un forfait de déplacement même quand le client s'était rendu chez le
// prestataire, et oubliait le multiplicateur « par personne » ainsi que les options ; le
// règlement, lui, ignorait le forfait de déplacement. Un document légal ne peut pas
// annoncer un montant différent de celui qui est prélevé.
function invoiceLines(r) {
  const M = montantsDemande(r);
  const lines = [];
  const acts = Array.isArray(r.acts) ? r.acts : null;
  const per = peopleCount(r.service, r.people);
  const perTxt = (per > 1) ? (' \u00d7 ' + per + ' pers.') : '';
  if (acts && acts.length) {
    acts.forEach((a) => {
      const q = Number(a.qty) || 1; const pu = Number(a.price) || 0;
      lines.push({ label: (a.nm || 'Prestation') + perTxt, qty: String(q), unit: eurTxt(pu), total: round2(pu * q * per) });
    });
  } else {
    const rate = Number(r.rate) || 0;
    const forfait = r.unit === 'forfait';
    const hours = forfait ? 1 : ((r.finalHours != null) ? Number(r.finalHours) : (Number(r.duration) || 1));
    const dayU = r.unit === 'j';
    lines.push({ label: (r.serviceName || 'Prestation') + perTxt,
      qty: forfait ? 'forfait' : (hours + (dayU ? ' j' : ' h')), unit: eurTxt(rate), total: round2(rate * hours * per) });
  }
  // Options / prestations additionnelles : elles étaient prélevées sans jamais apparaître
  // sur la facture. Chacune a désormais sa ligne.
  const opts = Array.isArray(r.options) ? r.options : null;
  if (opts && opts.length) {
    opts.forEach((o) => {
      const q = Number(o.qty) || 1; const pu = Number(o.price) || 0;
      if (pu * q > 0) lines.push({ label: o.nm || 'Prestation complémentaire', qty: String(q), unit: eurTxt(pu), total: round2(pu * q) });
    });
  }
  if (M.maj > 0) lines.push({ label: 'Coup de pouce' + (M.boostPct ? (' +' + M.boostPct + '%') : ''), qty: '1', unit: eurTxt(M.maj), total: M.maj });
  if (M.travel > 0) lines.push({ label: 'Forfait de d\u00e9placement', qty: '1', unit: eurTxt(M.travel), total: M.travel });
  // Le pourboire est une LIBÉRALITÉ du client, hors prix de la prestation et hors
  // commission, reversée en totalité au prestataire. La facture doit le dire.
  if (M.tip > 0) lines.push({ label: 'Pourboire \u2014 libéralité, revers\u00e9e au prestataire apr\u00e8s commission (frais de carte et de gestion)', qty: '1', unit: eurTxt(M.tip), total: M.tip });
  return { lines, total: M.gross, tip: M.tip };
}
function wrapPdf(page, font, size, color, text, x, y, maxW, lh) {
  const words = String(text).split(' ');
  let line = '';
  for (const w of words) {
    const test = line ? line + ' ' + w : w;
    if (font.widthOfTextAtSize(test, size) > maxW && line) { page.drawText(line, { x, y, size, font, color }); y -= lh; line = w; }
    else { line = test; }
  }
  if (line) { page.drawText(line, { x, y, size, font, color }); y -= lh; }
  return y;
}
// PDF vectoriel A4 → base64. Texte uniquement (pas d'image) = fichier très léger.
async function buildInvoicePdf(inv) {
  const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
  const doc = await PDFDocument.create();
  const page = doc.addPage([595.28, 841.89]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const ink = rgb(0.137, 0.118, 0.2); const coral = rgb(1, 0.416, 0.357);
  const mut = rgb(0.45, 0.43, 0.5); const hair = rgb(0.87, 0.85, 0.88); const teal = rgb(0.05, 0.5, 0.5);
  const M = 46; const W = 595.28; const R = W - M;
  const T = (s, x, y, sz, f, c) => page.drawText(String(s == null ? '' : s), { x, y, size: sz, font: f || font, color: c || ink });
  const TR = (s, xr, y, sz, f, c) => { s = String(s == null ? '' : s); const w = (f || font).widthOfTextAtSize(s, sz); page.drawText(s, { x: xr - w, y, size: sz, font: f || font, color: c || ink }); };
  let y = 792;
  T('Ti', M, y, 22, bold, coral);
  T('-Services', M + bold.widthOfTextAtSize('Ti', 22), y, 22, bold, ink);
  T('Services à la demande - Saint-Barthélemy', M, y - 15, 8.5, font, mut);
  TR('FACTURE', R, y + 2, 20, bold, ink);
  TR('N° ' + inv.invNo, R, y - 13, 10, font, mut);
  TR(inv.dateStr, R, y - 26, 10, font, mut);
  if (inv.datePrestaStr) TR('Prestation du ' + inv.datePrestaStr, R, y - 39, 10, font, mut);
  TR('PAYÉE', R, y - (inv.datePrestaStr ? 54 : 41), 10, bold, teal);
  if (inv.orderNo) TR('Réf. commande ' + inv.orderNo, R, y - (inv.datePrestaStr ? 67 : 54), 9, font, mut);
  y -= (inv.datePrestaStr ? 75 : 62) + (inv.orderNo ? 13 : 0);
  page.drawLine({ start: { x: M, y }, end: { x: R, y }, thickness: 1, color: hair });
  y -= 22;
  const colL = M; const colR = M + 275;
  T('PRESTATAIRE', colL, y, 8, bold, mut); T('FACTURÉ À', colR, y, 8, bold, mut);
  y -= 14;
  T(MF.nomPrestataire(inv.provider) || 'Artisan Ti-Services', colL, y, 11, bold, ink);
  T(inv.client.company || inv.client.name || 'Client', colR, y, 11, bold, ink);
  y -= 13;
  // Mentions légales du prestataire selon son statut (MF.lignesPrestataire : forme et
  // capital, adresse, SIRET, RCS pour une société ; « Micro-entreprise » sinon).
  const pL = MF.lignesPrestataire(inv.provider, eurTxt);
  const cL = [inv.client.company ? inv.client.name : '', inv.client.siret ? ('SIRET ' + inv.client.siret) : '', (inv.client.zone ? inv.client.zone + ', ' : '') + 'Saint-Barthélemy'].filter(Boolean);
  const mx = Math.max(pL.length, cL.length);
  for (let i = 0; i < mx; i++) { if (pL[i]) T(pL[i], colL, y, 9, font, mut); if (cL[i]) T(cL[i], colR, y, 9, font, mut); y -= 12; }
  y -= 14;
  const cQty = 372; const cUnit = 462; const cTot = R;
  page.drawRectangle({ x: M, y: y - 5, width: R - M, height: 20, color: rgb(0.98, 0.965, 0.955) });
  T('Prestation', M + 6, y + 1, 9, bold, ink); TR('Qté', cQty, y + 1, 9, bold, ink); TR('Prix unit.', cUnit, y + 1, 9, bold, ink); TR('Total', cTot - 6, y + 1, 9, bold, ink);
  y -= 13;
  page.drawLine({ start: { x: M, y }, end: { x: R, y }, thickness: 0.7, color: hair });
  y -= 16;
  inv.lines.forEach((ln) => {
    T(ln.label, M + 6, y, 10, font, ink); TR(ln.qty, cQty, y, 10, font, ink); TR(ln.unit, cUnit, y, 10, font, ink); TR(eurTxt(ln.total), cTot - 6, y, 10, bold, ink);
    y -= 18;
  });
  y -= 2;
  page.drawLine({ start: { x: M, y }, end: { x: R, y }, thickness: 0.7, color: hair });
  y -= 22;
  // Libellé aligné à DROITE, se terminant 14 pt avant le montant (calé à droite) : plus
  // aucun chevauchement, quelle que soit la largeur du total (dizaines ou milliers d'euros).
  const totalStr = eurTxt(inv.total);
  const totalW = bold.widthOfTextAtSize(totalStr, 13);
  TR('TOTAL RÉGLÉ', (cTot - 6) - totalW - 14, y, 11, bold, ink);
  TR(totalStr, cTot - 6, y, 13, bold, coral);
  y -= 17;
  TR('Réglé par carte bancaire le ' + inv.dateStr + ' - encaissement via Mollie (agréé). Aucun solde dû.', cTot - 6, y, 7.5, font, mut);
  y -= 34;
  const legal = [
    "TVA non applicable - Saint-Barthélemy (collectivité d'outre-mer, hors du champ de la TVA française).",
    "Facture établie par Ti-Services au nom et pour le compte du prestataire, en vertu d'un mandat de facturation (art. 289 du CGI).",
    'Document remis au client à titre de justificatif de la prestation réglée.',
    'Ti-Services est un service édité par C.C.S - Construction Conseils et Services, SAS.',
  ];
  // Vente à un CLIENT PROFESSIONNEL (raison sociale ou SIRET renseigné) : mentions B2B
  // obligatoires (pénalités de retard + indemnité forfaitaire de recouvrement).
  if (inv.client.company || inv.client.siret) {
    legal.splice(3, 0, "Client professionnel, en cas de retard de paiement : pénalités au taux de 3 fois l'intérêt légal et indemnité forfaitaire de recouvrement de 40 € (art. L441-10 et D441-5 du Code de commerce). Pas d'escompte pour paiement anticipé.");
  }
  legal.forEach((p) => { y = wrapPdf(page, font, 7.5, mut, p, M, y, R - M, 10); y -= 3; });
  const bytes = await doc.save();
  return Buffer.from(bytes).toString('base64');
}

// PROCURATION (mandat de retrait de colis par un tiers) — vrai document PDF vectoriel,
// avec la signature manuscrite du destinataire intégrée (PNG). Généré à la demande.
async function buildProcurationPdf(d) {
  const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
  const doc = await PDFDocument.create();
  const page = doc.addPage([595.28, 841.89]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const ink = rgb(0.137, 0.118, 0.2); const coral = rgb(1, 0.416, 0.357);
  const mut = rgb(0.45, 0.43, 0.5); const hair = rgb(0.87, 0.85, 0.88);
  const M = 46; const W = 595.28; const R = W - M;
  const T = (s, x, y, sz, f, c) => page.drawText(String(s == null ? '' : s), { x, y, size: sz, font: f || font, color: c || ink });
  const TR = (s, xr, y, sz, f, c) => { s = String(s == null ? '' : s); const w = (f || font).widthOfTextAtSize(s, sz); page.drawText(s, { x: xr - w, y, size: sz, font: f || font, color: c || ink }); };
  let y = 792;
  T('Ti', M, y, 20, bold, coral); T('-Services', M + bold.widthOfTextAtSize('Ti', 20), y, 20, bold, ink);
  T('Services à la demande - Saint-Barthélemy', M, y - 14, 8.5, font, mut);
  TR('PROCURATION', R, y + 1, 20, bold, ink);
  TR('Retrait de courrier / colis par un tiers', R, y - 14, 9, font, mut);
  y -= 34;
  page.drawLine({ start: { x: M, y }, end: { x: R, y }, thickness: 1, color: hair }); y -= 24;
  y = wrapPdf(page, font, 11, ink, 'Je soussigné(e) ' + (d.recipient || '-') + ', destinataire, donne procuration à ' + (d.providerName || 'le prestataire mandaté par Ti-Services') + ' pour retirer en mon nom, au bureau de poste de ' + (d.poste || '-') + ', le(s) pli(s) et colis désignés ci-dessous.', M, y, R - M, 16);
  y -= 16;
  page.drawRectangle({ x: M, y: y - 5, width: R - M, height: 20, color: rgb(0.98, 0.965, 0.955) });
  T('Type', M + 6, y + 1, 9, bold, ink); T("N° d'avis", M + 250, y + 1, 9, bold, ink);
  y -= 13; page.drawLine({ start: { x: M, y }, end: { x: R, y }, thickness: 0.7, color: hair }); y -= 16;
  const items = d.items || [];
  if (items.length) { items.forEach((it) => { T(it.type || 'Objet', M + 6, y, 10, font, ink); T(it.num || '-', M + 250, y, 10, font, ink); y -= 16; }); }
  else { T('-', M + 6, y, 10, font, mut); y -= 16; }
  y -= 4; page.drawLine({ start: { x: M, y }, end: { x: R, y }, thickness: 0.7, color: hair }); y -= 22;
  T('PIÈCES JOINTES', M, y, 8, bold, mut); y -= 13;
  y = wrapPdf(page, font, 9, mut, "Copie de la pièce d'identité du destinataire. Le mandataire présentera sa propre pièce d'identité originale au guichet.", M, y, R - M, 12);
  y -= 22;
  T('Fait à Saint-Barthélemy', M, y, 9, font, mut);
  if (d.dateFromStr || d.dateToStr) T('Période : ' + (d.dateFromStr || '') + ' -> ' + (d.dateToStr || ''), M, y - 13, 9, font, mut);
  TR('Signature du destinataire', R, y + 30, 8, bold, mut);
  if (d.signatureBytes) {
    try { const png = await doc.embedPng(d.signatureBytes); const sw = 150; const sh = Math.min(png.height * (sw / png.width), 56); page.drawImage(png, { x: R - sw, y: y - 4, width: sw, height: sh }); } catch (e) { console.warn('procuration sig embed', e); }
  }
  TR(d.signedDateStr ? ('Signé électroniquement le ' + d.signedDateStr) : 'Signé électroniquement via Ti-Services', R, y - 12, 7.5, font, mut);
  y -= 40;
  const legal = [
    "Procuration établie via Ti-Services (mise en relation). Certains plis « à remettre en main propre » (actes d'huissier, plis judiciaires) ne peuvent être retirés par un tiers.",
    'Document valable pour la période indiquée. Ti-Services est un service édité par C.C.S - Construction Conseils et Services, SAS.',
  ];
  legal.forEach((p) => { y = wrapPdf(page, font, 7.5, mut, p, M, y, R - M, 10); y -= 3; });
  const bytes = await doc.save();
  return Buffer.from(bytes).toString('base64');
}

/* LES DONNÉES DE LA FACTURE — une seule porte pour l'e-mail (emailClientInvoice) et le
   téléchargement (invoicePdf). Plus de numéro de secours : une facture porte le numéro de
   sa série, ou n'existe pas encore (« numéro unique, séquence chronologique et continue »). */
function msDeTs(t) { try { return t ? (t.toMillis ? t.toMillis() : (t.toDate ? t.toDate().getTime() : Number(t) || 0)) : 0; } catch (_) { return 0; } }
function donneesFacture(r, client) {
  const { lines, total } = invoiceLines(r);
  return {
    invNo: String(r.saleInvoiceNo || r.invNo || ''),
    orderNo: (NC.numeroValide(r.orderNo) && !r.orderNoTardif) ? String(r.orderNo) : '',
    dateStr: frDate(r.settledAt),
    datePrestaStr: MF.dateFrLongue(MF.datePrestationISO({ doneProAtMs: msDeTs(r.doneProAt), dateISO: r.dateISO })),
    provider: { legal: r.providerLegal || r.providerName || 'Artisan Ti-Services', address: r.providerAddress || '', siret: r.providerSiret || '', statusType: r.providerStatusType || '', legalForm: r.providerLegalForm || '', capital: r.providerCapital || '', rcsCity: r.providerRcsCity || '' },
    client: { name: client.name, company: client.company || '', siret: client.siret || '', zone: r.zone || '' },
    lines, total,
  };
}

exports.emailClientInvoice = onDocumentUpdated({document: 'requests/{reqId}', secrets: [SMTP_PASS]}, async (event) => {
  const before = (event.data && event.data.before && event.data.before.data()) || {};
  const after = (event.data && event.data.after && event.data.after.data()) || {};
  // Bascule « commission réglée » (n° de facture figé) — une seule fois.
  if (before.commissionSettled || !after.commissionSettled) return;
  if (after.invoiceEmailed) return;
  const clientUid = after.clientUid;
  if (!clientUid) { console.log('emailClientInvoice : demande sans clientUid, ignorée.'); return; }
  const db = getFirestore();
  let email = ''; let clientName = after.clientName || 'Client'; let company = ''; let csiret = '';
  try {
    const u = (await db.collection('users').doc(clientUid).get()).data() || {};
    email = u.email || '';
    if (u.name) clientName = u.name;
    if (u.isPro) { company = u.company || ''; csiret = u.siret || ''; }
  } catch (_) {}
  if (!email) { console.log('emailClientInvoice : pas d\'e-mail client, ignoré.'); return; }
  // NUMÉRO : si le règlement n'a pas pu l'attribuer, on l'attribue ici (même porte,
  // même transaction). Sans numéro, AUCUNE facture ne part : un numéro fabriqué
  // casserait la séquence de la série.
  let saleNo = after.saleInvoiceNo || '';
  if (!saleNo && after.providerUid) {
    try {
      saleNo = await attribuerNumeroFacture(db, after.providerUid);
      await event.data.after.ref.update({ saleInvoiceNo: saleNo });
      await db.collection('ledger').doc(event.params.reqId).set({ invNo: saleNo }, { merge: true });
    } catch (e) { console.error('emailClientInvoice numérotation', event.params.reqId, e); saleNo = ''; }
  }
  if (!saleNo) { console.error('emailClientInvoice : facture sans numéro, non envoyée', event.params.reqId); return; }
  const F = donneesFacture(Object.assign({}, after, { saleInvoiceNo: saleNo }), { name: clientName, company, siret: csiret });
  const { invNo, dateStr, total } = F;
  const svcName = (after.serviceName || 'prestation').toString().slice(0, 80);
  let pdfB64 = '';
  try { pdfB64 = await buildInvoicePdf(F); } catch (e) { console.warn('buildInvoicePdf', e); }
  const message = {
    subject: 'Votre facture Ti-Services - ' + svcName + ' (n° ' + invNo + ')',
    html: '<p>Bonjour ' + escHtmlS(String(clientName).split(' ')[0]) + ',</p>' +
          '<p>Merci d\'avoir fait appel à <b>Ti-Services</b>. Vous trouverez ci-joint votre facture (PDF) pour la prestation « ' + escHtmlS(svcName) + ' » du ' + (F.datePrestaStr || dateStr) + '.</p>' +
          (F.orderNo ? '<p>Votre numéro de commande : <b>' + escHtmlS(F.orderNo) + '</b>. Citez-le si vous nous contactez.</p>' : '') +
          '<p>Elle reste également disponible à tout moment dans l\'application, rubrique « Historique &amp; factures ».</p>' +
          '<p>À très vite,<br>L\'équipe Ti-Services</p>',
  };
  if (pdfB64) message.attachments = [{ filename: 'Facture-Ti-Services-' + invNo + '.pdf', content: pdfB64, encoding: 'base64' }];
  try {
    await sendMail(db, email, message);
    await event.data.after.ref.update({ invoiceEmailed: true, invoiceEmailedAt: FieldValue.serverTimestamp() });
    console.log('Facture client envoyée à ' + email + ' (n° ' + invNo + ', ' + total + ' €)');
  } catch (e) { console.warn('emailClientInvoice send', e); }
});

/* Entonnoir d'installation : compteurs ANONYMES (aucune donnée personnelle) —
 * visites → guide d'installation ouvert → app réellement installée, ventilés par
 * plateforme. Écrits ici (Admin SDK) pour garder les règles Firestore fermées à
 * l'écriture ; le client déduplique (1×/jour, installé 1×/appareil) et appelle en
 * fire-and-forget. Doc settings/installFunnel_{prod|beta}, lu par la console admin. */
const FUNNEL_EVENTS = ['visit', 'guide', 'installed'];
const FUNNEL_PLATFORMS = ['ios', 'android', 'desktop'];
/* LE JOUR EST CELUI DE SAINT-BARTHÉLEMY, pas celui du serveur. L'île est à UTC−4 et
 * ne change jamais d'heure : découper en UTC ferait basculer la journée à 20 h locales,
 * et « hier » contiendrait une soirée entière d'aujourd'hui. Sur un tableau de bord qui
 * sert à juger d'un lancement, c'est la différence entre une soirée creuse et une bonne
 * journée. Repli arithmétique si le fuseau manque à l'exécution. */
function jourStBarth(d) {
  const t = d instanceof Date ? d : new Date();
  try {
    return new Intl.DateTimeFormat('en-CA', {timeZone: 'America/St_Barthelemy'}).format(t);
  } catch (_) {
    try {
      return new Intl.DateTimeFormat('en-CA', {timeZone: 'America/Guadeloupe'}).format(t);
    } catch (__) {
      return new Date(t.getTime() - 4 * 3600 * 1000).toISOString().slice(0, 10);
    }
  }
}
exports.trackFunnel = onCall(async (request) => {
  const d = request.data || {};
  const ev = String(d.event || '');
  const pf = String(d.platform || '');
  const env = d.env === 'prod' ? 'prod' : 'beta';
  const did = String(d.did || '').slice(0, 64);
  if (!FUNNEL_EVENTS.includes(ev) || !FUNNEL_PLATFORMS.includes(pf)) {
    throw new HttpsError('invalid-argument', 'Événement inconnu.');
  }
  if (!/^[a-f0-9-]{16,64}$/i.test(did)) throw new HttpsError('invalid-argument', 'Identifiant invalide.');
  const db = getFirestore();
  // APPAREILS UNIQUES : chaque appareil porte un identifiant anonyme stable (généré
  // côté client, aucune donnée personnelle). Une transaction n'incrémente le compteur
  // que la PREMIÈRE fois que CET appareil franchit CETTE étape — les revisites, les
  // rechargements et les doublons ne comptent plus. Champs « u_* » : nouveau comptage
  // unique ; les anciens champs (comptage avec doublons) restent archivés dans le doc.
  const devRef = db.collection('funnelDevices_' + env).doc(did);
  const cntRef = db.doc('settings/installFunnel_' + env);
  await db.runTransaction(async (tx) => {
    const dev = await tx.get(devRef);
    const dd = dev.exists ? (dev.data() || {}) : {};
    if (dd[ev]) return; // déjà compté pour cet appareil
    const dpatch = {updatedAt: FieldValue.serverTimestamp()};
    dpatch[ev] = true; dpatch[ev + 'Pf'] = pf;
    // LA DATE DE L'ÉTAPE, et pas seulement celle de la dernière écriture. `updatedAt`
    // était écrasé à chaque franchissement : on ne pouvait pas dire QUAND cet appareil
    // avait visité, ni combien de temps s'était écoulé avant qu'il installe. Posée une
    // seule fois par étape (la transaction sort plus haut si l'étape est déjà comptée),
    // donc elle ne bouge plus jamais. Les appareils d'avant ne l'ont pas : la console
    // le DIT au lieu de présenter un total amputé.
    dpatch[ev + 'At'] = FieldValue.serverTimestamp();
    tx.set(devRef, dpatch, {merge: true});
    const upd = {updatedAt: FieldValue.serverTimestamp()};
    upd['u_' + ev + '_total'] = FieldValue.increment(1);
    upd['u_' + ev + '_' + pf] = FieldValue.increment(1);
    tx.set(cntRef, upd, {merge: true});
    // UN DOCUMENT PAR JOUR, plutôt qu'une carte de jours dans le document des totaux :
    // celui-ci est lu par la console à chaque ouverture, et une carte qui grossit d'une
    // ligne par jour finit par le plafond du mébioctet. Un document par jour ne grossit
    // jamais, et se lit par tranche (les trente derniers).
    const dayRef = db.doc('funnelDays_' + env + '/' + jourStBarth());
    const dpat = {j: jourStBarth(), updatedAt: FieldValue.serverTimestamp()};
    dpat[ev] = FieldValue.increment(1);
    dpat[ev + '_' + pf] = FieldValue.increment(1);
    tx.set(dayRef, dpat, {merge: true});
  });
  return {ok: true};
});

/* « JE N'ARRIVE PAS À INSTALLER L'APPLICATION » — on rappelle.
 *
 * L'entonnoir mesure QUE les gens s'arrêtent à l'installation ; il ne dit pas POURQUOI,
 * et personne ne va écrire pour le raconter. Le guide d'installation offre donc une
 * porte de sortie : la personne laisse son NUMÉRO, nous recevons un e-mail, on la joint.
 * C'est le seul moyen de savoir ce qui bloque sur un appareil qu'on n'a pas en main.
 *
 * APPELABLE SANS COMPTE, parce que le guide s'affiche AVANT l'inscription — c'est même
 * là que le blocage est le plus coûteux. Donc trois bornes, pas une :
 *   — l'identifiant d'appareil anonyme (`did`), le même que l'entonnoir, au même format ;
 *   — UNE alerte par appareil et par jour, réservée par un `create()` qui échoue si elle
 *     existe déjà : on ne gronde pas celui qui touche deux fois, on ne renvoie rien ;
 *   — un numéro qui RESSEMBLE à un numéro, et des champs bornés.
 *
 * ET L'ALERTE EST ÉCRITE AVANT D'ÊTRE ENVOYÉE : si le courriel échoue (SMTP en panne,
 * boîte pleine), le numéro est tout de même dans la base, et l'appel reste possible.
 * L'inverse perdrait la seule chose qui compte ici. */
exports.signalerInstallation = onCall({secrets: [SMTP_PASS]}, async (request) => {
  const d = request.data || {};
  const did = String(d.did || '').slice(0, 64);
  if (!/^[a-f0-9-]{16,64}$/i.test(did)) throw new HttpsError('invalid-argument', 'Identifiant invalide.');
  const phoneBrut = String(d.phone || '').trim().slice(0, 30);
  const chiffres = phoneBrut.replace(/[^0-9]/g, '');
  if (chiffres.length < 6) throw new HttpsError('invalid-argument', 'Numéro de téléphone requis.');
  const nom = String(d.name || '').trim().slice(0, 80);
  const quoi = String(d.platform || '').trim().slice(0, 60);
  const role = d.role === 'pro' ? 'pro' : (d.role === 'concierge' ? 'concierge' : 'client');
  const uid = (request.auth && request.auth.uid) || '';
  const email = (request.auth && request.auth.token && request.auth.token.email) || '';
  const db = getFirestore();

  const jour = jourStBarth();
  try {
    await db.collection('installAlerts').doc(did + '_' + jour).create({
      did: did, jour: jour, phone: phoneBrut, name: nom, platform: quoi, role: role,
      uid: uid, email: email, statut: 'nouveau', createdAt: FieldValue.serverTimestamp(),
    });
  } catch (_) {
    // Déjà signalé aujourd'hui depuis cet appareil : rien de neuf à nous apprendre,
    // et surtout rien de fautif à annoncer à la personne.
    return {ok: true, deja: true};
  }

  try {
    await sendMail(db, ADMIN_EMAIL, {
      subject: 'Ti-Services · Installation bloquée, rappeler le ' + phoneBrut,
      html: '<p><b>' + escHtmlS(nom || email || 'Quelqu\'un') + '</b> n\'arrive pas à installer l\'application' +
            ' et demande qu\'on le rappelle.</p>' +
            '<p><b>Téléphone :</b> ' + escHtmlS(phoneBrut) + '</p>' +
            (quoi ? '<p><b>Appareil :</b> ' + escHtmlS(quoi) + '</p>' : '') +
            '<p><b>Côté :</b> ' + escHtmlS(role === 'pro' ? 'prestataire' : role === 'concierge' ? 'conciergerie' : 'client') +
            (uid ? ', compte déjà créé' : ', pas encore inscrit') + '</p>' +
            (email ? '<p><b>E-mail du compte :</b> ' + escHtmlS(email) + '</p>' : '') +
            '<p>Appelez-le : c\'est la seule façon de savoir ce qui bloque sur son appareil.</p>',
    });
  } catch (e) { console.warn('install alert mail', (e && e.message) || e); }

  console.log('Installation bloquée, ' + role + ', ' + quoi + (uid ? ', uid ' + uid : ''));
  return {ok: true};
});

/* LE DÉTAIL DE L'ENTONNOIR — « il faut le rendre plus précis, avec les jours ou autre
 * détail » (18/09/2026). Les totaux disent 368 visiteurs et 58 installées DEPUIS
 * TOUJOURS : on ne peut ni voir un lancement décoller, ni voir une semaine s'effondrer.
 *
 * TOUT EST CALCULÉ ICI, et non dans la console : les journées et les appareils vivent
 * dans des collections FERMÉES (aucune règle ne les ouvre, contrairement au document des
 * totaux, que `settings/{doc}` rend public depuis toujours). Le détail d'un lancement —
 * qui installe, quand, depuis quel appareil — n'a pas à être lisible par le premier
 * venu, et le passer par une fonction réservée à l'administrateur est ce qui l'évite.
 *
 * LE DÉLAI est rendu en MÉDIANE et non en moyenne : une seule personne qui installe
 * trois semaines après sa visite déplace une moyenne, jamais une médiane. Et il ne porte
 * que sur les appareils qui ont les DEUX dates — les autres sont comptés à part et dits,
 * plutôt que de laisser croire que la médiane porte sur tout le monde. */
exports.funnelDetail = onCall(async (request) => {
  const who = (request.auth && request.auth.token && request.auth.token.email) || '';
  if (!who || who.toLowerCase() !== ADMIN_EMAIL.toLowerCase()) {
    throw new HttpsError('permission-denied', 'Réservé à l\'administrateur.');
  }
  const env = (request.data && request.data.env) === 'prod' ? 'prod' : 'beta';
  const db = getFirestore();
  const JOURS = 30;
  // Les trente derniers jours, y compris ceux où il ne s'est RIEN passé : un trou dans
  // une frise se lit comme une absence de mesure, un zéro se lit comme une journée sans
  // installation. Ce n'est pas la même information.
  const cles = [];
  const auj = new Date();
  for (let i = JOURS - 1; i >= 0; i--) cles.push(jourStBarth(new Date(auj.getTime() - i * 86400000)));
  const snaps = await db.getAll(...cles.map((k) => db.doc('funnelDays_' + env + '/' + k)));
  const jours = snaps.map((sn, i) => {
    const d = sn.exists ? (sn.data() || {}) : {};
    return {
      j: cles[i],
      visit: Number(d.visit) || 0,
      guide: Number(d.guide) || 0,
      installed: Number(d.installed) || 0,
      ios: Number(d.installed_ios) || 0,
      android: Number(d.installed_android) || 0,
      desktop: Number(d.installed_desktop) || 0,
    };
  });
  // Les dernières installations datées. `orderBy` écarte de lui-même les appareils qui
  // n'ont pas le champ — c'est-à-dire tous ceux d'avant cette mise en ligne : on ne les
  // fait pas passer pour récents, on les compte séparément.
  /* « 0 MIN » N'EST PAS UN DÉLAI (23/09/2026). La carte annonçait « Délai visite →
     installation : 0 min (médiane sur 7 appareils) », et sept installations sur neuf
     disaient « 0 min après sa visite ». C'était flatteur et faux. Au premier lancement,
     l'application poste `visit` PUIS `installed` dans le même souffle si elle se découvre
     déjà installée — et c'est le cas ORDINAIRE sur iPhone, où l'application installée a
     son propre stockage : la première fois qu'on la voit, elle est déjà là. Les deux
     horodatages sont alors séparés de quelques millisecondes.
     Ce que cela dit n'est pas « les gens installent tout de suite », c'est « on ne l'a
     jamais vue avant ». On ne peut mesurer un délai QUE sur un appareil vu d'abord dans
     un navigateur — l'ordinateur à 23 min du relevé. Les autres sont comptés à part et
     nommés, plutôt que de tirer la médiane à zéro. */
  const MEME_VISITE_MS = 60000;
  let recentes = []; let avecDate = 0; let delais = []; let memeVisite = 0;
  try {
    const q = await db.collection('funnelDevices_' + env)
      .orderBy('installedAt', 'desc').limit(40).get();
    recentes = q.docs.map((d) => {
      const v = d.data() || {};
      const at = v.installedAt && v.installedAt.toMillis ? v.installedAt.toMillis() : 0;
      const vu = v.visitAt && v.visitAt.toMillis ? v.visitAt.toMillis() : 0;
      const ecart = (at && vu && at >= vu) ? (at - vu) : null;
      const dEnMemeTemps = ecart !== null && ecart < MEME_VISITE_MS;
      const min = ecart === null ? null : Math.round(ecart / 60000);
      if (ecart !== null && !dEnMemeTemps) delais.push(min);
      if (dEnMemeTemps) memeVisite++;
      return {at, pf: String(v.installedPf || ''), min, dejaInstallee: dEnMemeTemps};
    }).filter((r) => r.at);
  } catch (e) { console.warn('funnelDetail recentes', e); }
  try {
    const c = await db.collection('funnelDevices_' + env).orderBy('installedAt', 'desc').count().get();
    avecDate = (c.data() || {}).count || 0;
  } catch (_) { avecDate = recentes.length; }
  /* ET COMBIEN DE VISITES SONT DATÉES. La frise des trente jours montre 88 visiteurs
     quand le total en annonce 456 : la différence n'est pas une chute de trafic, c'est
     que la mesure par jour est plus jeune que le parc. Une frise vide à gauche se lit
     comme « personne n'est venu » — c'est la même faute que le compteur à zéro, et elle
     se corrige de la même façon : en DISANT ce qui n'est pas mesuré. `null` si le
     comptage échoue : on préfère se taire que d'annoncer un écart inventé. */
  let visitesDatees = null;
  try {
    const c = await db.collection('funnelDevices_' + env).orderBy('visitAt', 'desc').count().get();
    visitesDatees = (c.data() || {}).count || 0;
  } catch (e) { console.warn('funnelDetail visitesDatees', e); }
  delais = delais.sort((a, b) => a - b);
  const med = delais.length ? delais[Math.floor((delais.length - 1) / 2)] : null;
  /* LES TOTAUX SE RECOMPTENT, ILS NE SE LISENT PLUS DANS UN COMPTEUR. La carte affichait
   * « Visiteurs 0 · Guide ouvert 0 · Installées 0 » au-dessus de « 24 visiteurs · 2
   * installées » sur les sept derniers jours, et nommait deux installations du jour avec
   * l'heure : deux moitiés de la même carte qui se contredisaient, et celle qui disait
   * zéro était celle qu'on lit en premier. Les deux chiffres ne venaient pas du même
   * endroit — le haut d'un document de compteurs lu DEPUIS LE NAVIGATEUR
   * (`settings/installFunnel_*`), le bas des journées lues ici. Un compteur cumulé ne
   * peut que dériver : une remise à zéro, une restitution de sauvegarde, une écriture
   * perdue, et il ment sans que rien ne le dise.
   *
   * La VÉRITÉ est la collection des appareils : un document par appareil, un champ par
   * étape franchie. On la compte — `count()` n'en rapatrie aucun document, il rend un
   * nombre — et le total ne peut plus s'écarter de ce que la frise montre, puisque c'est
   * la même source. Les trois filtres portent sur UN champ chacun : les index simples de
   * Firestore suffisent, aucun index composite à créer. `installedPf` n'existe que si
   * l'étape « installed » a été comptée (les deux s'écrivent dans la même transaction),
   * donc il désigne bien les installations et rien d'autre. */
  const compte = async (champ, val) => {
    try {
      const c = await db.collection('funnelDevices_' + env).where(champ, '==', val).count().get();
      return (c.data() || {}).count || 0;
    } catch (e) { console.warn('funnelDetail compte ' + champ, e); return null; }
  };
  const [tv, tg, ti, pIos, pAnd, pDesk] = await Promise.all([
    compte('visit', true), compte('guide', true), compte('installed', true),
    compte('installedPf', 'ios'), compte('installedPf', 'android'), compte('installedPf', 'desktop'),
  ]);
  // UN COMPTAGE MANQUÉ N'EST PAS UN ZÉRO : si une seule des requêtes n'a pas abouti, on
  // ne rend pas de totaux du tout — la console le dit alors, au lieu d'afficher un parc
  // vide qui se lirait comme « personne n'a installé ».
  const totaux = [tv, tg, ti, pIos, pAnd, pDesk].some((x) => x === null) ? null : {
    visit: tv, guide: tg, installed: ti, ios: pIos, android: pAnd, desktop: pDesk,
  };
  return {
    jours,
    recentes: recentes.slice(0, 12),
    delaiMedianMin: med,
    delaiN: delais.length,
    // Combien d'appareils ne peuvent pas porter de délai, parce qu'on les a découverts
    // déjà installés. Le dire vaut mieux que de les fondre dans une médiane à zéro.
    dejaInstallees: memeVisite,
    installeesDatees: avecDate,
    visitesDatees: visitesDatees,
    jourDuJour: jourStBarth(),
    totaux,
  };
});

/* Téléchargement à la demande de la facture PDF (bouton « Télécharger le PDF » de
 * l'app). On régénère EXACTEMENT le même document vectoriel que celui envoyé par
 * e-mail, à partir de la demande figée dans Firestore — donc un vrai fichier .pdf,
 * sans passer par la boîte d'impression du navigateur. Réservé au client concerné,
 * au prestataire assigné et à l'admin. */
/* LE PROFIL DEPUIS LE SIRET (l'éditeur, 25/11/2026). Lit l'API publique « Recherche
   d'entreprises » (DINUM, données Sirene/RNE, sans clé) et rend la fiche et l'écart avec
   le profil. N'ÉCRIT RIEN : la personne voit l'écart et applique (le prestataire sur sa
   fiche, l'administrateur depuis la console). Le téléphone n'appelle jamais l'API
   lui-même. data : { siret? } pour soi, { uid } pour l'administrateur. */
exports.ficheSiret = onCall(async (request) => {
  // Sans connexion : seulement une recherche sur le SIRET donné (inscription commencée
  // avant le compte ; données publiques). Lire un profil exige d'en être le titulaire,
  // ou l'administrateur.
  const uid = (request.auth && request.auth.uid) || '';
  const who = (request.auth && request.auth.token && request.auth.token.email) || '';
  const admin = !!who && who.toLowerCase() === ADMIN_EMAIL.toLowerCase();
  const d = request.data || {};
  const db = getFirestore();
  let cible = uid;
  if (d.uid && d.uid !== uid) {
    if (!admin) throw new HttpsError('permission-denied', 'Réservé à l\'administrateur.');
    cible = String(d.uid);
  }
  let profil = {};
  if (cible) { try { const a = await db.collection('artisans').doc(cible).get(); profil = a.exists ? (a.data() || {}) : {}; } catch (_) {} }
  const siret = FS.siretPropre(d.siret) || FS.siretPropre(profil.siret);
  if (!siret) throw new HttpsError('invalid-argument', 'SIRET de 14 chiffres requis.');
  let json = null;
  try {
    const rep = await fetch('https://recherche-entreprises.api.gouv.fr/search?q=' + siret + '&page=1&per_page=1',
      { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
    if (!rep.ok) throw new Error('HTTP ' + rep.status);
    json = await rep.json();
  } catch (e) {
    console.warn('ficheSiret', siret.slice(0, 9), e && e.message);
    throw new HttpsError('unavailable', 'Répertoire Sirene injoignable, réessayez dans un instant.');
  }
  const fiche = FS.ficheDepuisSirene(json, siret);
  return { fiche, ecart: FS.ecartProfil(profil, fiche) };
});

exports.invoicePdf = onCall(async (request) => {
  const uid = request.auth && request.auth.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Connexion requise.');
  const reqId = String((request.data && request.data.reqId) || '').trim();
  if (!reqId) throw new HttpsError('invalid-argument', 'Facture introuvable.');
  const db = getFirestore();
  const snap = await db.collection('requests').doc(reqId).get();
  if (!snap.exists) throw new HttpsError('not-found', 'Facture introuvable.');
  const r = snap.data() || {};
  const email = (request.auth.token && request.auth.token.email) || '';
  const admin = !!email && email.toLowerCase() === ADMIN_EMAIL.toLowerCase();
  if (r.clientUid !== uid && r.providerUid !== uid && !admin) {
    throw new HttpsError('permission-denied', 'Accès refusé.');
  }
  if (!(r.saleInvoiceNo || r.invNo)) throw new HttpsError('failed-precondition', 'Facture en cours de numérotation, réessayez dans un instant.');
  let clientName = r.clientName || 'Client'; let company = ''; let csiret = '';
  try {
    const u = (await db.collection('users').doc(r.clientUid).get()).data() || {};
    if (u.name) clientName = u.name;
    if (u.isPro) { company = u.company || ''; csiret = u.siret || ''; }
  } catch (_) {}
  const F = donneesFacture(r, { name: clientName, company, siret: csiret });
  const invNo = F.invNo;
  let pdf = '';
  try { pdf = await buildInvoicePdf(F); } catch (e) { console.warn('invoicePdf build', e); throw new HttpsError('internal', 'Génération du PDF impossible.'); }
  return { pdf, invNo, filename: 'Facture-Ti-Services-' + invNo + '.pdf' };
});

// Téléchargement de la PROCURATION en PDF (mandat de retrait de colis) : régénère un
// vrai document signé à partir de la demande + des détails privés. Réservé au client
// concerné, au prestataire assigné et à l'admin.
exports.procurationPdf = onCall(async (request) => {
  const uid = request.auth && request.auth.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Connexion requise.');
  const reqId = String((request.data && request.data.reqId) || '').trim();
  if (!reqId) throw new HttpsError('invalid-argument', 'Demande introuvable.');
  const db = getFirestore();
  const snap = await db.collection('requests').doc(reqId).get();
  if (!snap.exists) throw new HttpsError('not-found', 'Demande introuvable.');
  const r = snap.data() || {};
  if (r.service !== 'colis') throw new HttpsError('failed-precondition', 'Cette demande n’a pas de procuration.');
  const email = (request.auth.token && request.auth.token.email) || '';
  const admin = !!email && email.toLowerCase() === ADMIN_EMAIL.toLowerCase();
  if (r.clientUid !== uid && r.providerUid !== uid && !admin) throw new HttpsError('permission-denied', 'Accès refusé.');
  let det = {};
  try { det = (await db.collection('requests').doc(reqId).collection('private').doc('details').get()).data() || {}; } catch (_) {}
  const colis = det.colis || {};
  const TYPES = { recommande: 'Recommandé', colis: 'Colis', suivi: 'Lettre suivie', autre: 'Autre' };
  const items = (colis.items || []).map((it) => ({ type: TYPES[it.type] || 'Objet', num: it.num || '' }));
  let signatureBytes = null;
  const sig = r.colisSignature || '';
  if (sig && /^data:image\/png;base64,/.test(sig)) { try { signatureBytes = Buffer.from(sig.replace(/^data:image\/png;base64,/, ''), 'base64'); } catch (_) {} }
  let pdf = '';
  try {
    pdf = await buildProcurationPdf({
      recipient: colis.recipient || r.clientName || '',
      providerName: r.providerName || '',
      poste: r.poste || colis.poste || '',
      dateFromStr: (r.dateFrom || colis.dateFrom) ? frDate(r.dateFrom || colis.dateFrom) : '',
      dateToStr: (r.dateTo || colis.dateTo) ? frDate(r.dateTo || colis.dateTo) : '',
      items,
      signatureBytes,
      signedDateStr: r.colisSignedAt ? frDate(r.colisSignedAt) : '',
    });
  } catch (e) { console.warn('procurationPdf build', e); throw new HttpsError('internal', 'Génération du PDF impossible.'); }
  return { pdf, filename: 'Procuration-Ti-Services-' + reqId.slice(-5) + '.pdf' };
});

/* ============================================================================
 * E-MAIL DE BIENVENUE — à la création d'un compte, un e-mail soigné à la charte
 * Ti-Services. Deux versions distinctes : CLIENT (réserver un intervenant) et
 * INTERVENANT / prestataire (profil enregistré, recevoir des missions). Aucune
 * mention d'argent ni de commission. Rappelle d'installer l'application + comment.
 * ========================================================================== */
function welcomeFeatureRow(dot, title, txt) {
  return '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:14px"><tr>' +
    '<td width="30" valign="top"><div style="width:11px;height:11px;border-radius:50%;background:' + dot + ';margin-top:5px"></div></td>' +
    '<td><b style="font-size:14px;color:#231E33">' + title + '</b>' +
    '<div style="font-size:13px;color:#6b6577;margin-top:2px;line-height:1.5">' + txt + '</div></td></tr></table>';
}

function welcomeHtml(first, role) {
  const app = APP_URL.replace(/\/$/, '');
  const isPro = (role === 'artisan' || role === 'concierge' || role === 'pro');
  // Accents : corail pour les clients, sarcelle (teal) pour les intervenants.
  const { c1, c2, btn, dot } = mailPalette(isPro);
  const name = escHtmlS(first);

  const intro = isPro ?
    ('Votre <b>compte intervenant</b> Ti-Services est créé&nbsp;! Dernière étape&nbsp;: <b>complétez votre profil</b> ' +
     'dans l\'application (en quelques minutes) pour <b>envoyer votre candidature</b>. Dès qu\'elle est validée par ' +
     'notre équipe, vous recevrez vos premières <b>demandes de mission</b>, partout à Saint-Barthélemy.') :
    ('Votre compte <b>Ti-Services</b> est créé, votre inscription est confirmée. Réservez en quelques minutes un ' +
     'intervenant local et de confiance, où que vous soyez à Saint-Barth : ménage, jardinage, coiffure, sport, ' +
     'garde d\'enfants, et bien plus.');

  const feats = isPro ? (
    welcomeFeatureRow(dot, 'Des missions dans toute l\'île', 'Recevez toutes les demandes de Saint-Barthélemy pour vos métiers, selon les créneaux que vous choisissez.') +
    welcomeFeatureRow(dot, 'Vous gardez la main', 'Vous acceptez uniquement les missions qui vous conviennent et gérez votre agenda.') +
    welcomeFeatureRow(dot, 'Un cadre sérieux', 'Profils vérifiés et assurés : un environnement de confiance pour vous et vos clients.')
  ) : (
    welcomeFeatureRow(dot, 'Des intervenants vérifiés', 'Identité, SIRET et assurance contrôlés avant l\'activation de chaque profil.') +
    welcomeFeatureRow(dot, '100 % Saint-Barth', 'Des professionnels locaux, disponibles à la demande, près de chez vous.') +
    welcomeFeatureRow(dot, 'Suivi en direct', 'Vous suivez votre intervention et échangez avec votre intervenant dans l\'app.')
  );

  const ctaLabel = isPro ? 'Ouvrir mon espace' : 'Ouvrir Ti-Services';

  // BLOC CROISÉ : chacun des deux mondes propose l'autre. Un client peut aussi être
  // professionnel (et inversement) — avec une AUTRE adresse e-mail, chaque compte ayant
  // la sienne. Le lien ouvre DIRECTEMENT le bon formulaire d'inscription dans l'app
  // (deep-links ?open=pro-signup / ?open=client-signup). Plus de bloc « installez
  // l'application » : l'inscription ne se fait aujourd'hui qu'APRÈS l'installation,
  // ce mail arrive donc toujours chez quelqu'un qui a déjà l'app.
  const crossTitle = isPro ? 'Besoin d\'un service pour vous ?' : 'Vous êtes aussi professionnel ?';
  const crossText = isPro ?
    ('Ti-Services marche dans les deux sens&nbsp;: avec <b>une autre adresse e-mail</b>, créez aussi votre ' +
     '<b>compte client</b> pour réserver ménage, jardinage, coiffure, sport et plus, près de chez vous.') :
    ('Proposez vos services sur Ti-Services et recevez des missions dans toute l\'île. Créez votre ' +
     '<b>profil intervenant</b>, avec <b>une autre adresse e-mail</b> que celle de ce compte.');
  const crossHref = app + (isPro ? '/?open=client-signup' : '/?open=pro-signup');
  const crossLabel = isPro ? 'Créer mon compte client' : 'Devenir intervenant';
  const crossBtn = mailPalette(!isPro).c1;   // l'accent de l'AUTRE monde
  const crossBlock =
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#FBF7F4;border:1px solid #efeae4;border-radius:14px;margin-top:6px">' +
      '<tr><td style="padding:16px 18px">' +
        '<div style="font-size:14px;font-weight:700;color:#231E33">' + crossTitle + '</div>' +
        '<div style="font-size:13px;color:#6b6577;line-height:1.55;margin:6px 0 12px">' + crossText + '</div>' +
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">' +
          mailBouton(crossHref, crossLabel, !isPro) +
        '</td></tr></table>' +
      '</td></tr>' +
    '</table>';

  return '' +
  '<div style="margin:0;padding:0;background:#FBF7F4;font-family:-apple-system,\'Segoe UI\',Roboto,Helvetica,Arial,sans-serif;color:#231E33">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#FBF7F4;padding:24px 12px">' +
      '<tr><td align="center">' +
        '<table role="presentation" width="520" cellpadding="0" cellspacing="0" style="max-width:520px;width:100%;background:#ffffff;border-radius:18px;overflow:hidden">' +
          '<tr><td style="height:6px;background:linear-gradient(90deg,' + c1 + ',' + c2 + ')"></td></tr>' +
          '<tr><td align="center" style="padding:26px 30px 4px">' +
            '<img src="cid:tilogo" width="60" height="60" alt="Ti-Services" style="display:block;border-radius:16px;margin:0 auto 10px">' +
            '<div style="font-size:24px;font-weight:800;letter-spacing:-.02em"><span style="color:' + c1 + '">Ti</span><span style="color:#231E33">-Services</span></div>' +
            '<div style="font-size:12px;color:#8a8494;margin-top:2px">Services à la demande · Saint-Barthélemy</div>' +
          '</td></tr>' +
          '<tr><td style="padding:14px 30px 0">' +
            '<h1 style="font-size:22px;margin:8px 0 0;color:#231E33">Bienvenue ' + name + '&nbsp;!</h1>' +
            '<p style="font-size:15px;line-height:1.6;color:#4a4556;margin:12px 0 0">' + intro + '</p>' +
          '</td></tr>' +
          '<tr><td style="padding:22px 30px 4px">' + feats + '</td></tr>' +
          '<tr><td style="padding:6px 30px 0">' + crossBlock + '</td></tr>' +
          '<tr><td align="center" style="padding:20px 30px 28px">' +
            mailBouton(app, ctaLabel, isPro) +
          '</td></tr>' +
          mailPied('À très vite,') +
        '</table>' +
      '</td></tr>' +
    '</table>' +
  '</div>';
}

/* ============================================================================
 * E-MAIL D'INVITATION ARTISAN — pour prospecter un pro (envoyé à la main depuis la
 * console admin). Même charte que la bienvenue, accent sarcelle. Aucun détail
 * d'argent/commission ; met en avant les missions locales et l'inscription gratuite.
 * ========================================================================== */
function inviteArtisanHtml(name, message) {
  const app = APP_URL.replace(/\/$/, '');
  // Le teal du monde des PRESTATAIRES : ce message invite à le devenir, il n'a rien du
  // monde client. Il était corail « comme l'e-mail de bienvenue client », ce qui était
  // justement l'incohérence relevée.
  const { c1, c2, btn, dot } = mailPalette(true);
  // Salutation sans prénom par défaut (envoi rapide sans risque) ; prénom seulement si fourni.
  const hi = name ? ('Bonjour ' + escHtmlS(name) + ',') : 'Bonjour,';
  const feats =
    welcomeFeatureRow(dot, 'Des missions dans toute l\'île', 'Recevez toutes les demandes de Saint-Barthélemy pour vos métiers, sur les créneaux que vous choisissez.') +
    welcomeFeatureRow(dot, 'Vous gardez la main', 'Vous acceptez seulement les missions qui vous conviennent et gérez votre agenda.') +
    welcomeFeatureRow(dot, 'Un cadre sérieux', 'Profils vérifiés et assurés : un environnement de confiance pour vous et vos clients.') +
    welcomeFeatureRow(dot, 'Inscription gratuite', 'Créez votre profil en quelques minutes, sans engagement.');
  return '' +
  '<div style="margin:0;padding:0;background:#FBF7F4;font-family:-apple-system,\'Segoe UI\',Roboto,Helvetica,Arial,sans-serif;color:#231E33">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#FBF7F4;padding:24px 12px">' +
      '<tr><td align="center">' +
        '<table role="presentation" width="520" cellpadding="0" cellspacing="0" style="max-width:520px;width:100%;background:#ffffff;border-radius:18px;overflow:hidden">' +
          '<tr><td style="height:6px;background:linear-gradient(90deg,' + c1 + ',' + c2 + ')"></td></tr>' +
          '<tr><td align="center" style="padding:26px 30px 4px">' +
            '<img src="cid:tilogo" width="60" height="60" alt="Ti-Services" style="display:block;border-radius:16px;margin:0 auto 10px">' +
            '<div style="font-size:24px;font-weight:800;letter-spacing:-.02em"><span style="color:' + c1 + '">Ti</span><span style="color:#231E33">-Services</span></div>' +
            '<div style="font-size:12px;color:#8a8494;margin-top:2px">Services à la demande · Saint-Barthélemy</div>' +
          '</td></tr>' +
          '<tr><td style="padding:14px 30px 0">' +
            '<h1 style="font-size:22px;margin:8px 0 0;color:#231E33">Rejoignez Ti-Services</h1>' +
            '<p style="font-size:15px;line-height:1.6;color:#4a4556;margin:12px 0 0">' + hi + '</p>' +
            // Texte modifiable par l'admin : inséré ÉCHAPPÉ dans le même gabarit (charte
            // conservée : logo, bandeau, points forts, bouton). Sans texte fourni, le
            // paragraphe standard (avec ses mises en gras) est utilisé.
            (message
              ? String(message).split(/\n{2,}/).map(function (par) {
                  return '<p style="font-size:15px;line-height:1.6;color:#4a4556;margin:10px 0 0">' + escHtmlS(par).replace(/\n/g, '<br>') + '</p>';
                }).join('')
              : '<p style="font-size:15px;line-height:1.6;color:#4a4556;margin:10px 0 0">Votre travail à Saint-Barthélemy correspond exactement à ce que recherchent nos clients. <b>Ti-Services</b> est une nouvelle application <b>100 % Saint-Barth</b> qui met en relation les habitants avec des artisans et intervenants locaux de confiance, et vous recevez vos <b>demandes de mission</b> directement dans l\'application.</p>') +
          '</td></tr>' +
          '<tr><td style="padding:22px 30px 4px">' + feats + '</td></tr>' +
          '<tr><td align="center" style="padding:18px 30px 6px">' +
            mailBouton(app, 'Créer mon profil', true) +
          '</td></tr>' +
          '<tr><td align="center" style="padding:0 30px 26px"><div style="font-size:12px;color:#8a8494">C\'est gratuit et ça prend quelques minutes · <a href="' + app + '" style="color:' + c1 + ';text-decoration:none">ti-services.fr</a></div></td></tr>' +
          mailPied('Au plaisir de vous compter parmi nous,') +
        '</table>' +
      '</td></tr>' +
    '</table>' +
  '</div>';
}

/* ============================================================================
 * E-MAIL « INSCRIPTION VALIDÉE » — envoyé quand l'admin valide un artisan. Même
 * charte que la bienvenue (accent sarcelle intervenant). Annonce la validation,
 * RAPPELLE l'étape Mollie (activation des paiements), précise que la validation
 * Mollie peut prendre jusqu'à 48 h, et qu'à partir de là l'artisan peut recevoir
 * des missions. Le bouton ouvre directement l'écran d'activation des paiements.
 * ========================================================================== */
/**
 * mollieReminderHtml : e-mail de relance « active tes paiements ».
 * Tutoiement volontaire : sur l'île on se parle ainsi, et un courrier qui sonne
 * administratif ne fait bouger personne. Deux choses seulement, jamais plus : activer
 * les paiements, et laisser les notifications ouvertes — c'est le couple qui décide si
 * la personne travaillera ou regardera passer les missions. Ton factuel, jamais
 * culpabilisant : on rappelle la conséquence concrète plutôt que de réclamer une
 * démarche. Au fil des relances le message se resserre — on ne répète pas mot pour mot
 * une chose déjà lue trois fois. Sert aussi à la relance manuelle (sendMollieRelance).
 */
/* DEUX SITUATIONS, ET UNE SEULE ÉTAIT DÉCRITE (21/09/2026).
   Mollie ouvre l'encaissement AVANT d'avoir fini de vérifier le dossier — le code le dit
   ailleurs et s'en sert pour laisser travailler le prestataire (`mollieCanWork`). Il
   existe donc des gens qui PEUVENT accepter des missions et à qui Mollie réclame encore
   une pièce. Ils recevaient chaque lundi « sans compte de paiement, tu ne peux pas
   accepter de mission » et « il faut un compte de paiement à ton nom chez Mollie » :
   deux affirmations fausses pour eux, qui en ont un et qui travaillent. Se tromper une
   fois suffit pour que le message suivant ne soit plus lu.
   `cas` vaut « piece » pour eux, « paiements » pour ceux qui n'ont pas encore de compte
   — le seul cas où la phrase d'origine est vraie. */
function mollieReminderHtml(name, n, cas, duTxt) {
  const app = APP_URL.replace(/\/$/, '');
  const { c1, c2, btn } = mailPalette(true);
  const hi = name ? escHtmlS(String(name).split(/\s+/)[0]) : '';
  const relance = Number(n) || 1;
  const piece = cas === 'piece';
  const titre = piece ? ' te reste un document' : ' te reste une étape';
  const accroche = piece
    ? 'Tu peux <b>accepter des missions</b>&nbsp;: c\'est tes <b>virements</b> qui attendent. Mollie a besoin d\'une pièce pour les ouvrir. Ce que tu gagnes d\'ici là ne se perd pas&nbsp;: c\'est mis de côté et versé dès que ton dossier est complet.'
    /* « TU NE PEUX PAS ACCEPTER DE MISSION » EST DEVENU FAUX (09/10/2026) : accepter
       n'exige plus Mollie. Une relance qui dit faux se fait ignorer, et celle-ci avait
       de surcroît plus fort à dire — ce qu'il a DÉJÀ gagné l'attend. */
    : (duTxt
      ? ('<b>' + escHtmlS(duTxt) + '</b> sont mis de côté pour toi. Ils partent sur ton compte dès que tes paiements sont activés — pas avant.')
      : (relance >= 3
        ? 'Ton profil est validé depuis un moment. Tu peux accepter des missions, mais <b>ton gain restera mis de côté</b> tant que tes paiements ne sont pas activés.'
        : (relance === 2
          ? 'Petit rappel&nbsp;: tu peux accepter des missions, mais tu ne seras <b>payé</b> qu\'une fois tes paiements activés.'
          : 'Ton profil est validé, il ne manque plus que tes <b>paiements</b> pour être réglé.')));
  const bloc1Titre = piece ? '1 · Donne à Mollie ce qui manque' : '1 · Active tes paiements';
  const bloc1Texte = piece
    ? 'Mollie vérifie l\'identité et l\'IBAN de chaque prestataire avant d\'ouvrir ses virements, et il te dit <b>précisément</b> ce qui lui manque (pièce d\'identité, justificatif, IBAN…). L\'application t\'emmène directement sur ton dossier. C\'est <b>une seule fois</b>.'
    : 'Ton argent t\'est versé <b>automatiquement</b> après chaque prestation&nbsp;: pas de facture à courir, pas de virement à réclamer. Pour ça il faut un compte de paiement à ton nom chez <b>Mollie</b>, notre prestataire agréé. C\'est <b>une seule fois</b>, et l\'application te guide question par question.';
  const bloc1Bouton = piece ? 'Compléter mon dossier' : 'Activer mes paiements';
  const finPhrase = piece
    ? 'Mollie vérifie ton dossier&nbsp;: compte jusqu\'à 48&nbsp;h après l\'envoi. Tu reçois ce message chaque semaine tant qu\'il attend quelque chose, il s\'arrête tout seul dès que c\'est réglé.'
    : 'Mollie vérifie ton identité et ton IBAN&nbsp;: ça peut prendre jusqu\'à 48&nbsp;h. Mieux vaut ne pas s\'y prendre au dernier moment. Tu reçois ce message chaque semaine tant que tes paiements ne sont pas actifs, il s\'arrête tout seul dès que c\'est fait.';
  return '' +
  '<div style="margin:0;padding:0;background:#FBF7F4;font-family:-apple-system,\'Segoe UI\',Roboto,Helvetica,Arial,sans-serif;color:#231E33">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#FBF7F4;padding:24px 12px">' +
      '<tr><td align="center">' +
        '<table role="presentation" width="520" cellpadding="0" cellspacing="0" style="max-width:520px;width:100%;background:#ffffff;border-radius:18px;overflow:hidden">' +
          '<tr><td style="height:6px;background:linear-gradient(90deg,' + c1 + ',' + c2 + ')"></td></tr>' +
          '<tr><td align="center" style="padding:26px 30px 4px">' +
            '<img src="cid:tilogo" width="60" height="60" alt="Ti-Services" style="display:block;border-radius:16px;margin:0 auto 10px">' +
            '<div style="font-size:24px;font-weight:800;letter-spacing:-.02em"><span style="color:' + c1 + '">Ti</span><span style="color:#231E33">-Services</span></div>' +
            '<div style="font-size:12px;color:#8a8494;margin-top:2px">Services à la demande · Saint-Barthélemy</div>' +
          '</td></tr>' +
          '<tr><td style="padding:16px 30px 0">' +
            '<h1 style="font-size:21px;margin:6px 0 0;color:#231E33">' + (hi ? (hi + ', il') : 'Il') + titre + '</h1>' +
            '<p style="font-size:15px;line-height:1.6;color:#4a4556;margin:12px 0 0">' + accroche + '</p>' +
            // 1 — les paiements. Le vrai verrou : sans compte Mollie, aucune mission acceptable.
            '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#EAF6F3;border:1px solid #cfece7;border-radius:14px;margin-top:16px">' +
              '<tr><td style="padding:16px 18px">' +
                '<div style="font-size:15px;font-weight:800;color:#231E33">' + bloc1Titre + '</div>' +
                '<div style="font-size:13.5px;color:#4a4556;line-height:1.55;margin-top:7px">' + bloc1Texte + '</div>' +
                '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:14px"><tr><td align="center">' +
                  mailBouton(app + '/?open=missions', bloc1Bouton, true) +
                '</td></tr></table>' +
                '<div style="font-size:12px;color:#8a8494;line-height:1.5;margin-top:10px;text-align:center">Compte quelques minutes, c\'est plus simple depuis un <b>ordinateur</b>.</div>' +
              '</td></tr>' +
            '</table>' +
            // 2 — les notifications. Sans elles, les missions partent avant d'être vues.
            '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#FFF4EF;border:1px solid #f6dcd0;border-radius:14px;margin-top:12px">' +
              '<tr><td style="padding:16px 18px">' +
                '<div style="font-size:15px;font-weight:800;color:#231E33">2 · Laisse tes notifications allumées</div>' +
                '<div style="font-size:13.5px;color:#4a4556;line-height:1.55;margin-top:7px">Une demande part à tous les prestataires du métier en même temps, et <b>le premier qui répond la prend</b>. Sans notification tu l\'apprends trop tard. Vérifie qu\'elles sont bien actives&nbsp;: <b>Compte</b> → <b>Alertes nouvelles demandes</b>.</div>' +
                '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:13px"><tr><td align="center">' +
                  mailBouton(app + '/?open=alerts', 'Vérifier mes notifications', true, true) +
                '</td></tr></table>' +
              '</td></tr>' +
            '</table>' +
            '<p style="font-size:13px;line-height:1.6;color:#8a8494;margin:16px 0 0">' + finPhrase + '</p>' +
            '<p style="font-size:13px;line-height:1.6;color:#8a8494;margin:12px 0 0">Un blocage, une question&nbsp;? Réponds simplement à cet e-mail.</p>' +
          '</td></tr>' +
          mailPied(null, 'Carrefour des 4 Chemins, Marigot, 97133 Saint-Barthélemy') +
        '</table>' +
      '</td></tr>' +
    '</table>' +
  '</div>';
}

/* ACCEPTÉ SANS ASSURANCE : LE DIRE DANS L'E-MAIL QUI L'ACCEPTE.
 * « Un lien qui ouvre un texte explicatif supplémentaire : on lui demande de s'assurer
 * dans les plus brefs délais, et on accepte son adhésion sous réserve qu'il s'assure
 * dans les 3 mois. Du coup on pourra dire qu'on lui avait demandé de s'assurer. »
 *
 * LE BLOC EST DANS L'E-MAIL, LE DÉTAIL EST DERRIÈRE LE LIEN. L'éditeur l'a dit lui-même :
 * « c'est écrit dans tout un long texte qu'il va pas lire ». L'e-mail porte donc les deux
 * phrases qui comptent — souscrivez sans tarder, votre adhésion tient si l'attestation
 * arrive dans les trois mois — et le document complet s'ouvre d'un lien, à son adresse
 * publique, lisible sur n'importe quel téléphone sans l'application.
 *
 * ET IL NE PARAÎT QUE LÀ OÙ IL EST VRAI : un intervenant qui a joint son attestation
 * reçoit exactement l'e-mail d'avant, au pixel près. */
function approvedArtisanHtml(name, sansAssurance, attenteTxt) {
  const app = APP_URL.replace(/\/$/, '');
  // Accent sarcelle (teal) : même code couleur que l'e-mail de bienvenue intervenant.
  const { c1, c2, btn, dot } = mailPalette(true);
  const hi = name ? escHtmlS(name) : 'Bonjour';
  // Bloc « dernière étape » Mollie : mis en avant sur fond sarcelle très doux.
  const mollieBlock =
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#EAF6F3;border:1px solid #cfece7;border-radius:14px;margin-top:6px">' +
      '<tr><td style="padding:16px 18px">' +
        '<span style="display:inline-block;font-size:11px;font-weight:800;letter-spacing:.04em;color:#ffffff;background:' + c1 + ';border-radius:999px;padding:4px 11px">POUR ÊTRE PAYÉ</span>' +
        '<div style="font-size:16px;font-weight:800;color:#231E33;margin-top:11px">Activez vos paiements (Mollie)</div>' +
        '<div style="font-size:13.5px;color:#4a4556;line-height:1.55;margin-top:7px">Pour être réglé <b>automatiquement</b> après chaque prestation, vous devez ouvrir votre compte de paiement sécurisé chez <b>Mollie</b>, notre prestataire agréé. C\'est <b>une seule fois</b> et l\'application vous guide question par question (des réponses toutes prêtes à copier-coller).</div>' +
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:12px"><tr>' +
          '<td width="26" valign="top"><div style="font-size:15px;line-height:1.3">⏱️</div></td>' +
          '<td style="font-size:13px;color:#4a4556;line-height:1.5">La vérification de votre dossier par Mollie (identité, IBAN) peut prendre <b>jusqu\'à 48&nbsp;h</b>. Vous recevrez un e-mail dès qu\'elle est validée.</td>' +
        '</tr></table>' +
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:9px"><tr>' +
          '<td width="26" valign="top"><div style="font-size:15px;line-height:1.3">✅</div></td>' +
          '<td style="font-size:13px;color:#4a4556;line-height:1.5"><b>Vous pouvez accepter des missions sans attendre</b>&nbsp;: en attendant Mollie, votre gain est <b>mis de côté pour vous</b>. Une fois le compte ouvert, le gain net (commission déduite) vous est versé tout seul, sans virement à faire.</td>' +
        '</tr></table>' +
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:14px"><tr><td align="center">' +
          mailBouton(app + '/?open=missions', 'Activer mes paiements', true) +
        '</td></tr></table>' +
        '<div style="font-size:12px;color:#8a8494;line-height:1.5;margin-top:10px;text-align:center">Astuce&nbsp;: cette étape est plus simple depuis un <b>ordinateur</b>.</div>' +
      '</td></tr>' +
    '</table>';
  /* LES NOTIFICATIONS, ET ELLES PASSENT AVANT MOLLIE.

     Demandé par l'éditeur le 02/11/2026, et l'ordre n'est pas un goût : depuis le
     09/10/2026 accepter une mission n'exige plus Mollie, donc les demandes arrivent
     DÈS CET E-MAIL. Une demande part à tous les prestataires du métier en même temps et
     le premier qui répond la prend : sans notification, il l'apprend trop tard. Mollie,
     lui, ne compte qu'au premier versement — après une prestation faite, donc des jours
     plus tard. Ce qui est urgent passe devant.

     L'ARGUMENT EST CELUI QUE L'APPLICATION EMPLOIE DÉJÀ (« Ne manquez aucune mission,
     c'est ainsi que les clients vous atteignent ») et le bouton mène à la porte qui
     existe, `?open=alerts` : elle ouvre le Compte ET déplie la carte des alertes, pour
     qu'on n'arrive pas sur un écran de réglages à fouiller.

     ET LE CAS IPHONE EST DIT. `notifCTA` le relève : tant que Ti-Services n'est pas sur
     l'écran d'accueil, l'API de notification n'existe même pas — le bouton ne peut rien
     faire, et la personne croit avoir activé. C'est l'échec le plus silencieux de la
     chaîne, il se dit ici en une ligne. */
  const notifBlock =
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#FFF4EF;border:1px solid #f6dcd0;border-radius:14px;margin-top:14px">' +
      '<tr><td style="padding:16px 18px">' +
        '<span style="display:inline-block;font-size:11px;font-weight:800;letter-spacing:.04em;color:#B04A22;background:#FBD9CA;border-radius:999px;padding:4px 11px">À FAIRE MAINTENANT</span>' +
        '<div style="font-size:16px;font-weight:800;color:#231E33;margin-top:11px">Activez vos notifications</div>' +
        '<div style="font-size:13.5px;color:#4a4556;line-height:1.55;margin-top:7px">Une demande part à <b>tous les prestataires du métier en même temps</b>, et <b>le premier qui répond la prend</b>. Sans notification, vous l\'apprenez trop tard. C\'est ainsi que les clients vous atteignent.</div>' +
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:12px"><tr>' +
          '<td width="26" valign="top"><div style="font-size:15px;line-height:1.3">📲</div></td>' +
          '<td style="font-size:13px;color:#4a4556;line-height:1.5"><b>Sur iPhone</b>, ajoutez d\'abord Ti-Services à votre écran d\'accueil (bouton <b>Partager</b> → «&nbsp;Sur l\'écran d\'accueil&nbsp;»), puis rouvrez l\'application&nbsp;: sans cela, l\'iPhone n\'autorise aucune notification.</td>' +
        '</tr></table>' +
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:14px"><tr><td align="center">' +
          mailBouton(app + '/?open=alerts', 'Activer mes notifications', true) +
        '</td></tr></table>' +
      '</td></tr>' +
    '</table>';
  /* CE QUI L'ATTEND DÉJÀ, s'il y a quelque chose. Le fil des missions n'a pas de borne
     de date : les demandes écrites avant son inscription y sont, mais aucune alerte
     n'est partie pour elles — elles ont été créées avant qu'il existe. Un bloc vide
     ne s'imprime pas : « 0 demande vous attend » découragerait au premier jour. */
  const attenteBlock = !attenteTxt ? '' :
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#FDEEEA;border:1px solid #F6CFC4;border-radius:14px;margin-top:14px">' +
      '<tr><td style="padding:16px 18px">' +
        '<div style="font-size:16px;font-weight:800;color:#231E33">' + escHtmlS(attenteTxt) + '</div>' +
        '<div style="font-size:13.5px;color:#4a4556;line-height:1.55;margin-top:7px">Des clients cherchent déjà quelqu\'un dans vos métiers. Ouvrez vos missions&nbsp;: <b>premier arrivé, premier servi</b>.</div>' +
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:12px"><tr><td align="center">' +
          mailBouton(app + '/?open=missions', 'Voir les demandes', true) +
        '</td></tr></table>' +
      '</td></tr>' +
    '</table>';
  // Réserve d'assurance : bord ambre, ton sobre — ce n'est ni une alerte ni une
  // félicitation, c'est une CONDITION. Le délai est DANS la phrase, pas en note de bas.
  const assuranceBlock = !sansAssurance ? '' :
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#FFF8EC;border:1px solid #F0DFC0;border-radius:14px;margin-top:14px">' +
      '<tr><td style="padding:16px 18px">' +
        '<span style="display:inline-block;font-size:11px;font-weight:800;letter-spacing:.04em;color:#8A5B0B;background:#F6E3BE;border-radius:999px;padding:4px 11px">SOUS RÉSERVE</span>' +
        '<div style="font-size:16px;font-weight:800;color:#231E33;margin-top:11px">Votre assurance responsabilité civile</div>' +
        '<div style="font-size:13.5px;color:#4a4556;line-height:1.55;margin-top:7px">Vous nous avez indiqué <b>ne pas disposer</b> d\'une assurance de responsabilité civile professionnelle. Nous vous demandons d\'en souscrire une <b>dans les plus brefs délais</b>.</div>' +
        '<div style="font-size:13.5px;color:#4a4556;line-height:1.55;margin-top:9px">Votre adhésion est acceptée <b>sous réserve</b> que vous nous transmettiez votre attestation <b>dans les trois mois</b> suivant votre inscription. Déposez-la dans l\'application, rubrique <b>&laquo;&nbsp;Mes documents&nbsp;&raquo;</b>, dès que vous l\'avez.</div>' +
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:13px"><tr><td align="center">' +
          mailBouton(app + '/?legal=assurance', 'Lire les conditions de cette réserve', true, true) +
        '</td></tr></table>' +
      '</td></tr>' +
    '</table>';
  return '' +
  '<div style="margin:0;padding:0;background:#FBF7F4;font-family:-apple-system,\'Segoe UI\',Roboto,Helvetica,Arial,sans-serif;color:#231E33">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#FBF7F4;padding:24px 12px">' +
      '<tr><td align="center">' +
        '<table role="presentation" width="520" cellpadding="0" cellspacing="0" style="max-width:520px;width:100%;background:#ffffff;border-radius:18px;overflow:hidden">' +
          '<tr><td style="height:6px;background:linear-gradient(90deg,' + c1 + ',' + c2 + ')"></td></tr>' +
          '<tr><td align="center" style="padding:26px 30px 4px">' +
            '<img src="cid:tilogo" width="60" height="60" alt="Ti-Services" style="display:block;border-radius:16px;margin:0 auto 10px">' +
            '<div style="font-size:24px;font-weight:800;letter-spacing:-.02em"><span style="color:' + c1 + '">Ti</span><span style="color:#231E33">-Services</span></div>' +
            '<div style="font-size:12px;color:#8a8494;margin-top:2px">Services à la demande · Saint-Barthélemy</div>' +
          '</td></tr>' +
          '<tr><td style="padding:14px 30px 0">' +
            '<h1 style="font-size:22px;margin:8px 0 0;color:#231E33">Votre inscription est validée&nbsp;🎉</h1>' +
            '<p style="font-size:15px;line-height:1.6;color:#4a4556;margin:12px 0 0">Bonjour ' + hi + ',</p>' +
            '<p style="font-size:15px;line-height:1.6;color:#4a4556;margin:10px 0 0">Bonne nouvelle&nbsp;: votre profil <b>intervenant</b> sur Ti-Services vient d\'être <b>validé</b> par notre équipe. Bienvenue à bord&nbsp;!</p>' +
            /* LA PHRASE DISAIT « il reste une dernière étape avant de recevoir vos
               premières missions », et elle était fausse DEUX FOIS depuis le
               09/10/2026 : les demandes arrivent déjà, et il y a deux choses à
               régler, pas une. Le bloc « des demandes vous attendent » juste en
               dessous la contredisait d'ailleurs en proposant « Voir les demandes ». */
            '<p style="font-size:15px;line-height:1.6;color:#4a4556;margin:10px 0 0">Les demandes de vos métiers vous sont <b>déjà adressées</b>. Deux choses à régler pour n\'en manquer aucune, et pour être payé.</p>' +
          '</td></tr>' +
          '<tr><td style="padding:18px 30px 4px">' + attenteBlock + notifBlock + mollieBlock + assuranceBlock + '</td></tr>' +
          mailPied('À très vite,') +
        '</table>' +
      '</td></tr>' +
    '</table>' +
  '</div>';
}

/* ============================================================================
 * E-MAIL « MOT DE PASSE OUBLIÉ » — soigné, aux couleurs Ti-Services, envoyé
 * depuis contact@ti-services.fr (au lieu de l'e-mail générique Firebase).
 * Trilingue (fr/en/pt). Le lien de réinitialisation est généré côté serveur
 * par l'Admin SDK ; on ne révèle jamais si l'adresse est inscrite.
 * ========================================================================== */
function resetPasswordEmail(link, lang, pro) {
  const L = {
    fr: {
      subject: 'Réinitialisation de votre mot de passe Ti-Services',
      h1: 'Mot de passe oublié ?',
      intro: 'Pas d\'inquiétude. Cliquez sur le bouton ci-dessous pour choisir un nouveau mot de passe et retrouver votre compte Ti-Services.',
      btn: 'Réinitialiser mon mot de passe',
      alt: 'Le bouton ne fonctionne pas ? Copiez-collez ce lien dans votre navigateur :',
      note: 'Ce lien est valable une heure et ne peut servir qu\'une seule fois. Si vous n\'êtes pas à l\'origine de cette demande, ignorez simplement cet e-mail, votre mot de passe reste inchangé.',
      signoff: 'À très vite,',
    },
    en: {
      subject: 'Reset your Ti-Services password',
      h1: 'Forgot your password?',
      intro: 'No worries. Click the button below to choose a new password and get back into your Ti-Services account.',
      btn: 'Reset my password',
      alt: 'Button not working? Copy and paste this link into your browser:',
      note: 'This link is valid for one hour and can only be used once. If you didn\'t request this, just ignore this email, your password stays unchanged.',
      signoff: 'See you soon,',
    },
    pt: {
      subject: 'Redefinir a sua palavra-passe Ti-Services',
      h1: 'Esqueceu-se da palavra-passe?',
      intro: 'Sem problema. Clique no botão abaixo para escolher uma nova palavra-passe e voltar a aceder à sua conta Ti-Services.',
      btn: 'Redefinir a minha palavra-passe',
      alt: 'O botão não funciona? Copie e cole esta ligação no seu navegador:',
      note: 'Esta ligação é válida durante uma hora e só pode ser usada uma vez. Se não fez este pedido, ignore este e-mail, a sua palavra-passe permanece inalterada.',
      signoff: 'Até breve,',
    },
  };
  const t = L[lang] || L.fr;
  const { c1, c2, btn } = mailPalette(pro);
  const safe = escHtmlS(link);
  const html = '' +
  '<div style="margin:0;padding:0;background:#FBF7F4;font-family:-apple-system,\'Segoe UI\',Roboto,Helvetica,Arial,sans-serif;color:#231E33">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#FBF7F4;padding:24px 12px">' +
      '<tr><td align="center">' +
        '<table role="presentation" width="520" cellpadding="0" cellspacing="0" style="max-width:520px;width:100%;background:#ffffff;border-radius:18px;overflow:hidden">' +
          '<tr><td style="height:6px;background:linear-gradient(90deg,' + c1 + ',' + c2 + ')"></td></tr>' +
          '<tr><td align="center" style="padding:26px 30px 4px">' +
            '<img src="cid:tilogo" width="60" height="60" alt="Ti-Services" style="display:block;border-radius:16px;margin:0 auto 10px">' +
            '<div style="font-size:24px;font-weight:800;letter-spacing:-.02em"><span style="color:' + c1 + '">Ti</span><span style="color:#231E33">-Services</span></div>' +
            '<div style="font-size:12px;color:#8a8494;margin-top:2px">Services à la demande · Saint-Barthélemy</div>' +
          '</td></tr>' +
          '<tr><td style="padding:14px 30px 0">' +
            '<h1 style="font-size:22px;margin:8px 0 0;color:#231E33">' + t.h1 + '</h1>' +
            '<p style="font-size:15px;line-height:1.6;color:#4a4556;margin:12px 0 0">' + t.intro + '</p>' +
          '</td></tr>' +
          '<tr><td align="center" style="padding:22px 30px 6px">' +
            mailBouton(safe, t.btn, pro) +
          '</td></tr>' +
          '<tr><td style="padding:6px 30px 0"><div style="font-size:12px;color:#8a8494;line-height:1.5">' + t.alt + '<br><a href="' + safe + '" style="color:' + c1 + ';word-break:break-all">' + safe + '</a></div></td></tr>' +
          '<tr><td style="padding:16px 30px 4px"><div style="font-size:13px;color:#6b6577;line-height:1.6;background:#FBF7F4;border:1px solid #efeae4;border-radius:12px;padding:12px 14px">' + t.note + '</div></td></tr>' +
          mailPied(t.signoff) +
        '</table>' +
      '</td></tr>' +
    '</table>' +
  '</div>';
  return { subject: t.subject, html };
}

// Envoi de l'e-mail « mot de passe oublié » soigné (SMTP Ti-Services). Appelé sans
// authentification (l'utilisateur est déconnecté). On ne révèle jamais si l'adresse
// est inscrite, et on limite à un envoi par minute et par adresse (anti-abus).
exports.sendResetEmail = onCall({secrets: [SMTP_PASS]}, async (request) => {
  const email = String((request.data && request.data.email) || '').trim().toLowerCase();
  const lang0 = String((request.data && request.data.lang) || 'fr');
  const lang = (lang0 === 'en' || lang0 === 'pt') ? lang0 : 'fr';
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    throw new HttpsError('invalid-argument', 'Adresse e-mail invalide.');
  }
  const db = getFirestore();
  // Anti-abus : au plus un e-mail par minute et par adresse.
  try {
    const id = email.replace(/[^a-z0-9._+-]/g, '_').slice(0, 120);
    const ref = db.collection('pwResetThrottle').doc(id);
    const snap = await ref.get();
    const last = snap.exists && snap.data() && snap.data().last;
    if (last && (Date.now() - last) < 60000) return { sent: true };
    await ref.set({ last: Date.now() }, { merge: true });
  } catch (_) {}
  // Génère le lien de réinitialisation (Admin SDK). Compte inexistant → on reste muet.
  let link;
  try {
    link = await getAuth().generatePasswordResetLink(email);
  } catch (e) {
    if (e && e.code === 'auth/user-not-found') return { sent: true };
    console.warn('sendResetEmail generateLink', e && e.code);
    throw new HttpsError('internal', 'Envoi impossible, réessayez.');
  }
  const attachments = [];
  try {
    const logo = require('fs').readFileSync(require('path').join(__dirname, 'mail-logo.png'));
    attachments.push({ filename: 'ti-services.png', content: logo, cid: 'tilogo' });
  } catch (_) {}
  // Un mot de passe se réinitialise des deux côtés : c'est le destinataire qui dit
  // la couleur, comme pour tous les autres envois.
  const pro = await _destinataireEstPro(db, email);
  const { subject, html } = resetPasswordEmail(link, lang, pro);
  try {
    await sendMail(db, email, { subject, html, attachments, pro });
    console.log('E-mail de réinitialisation → ' + email);
  } catch (e) { console.warn('sendResetEmail send', e); }
  return { sent: true };
});

// Envoi de l'e-mail d'invitation artisan — RÉSERVÉ à l'admin (console). L'e-mail part
// via le SMTP, avec le logo intégré (cid).
exports.sendArtisanInvite = onCall({secrets: [SMTP_PASS]}, async (request) => {
  const who = (request.auth && request.auth.token && request.auth.token.email) || '';
  if (!who || who.toLowerCase() !== ADMIN_EMAIL.toLowerCase()) {
    throw new HttpsError('permission-denied', 'Réservé à l\'administrateur.');
  }
  const to = String((request.data && request.data.email) || '').trim();
  const name = String((request.data && request.data.name) || '').trim().slice(0, 60);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) {
    throw new HttpsError('invalid-argument', 'Adresse e-mail invalide.');
  }
  const attachments = [];
  try {
    const logo = require('fs').readFileSync(require('path').join(__dirname, 'mail-logo.png'));
    attachments.push({ filename: 'ti-services.png', content: logo, cid: 'tilogo' });
  } catch (_) {}
  const message = String((request.data && request.data.message) || '').trim().slice(0, 1200);
  const ok = await sendMail(getFirestore(), to, {
    subject: 'Rejoignez Ti-Services, les clients de Saint-Barth vous cherchent',
    html: inviteArtisanHtml(name, message),
    attachments,
    // Aucune fiche `artisans` ne porte encore cette adresse : la lecture ne le
    // trouverait pas. On le DIT, c'est le seul cas où l'appelant en sait plus.
    pro: true,
  });
  if (!ok) throw new HttpsError('internal', 'L\'envoi a échoué, réessayez.');
  return { sent: true };
});

/* ============================================================================
 * RÉCUPÉRATION D'UN COMPTE SUPPRIMÉ — PITR (lecture à un instant donné).
 *
 * Firestore garde un historique des versions (1 h par défaut, 7 jours une fois la
 * « récupération à un instant donné » activée dans la console Google Cloud). Cette
 * fonction relit, À LA DATE DEMANDÉE, la fiche users + artisans + concierges d'un
 * compte (retrouvé par e-mail), puis la réécrit — sur le compte d'origine, ou sur le
 * NOUVEAU compte si la personne s'est réinscrite (l'authentification supprimée ne se
 * restaure pas : seule la base revient). Lecture CIBLÉE : personne d'autre ne bouge.
 *
 * REST + readTime plutôt que le SDK : c'est l'API documentée de PITR, et elle dit
 * clairement pourquoi elle refuse (fenêtre dépassée, PITR non activé…).
 * ========================================================================== */
async function pitToken() {
  const {GoogleAuth} = require('google-auth-library');
  const auth = new GoogleAuth({scopes: ['https://www.googleapis.com/auth/datastore']});
  return await auth.getAccessToken();
}
// Valeur REST Firestore -> valeur JS/SDK (récursif). Les horodatages redeviennent des
// Timestamps (sinon ils reviendraient en chaînes et cassaient les .toMillis() de l'app).
function pitVal(v) {
  const {Timestamp} = require('firebase-admin/firestore');
  if (v == null || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('nullValue' in v) return null;
  if ('timestampValue' in v) return Timestamp.fromDate(new Date(v.timestampValue));
  if ('mapValue' in v) { const o = {}; const f = (v.mapValue && v.mapValue.fields) || {}; for (const k of Object.keys(f)) o[k] = pitVal(f[k]); return o; }
  if ('arrayValue' in v) return ((v.arrayValue && v.arrayValue.values) || []).map(pitVal);
  return null;   // bytes/référence/géopoint : inutilisés dans nos fiches
}
function pitFields(doc) { const o = {}; const f = (doc && doc.fields) || {}; for (const k of Object.keys(f)) o[k] = pitVal(f[k]); return o; }
/* CHERCHER QUELQU'UN DANS LA BASE D'IL Y A QUELQUES HEURES (12/10/2026).
   « Il était là ce matin » — et ce matin est encore LISIBLE : Firestore garde l'état de
   la base pendant sept jours. L'outil de récupération existait déjà, mais il exigeait une
   ADRESSE E-MAIL, cherchée par égalité stricte. Quand quelqu'un disparaît on se souvient
   d'un NOM, et c'est précisément quand on ne sait plus rien qu'on vient chercher.

   ON REGARDE AVANT DE RÉÉCRIRE. Cette fonction ne touche à RIEN : elle lit la base à une
   heure donnée et rend les candidats. C'est l'éditeur qui reconnaît la personne, puis qui
   décide de la restaurer — restaurer quelqu'un qu'on n'a pas identifié reviendrait à
   réécrire des fiches au hasard. */
exports.adminFindAtTime = onCall({timeoutSeconds: 120}, async (request) => {
  const who = (request.auth && request.auth.token && request.auth.token.email) || '';
  if (!who || who.toLowerCase() !== ADMIN_EMAIL.toLowerCase()) {
    throw new HttpsError('permission-denied', 'Réservé à l\'administrateur.');
  }
  const q = String((request.data && request.data.q) || '').trim().slice(0, 120);
  const atISO = String((request.data && request.data.at) || '').trim();
  if (q.length < 2) throw new HttpsError('invalid-argument', 'Donnez au moins deux caractères à chercher.');
  const at = new Date(atISO);
  if (isNaN(at.getTime())) throw new HttpsError('invalid-argument', 'Date/heure invalide.');
  if (at.getTime() >= Date.now()) throw new HttpsError('invalid-argument', 'La date doit être dans le passé (au moment où le compte existait encore).');
  if (Date.now() - at.getTime() > 7 * 86400000) throw new HttpsError('invalid-argument', 'Au-delà de 7 jours : hors fenêtre de lecture Firestore.');

  const projet = process.env.GCLOUD_PROJECT || 't-service-prod';
  const base = 'https://firestore.googleapis.com/v1/projects/' + projet + '/databases/(default)';
  const readTime = at.toISOString();
  const tok = await pitToken();
  const lire = async (collection) => {
    const res = await fetch(base + '/documents:runQuery', {
      method: 'POST',
      headers: {'Authorization': 'Bearer ' + tok, 'Content-Type': 'application/json'},
      body: JSON.stringify({structuredQuery: {from: [{collectionId: collection}], limit: 3000}, readTime}),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const msg = (data && data.error && data.error.message) || ('HTTP ' + res.status);
      throw new HttpsError('failed-precondition', 'Firestore refuse la lecture à cette date : ' + String(msg).slice(0, 300)
        + ', si la récupération 7 jours n\'est pas activée sur le projet, seule la dernière heure est lisible.');
    }
    return (Array.isArray(data) ? data : []).filter((x) => x.document && x.document.name)
      .map((x) => Object.assign({uid: x.document.name.split('/').pop()}, pitFields(x.document)));
  };
  const [us, arts] = await Promise.all([lire('users'), lire('artisans')]);
  // On filtre AVANT de réunir : une personne doit être trouvée par ce que porte l'une OU
  // l'autre de ses fiches (le nom commercial est souvent sur la seule fiche artisan).
  const fu = PASSE.filtrerCandidats(us, q, 200);
  const fa = PASSE.filtrerCandidats(arts, q, 200);
  const uids = {};
  fu.candidats.concat(fa.candidats).forEach((l) => { uids[l.uid] = 1; });
  const tous = PASSE.reunirParUid(us.filter((l) => uids[l.uid]), arts.filter((l) => uids[l.uid]));
  console.log('adminFindAtTime « ' + q + ' » à ' + readTime + ' : ' + tous.length + ' candidat(s) sur '
    + us.length + ' compte(s) et ' + arts.length + ' fiche(s) prestataire');
  return {
    readTime, candidats: tous.slice(0, PASSE.CANDIDATS_MAX),
    total: tous.length, tronque: tous.length > PASSE.CANDIDATS_MAX,
    lus: {users: us.length, artisans: arts.length},
  };
});

/* LIRE UNE CONVERSATION TELLE QU'ELLE ÉTAIT, SANS RIEN RESSUSCITER (13/10/2026).
   « Mais si c'est elle qui a volontairement supprimé son compte, elle va avoir de nouveau
   un compte actif ? » Non — l'accès n'est pas recréé — mais la FICHE, elle, redevient
   vivante pour tout le reste : la console la montre comme un compte actif, et un
   prestataire validé restauré retourne dans le vivier, où le serveur lui ENVOIE un e-mail
   à chaque nouvelle demande de son métier (ses jetons de notification étant supprimés, il
   tombe dans le repli courriel). Quelqu'un qui a demandé à partir serait donc sollicité de
   nouveau, sans pouvoir ni répondre ni se désinscrire une seconde fois.

   OR CE QU'ON VIENT CHERCHER, C'EST UNE PREUVE, PAS UN COMPTE. Cette fonction lit la
   conversation à l'instant demandé et la rend. Elle n'écrit RIEN, nulle part : aucune
   donnée personnelle ne revient en base, aucun e-mail ne part, et l'effacement que la
   personne a demandé n'est pas défait. C'est la réponse à « je n'ai plus le moyen de
   prouver ce qu'elle m'a dit » qui ne coûte rien à personne.

   ON NE LIT QU'UN COMPTE À LA FOIS, désigné par son identifiant : la recherche rend les
   candidats sans leurs messages, et c'est un second geste, explicite, qui ouvre celui
   qu'on veut. Verser toutes les conversations du parc dans une liste de résultats serait
   les étaler sans que personne l'ait demandé. */
exports.adminSupportAtTime = onCall({timeoutSeconds: 120}, async (request) => {
  const who = (request.auth && request.auth.token && request.auth.token.email) || '';
  if (!who || who.toLowerCase() !== ADMIN_EMAIL.toLowerCase()) {
    throw new HttpsError('permission-denied', 'Réservé à l\'administrateur.');
  }
  const uid = String((request.data && request.data.uid) || '').trim().slice(0, 128);
  const atISO = String((request.data && request.data.at) || '').trim();
  if (!uid) throw new HttpsError('invalid-argument', 'Compte à lire manquant.');
  const at = new Date(atISO);
  if (isNaN(at.getTime())) throw new HttpsError('invalid-argument', 'Date/heure invalide.');
  if (at.getTime() >= Date.now()) throw new HttpsError('invalid-argument', 'La date doit être dans le passé.');
  if (Date.now() - at.getTime() > 7 * 86400000) throw new HttpsError('invalid-argument', 'Au-delà de 7 jours : hors fenêtre de lecture Firestore.');

  const projet = process.env.GCLOUD_PROJECT || 't-service-prod';
  const base = 'https://firestore.googleapis.com/v1/projects/' + projet + '/databases/(default)';
  const readTime = at.toISOString();
  const tok = await pitToken();
  const res = await fetch(base + '/documents:batchGet', {
    method: 'POST',
    headers: {'Authorization': 'Bearer ' + tok, 'Content-Type': 'application/json'},
    body: JSON.stringify({documents: [base.replace('https://firestore.googleapis.com/v1/', '') + '/documents/users/' + uid], readTime}),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = (data && data.error && data.error.message) || ('HTTP ' + res.status);
    throw new HttpsError('failed-precondition', 'Firestore refuse la lecture à cette date : ' + String(msg).slice(0, 300)
      + ', si la récupération 7 jours n\'est pas activée sur le projet, seule la dernière heure est lisible.');
  }
  const trouve = (Array.isArray(data) ? data : []).find((r) => r.found && r.found.name);
  if (!trouve) throw new HttpsError('not-found', 'Ce compte n\'existait pas à cette date.');
  const u = pitFields(trouve.found);
  // Mêmes bornes que l'archive : ce qui sort d'ici part à l'écran, et vient d'un compte.
  const f = ARCH.fusionMessages([], Array.isArray(u.support) ? u.support : [], ARCHIVE_MSG_MAX);
  console.log('adminSupportAtTime ' + uid + ' à ' + readTime + ' : ' + f.liste.length + ' message(s), aucune écriture');
  return {
    uid, readTime,
    nom: String(u.name || '').slice(0, 80),
    email: String(u.email || '').slice(0, 200),
    role: String(u.role || 'client').slice(0, 20),
    support: f.liste, nTotal: f.total, tronque: f.tronque,
  };
});

/* TROUVER L'HEURE À LA PLACE DE L'ÉDITEUR (13/10/2026).
   La lecture à une date marche — c'est prouvé, Firestore a servi l'état de la veille,
   donc la fenêtre de sept jours est bien ouverte sur ce projet. Ce qui manquait était
   l'HEURE : à 11 h 54 la conversation était déjà vide, et tâtonner coûte une lecture par
   essai pour une minute qui peut être n'importe où dans sept jours.

   ON SONDE, PUIS ON ENCADRE : une douzaine de points donnent la forme, une dichotomie
   resserre le passage jusqu'à la minute. Le nombre de lectures est PLAFONNÉ (`LECTURES_MAX`)
   — une boucle qui interroge un service distant sans borne finit par coûter cher et par
   expirer au milieu, sans rien rendre.

   ELLE N'ÉCRIT RIEN, comme la lecture : on cherche une preuve, pas un compte. */
exports.adminQuandDisparu = onCall({timeoutSeconds: 300}, async (request) => {
  const who = (request.auth && request.auth.token && request.auth.token.email) || '';
  if (!who || who.toLowerCase() !== ADMIN_EMAIL.toLowerCase()) {
    throw new HttpsError('permission-denied', 'Réservé à l\'administrateur.');
  }
  const uid = String((request.data && request.data.uid) || '').trim().slice(0, 128);
  if (!uid) throw new HttpsError('invalid-argument', 'Compte à suivre manquant.');

  const projet = process.env.GCLOUD_PROJECT || 't-service-prod';
  const base = 'https://firestore.googleapis.com/v1/projects/' + projet + '/databases/(default)';
  const chemin = base.replace('https://firestore.googleapis.com/v1/', '') + '/documents/users/' + uid;
  const tok = await pitToken();
  let lectures = 0;
  // Combien de messages à cet instant. `-1` = le compte n'existait pas encore / plus :
  // ça ne se confond pas avec « zéro message », et l'écran le dit.
  const compter = async (t) => {
    if (lectures >= QUAND.LECTURES_MAX) return null;
    lectures++;
    const res = await fetch(base + '/documents:batchGet', {
      method: 'POST',
      headers: {'Authorization': 'Bearer ' + tok, 'Content-Type': 'application/json'},
      body: JSON.stringify({documents: [chemin], readTime: new Date(t).toISOString()}),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const msg = (data && data.error && data.error.message) || ('HTTP ' + res.status);
      throw new HttpsError('failed-precondition', 'Firestore refuse la lecture à cette date : ' + String(msg).slice(0, 300)
        + ', si la récupération 7 jours n\'est pas activée sur le projet, seule la dernière heure est lisible.');
    }
    const trouve = (Array.isArray(data) ? data : []).find((r) => r.found && r.found.name);
    if (!trouve) return {at: t, n: 0, absent: true};
    const u = pitFields(trouve.found);
    return {at: t, n: Array.isArray(u.support) ? u.support.length : 0};
  };

  // La fenêtre s'arrête une minute avant maintenant : `readTime` doit être dans le passé.
  const fin = Date.now() - 60 * 1000;
  const debut = Date.now() - 7 * 86400000 + 5 * 60 * 1000;
  const sondes = [];
  for (const t of QUAND.grilleSondes(debut, fin, QUAND.SONDES)) {
    const r = await compter(t);
    if (r) sondes.push(r);
  }
  let cadre = QUAND.encadrer(sondes);
  for (let i = 0; i < QUAND.BISSECTIONS_MAX && cadre; i++) {
    const t = QUAND.prochaineBissection(cadre.avant, cadre.apres, QUAND.PRECISION_MS);
    if (t == null) break;
    const r = await compter(t);
    if (!r) break;
    sondes.push(r);
    cadre = QUAND.encadrer(sondes);
  }
  const v = QUAND.verdict(sondes, cadre);
  console.log('adminQuandDisparu ' + uid + ' : ' + v.etat + ', ' + lectures + ' lecture(s), aucune écriture');
  return Object.assign({uid, lectures}, v);
});

exports.adminRestoreAccount = onCall({timeoutSeconds: 120}, async (request) => {
  const who = (request.auth && request.auth.token && request.auth.token.email) || '';
  if (!who || who.toLowerCase() !== ADMIN_EMAIL.toLowerCase()) {
    throw new HttpsError('permission-denied', 'Réservé à l\'administrateur.');
  }
  const email = String((request.data && request.data.email) || '').trim().toLowerCase().slice(0, 200);
  const atISO = String((request.data && request.data.at) || '').trim();
  const targetUid = String((request.data && request.data.targetUid) || '').trim().slice(0, 128);
  /* ON PEUT DÉSORMAIS DÉSIGNER LE COMPTE PAR SON IDENTIFIANT. C'est ce que rend
     `adminFindAtTime` : on cherche par le NOM dont on se souvient, on reconnaît la
     personne, puis on restaure CELLE-LÀ. Exiger une adresse e-mail obligeait à connaître
     déjà ce qu'on venait chercher. */
  const srcUid = String((request.data && request.data.uid) || '').trim().slice(0, 128);
  if (!srcUid && !/.+@.+\..+/.test(email)) throw new HttpsError('invalid-argument', 'E-mail ou identifiant du compte à récupérer manquant.');
  const at = new Date(atISO);
  if (isNaN(at.getTime())) throw new HttpsError('invalid-argument', 'Date/heure invalide.');
  if (at.getTime() >= Date.now()) throw new HttpsError('invalid-argument', 'La date doit être dans le passé (au moment où le compte existait encore).');
  if (Date.now() - at.getTime() > 7 * 86400000) throw new HttpsError('invalid-argument', 'Au-delà de 7 jours : hors fenêtre de récupération Firestore.');

  const projet = process.env.GCLOUD_PROJECT || 't-service-prod';
  const base = 'https://firestore.googleapis.com/v1/projects/' + projet + '/databases/(default)';
  const readTime = at.toISOString();
  const tok = await pitToken();
  const appel = async (chemin, corps) => {
    const res = await fetch(base + chemin, {
      method: 'POST',
      headers: {'Authorization': 'Bearer ' + tok, 'Content-Type': 'application/json'},
      body: JSON.stringify(corps),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const msg = (data && data.error && data.error.message) || ('HTTP ' + res.status);
      // FAILED_PRECONDITION = readTime hors fenêtre (PITR non activé => 1 h seulement).
      throw new HttpsError('failed-precondition', 'Firestore refuse la lecture à cette date : ' + String(msg).slice(0, 300)
        + ', si la récupération 7 jours n\'est pas activée sur le projet, seule la dernière heure est lisible.');
    }
    return data;
  };

  // 1) Retrouver le compte tel qu'il était à cette date : par son identifiant s'il est
  //    connu (il vient de la recherche dans le passé), sinon par son e-mail.
  const chemin = base.replace('https://firestore.googleapis.com/v1/', '');
  let oldUid = '';
  let usersDoc = null;
  if (srcUid) {
    const bgU = await appel('/documents:batchGet', {documents: [chemin + '/documents/users/' + srcUid], readTime});
    const trouve = (Array.isArray(bgU) ? bgU : []).find((r) => r.found && r.found.name);
    if (!trouve) throw new HttpsError('not-found', 'Aucun compte « ' + srcUid + ' » à cette date. Essayez une date où le compte existait encore (avant la suppression).');
    oldUid = srcUid;
    usersDoc = pitFields(trouve.found);
  } else {
    const q = await appel('/documents:runQuery', {
      structuredQuery: {from: [{collectionId: 'users'}], where: {fieldFilter: {field: {fieldPath: 'email'}, op: 'EQUAL', value: {stringValue: email}}}, limit: 5},
      readTime,
    });
    const ligne = (Array.isArray(q) ? q : []).find((x) => x.document && x.document.name);
    if (!ligne) throw new HttpsError('not-found', 'Aucun compte « ' + email + ' » à cette date. Essayez une date où le compte existait encore (avant la suppression), ou cherchez-le par son nom.');
    oldUid = ligne.document.name.split('/').pop();
    usersDoc = pitFields(ligne.document);
  }

  // 2) Relire les fiches artisan / conciergerie du même compte, à la même date.
  const bg = await appel('/documents:batchGet', {
    documents: [base.replace('https://firestore.googleapis.com/v1/', '') + '/documents/artisans/' + oldUid,
      base.replace('https://firestore.googleapis.com/v1/', '') + '/documents/concierges/' + oldUid],
    readTime,
  });
  let artDoc = null; let concDoc = null;
  for (const r of (Array.isArray(bg) ? bg : [])) {
    if (r.found && r.found.name) {
      if (r.found.name.indexOf('/artisans/') >= 0) artDoc = pitFields(r.found);
      if (r.found.name.indexOf('/concierges/') >= 0) concDoc = pitFields(r.found);
    }
  }

  // 3) Réécrire — sur le nouveau compte si fourni (réinscription), sinon sur l'ancien.
  const cible = targetUid || oldUid;
  const db = getFirestore();
  // Jetons push d'époque écartés (appareils re-enregistrés par le nouveau compte) ;
  // l'e-mail reste celui du compte CIBLE s'il existe déjà (réinscription).
  delete usersDoc.pushTokens;
  if (targetUid && targetUid !== oldUid) delete usersDoc.email;
  const marque = {restoredFromPIT: readTime, restoredFromUid: oldUid, restoredAt: FieldValue.serverTimestamp()};
  const restaure = [];
  await db.collection('users').doc(cible).set(Object.assign({}, usersDoc, marque), {merge: true}); restaure.push('users');
  if (artDoc) { await db.collection('artisans').doc(cible).set(Object.assign({}, artDoc, marque), {merge: true}); restaure.push('artisans'); }
  if (concDoc) { await db.collection('concierges').doc(cible).set(Object.assign({}, concDoc, marque), {merge: true}); restaure.push('concierges'); }
  console.log('adminRestoreAccount : ' + (email || oldUid) + ' (' + oldUid + ') → ' + cible + ' [' + restaure.join(', ') + '] à ' + readTime);
  return {
    oldUid, wroteTo: cible, restored: restaure,
    warning: (cible === oldUid)
      ? 'Fiches restaurées sur le compte d\'origine. Son ACCÈS (e-mail/mot de passe) reste supprimé : si la personne se réinscrit, relancez la récupération en indiquant son nouvel identifiant pour tout raccrocher.'
      : 'Fiches raccrochées au nouveau compte. Les anciennes réservations et factures restent liées à l\'ancien identifiant au registre (la comptabilité ne se réécrit pas).',
  };
});

// Relance manuelle depuis la console admin : exactement le même e-mail que la relance
// automatique du lundi, envoyé tout de suite. C'est ce qu'on veut juste après avoir eu
// la personne au téléphone — le message est déjà écrit, il part avec la charte.
// L'envoi incrémente le compteur de relances : la tâche du lundi voit le garde-fou des
// 6 jours et ne double donc pas ce message.
exports.sendMollieRelance = onCall({secrets: [SMTP_PASS]}, async (request) => {
  const who = (request.auth && request.auth.token && request.auth.token.email) || '';
  if (!who || who.toLowerCase() !== ADMIN_EMAIL.toLowerCase()) {
    throw new HttpsError('permission-denied', 'Réservé à l\'administrateur.');
  }
  const uid = String((request.data && request.data.uid) || '').trim().slice(0, 128);
  if (!uid) throw new HttpsError('invalid-argument', 'Prestataire manquant.');
  const db = getFirestore();
  const ref = db.collection('artisans').doc(uid);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError('not-found', 'Fiche prestataire introuvable.');
  const a = snap.data() || {};
  // Ne jamais relancer quelqu'un qui a terminé : ce serait le message le plus décourageant.
  if (a.mollieStatus === 'active') return {sent: false, reason: 'active'};
  // Ni quelqu'un qui n'a plus rien à faire : Mollie l'autorise déjà à encaisser et son
  // dossier ne réclame aucune pièce — il attend simplement la validation. Le relancer
  // serait un reproche sans objet.
  if (a.mollieCanWork === true && a.mollieOnboardingStatus !== 'needs-data') {
    return {sent: false, reason: 'attente-mollie'};
  }
  let email = a.email || '';
  if (!email) {
    try { email = ((await db.collection('users').doc(uid).get()).data() || {}).email || ''; } catch (_) {}
  }
  if (!email) throw new HttpsError('failed-precondition', 'Aucune adresse e-mail connue pour ce prestataire.');
  const n = (Number(a.mollieRelances) || 0) + 1;
  const attachments = [];
  try {
    const logo = require('fs').readFileSync(require('path').join(__dirname, 'mail-logo.png'));
    attachments.push({filename: 'ti-services.png', content: logo, cid: 'tilogo'});
  } catch (_) {}
  const cas = (a.mollieCanWork === true && a.mollieOnboardingStatus === 'needs-data') ? 'piece' : 'paiements';
  const ok = await sendMail(db, email, {
    subject: cas === 'piece' ? 'Un document pour ouvrir tes virements' : 'Il te reste une étape pour recevoir des missions',
    html: mollieReminderHtml(String(a.name || '').trim(), n, cas),
    attachments,
  });
  if (!ok) throw new HttpsError('internal', 'L\'envoi a échoué, réessayez.');
  try { await ref.set({mollieRelances: n, mollieRelanceAt: Date.now()}, {merge: true}); } catch (_) {}
  return {sent: true, email: email, relances: n};
});

/**
 * releaseHoldOnDelete : rend au client la somme RÉSERVÉE quand sa demande disparaît.
 *
 * L'empreinte est posée à la commande, avant même qu'un prestataire voie la demande —
 * c'est ce qui garantit le paiement. Mais quand le client annulait (ou qu'une demande
 * était supprimée pour une autre raison), on effaçait la demande sans rien dire à
 * Mollie : la somme restait immobilisée sur sa carte jusqu'à expiration de
 * l'autorisation, plusieurs jours plus tard, sans explication. Sur un déménagement,
 * c'est plusieurs centaines d'euros bloqués pour rien.
 *
 * On se branche sur la SUPPRESSION plutôt que sur le bouton « Annuler » : tous les
 * chemins passent par là, présents et futurs, et il n'y a pas de course entre le
 * client qui efface et le serveur qui libère.
 *
 * Deux cas volontairement épargnés :
 *  - un paiement déjà capturé (prestation réglée) — il n'y a plus rien à libérer ;
 *  - une annulation tardive, qui ne supprime PAS la demande (le prestataire décide de
 *    l'indemnité) — l'empreinte doit rester en place pour pouvoir la prélever.
 */
/* RENDRE LES ARRHES. Libérer l'empreinte ne suffit plus : depuis qu'elles sont
 * réellement prélevées à l'acceptation, une annulation SANS FRAIS doit RENDRE l'argent,
 * pas seulement cesser de le réserver. Trois cas le demandent : l'annulation avant le
 * délai, le prestataire qui renonce à l'indemnité, et la demande qui expire.
 * On ne rembourse qu'une fois (`arrhesStatut` passe à « rendu »), et un échec ne reste
 * pas silencieux : l'argent du client est en jeu. */
async function rendreArrhes(db, reqId, r, motif) {
  const payId = (r && r.arrhesPaymentId) || '';
  const montant = round2(Number(r && r.arrhesAmount) || 0);
  if (!payId || !(montant > 0) || String(r.arrhesStatut || '') !== 'preleve') return false;
  if (!mollieApiConfigured()) return false;
  let ok = false;
  try {
    const res = await mollieApi('/payments/' + encodeURIComponent(payId) + '/refunds', 'POST',
      {amount: {currency: 'EUR', value: montant.toFixed(2)},
        description: ('Ti-Services · arrhes rendues · ' + (motif || '')).slice(0, 100)});
    ok = !!res.ok;
    if (!ok) console.warn('rendreArrhes refus Mollie reqId=' + reqId, res.status);
  } catch (e) { console.warn('rendreArrhes', reqId, e); }
  try {
    await db.collection('requests').doc(String(reqId))
      .update({arrhesStatut: ok ? 'rendu' : 'rendu-echec', arrhesRenduAt: Date.now()});
  } catch (_) {}
  if (!ok) {
    try {
      await sendMail(db, ADMIN_EMAIL, {
        subject: 'Arrhes NON rendues, à régulariser',
        html: '<p>Une annulation sans frais devait rendre les arrhes, et Mollie a refusé.</p>'
          + '<ul><li><b>Demande :</b> ' + escHtmlS(String(reqId)) + '</li>'
          + '<li><b>Montant :</b> ' + eurTxt(montant) + '</li>'
          + '<li><b>Paiement :</b> ' + escHtmlS(payId) + '</li></ul>'
          + '<p>À faire : rembourser à la main depuis Mollie.</p>',
      });
    } catch (_) {}
  } else {
    console.log('Arrhes rendues reqId=' + reqId + ' ' + montant + ' € (' + (motif || '') + ')');
  }
  return ok;
}
async function releaseMollieHold(db, reqId, r, contexte) {
  const id = r.molliePaymentId || '';
  if (!id || !mollieApiConfigured()) return;
  if (r.mollieCaptured) return;   // déjà débité : plus rien à rendre
  try {
    const p = await mollieApi('/payments/' + encodeURIComponent(id), 'GET');
    const st = (p.ok && p.data) ? (p.data.status || '') : '';
    if (['open', 'pending', 'authorized'].indexOf(st) < 0) return;   // rien de retenu
    if (p.data.isCancelable === false) {
      // Mollie refuse l'annulation : l'argent se libérera à l'expiration, mais on ne
      // laisse PAS ça passer en silence — l'admin doit pouvoir prévenir le client.
      console.warn('Empreinte non libérable reqId=' + reqId + ' ' + id + ' (' + st + ')');
      try {
        await sendMail(db, ADMIN_EMAIL, {
          subject: 'Empreinte à libérer à la main, ' + (contexte || 'demande annulée'),
          html: '<p>Une demande a été ' + escHtmlS(contexte || 'annulée') + ', mais Mollie refuse d\'annuler l\'autorisation : la somme reste réservée sur la carte du client jusqu\'à expiration.</p>'
            + '<ul><li><b>Demande :</b> ' + escHtmlS(reqId) + '</li>'
            + '<li><b>Paiement :</b> ' + escHtmlS(id) + ' (' + escHtmlS(st) + ')</li>'
            + '<li><b>Montant réservé :</b> ' + eurTxt(Number(r.molliePaymentAmount) || 0) + '</li></ul>'
            + '<p>À faire : annuler le paiement depuis le tableau de bord Mollie, et prévenir le client.</p>',
        });
      } catch (_) {}
      return;
    }
    const del = await mollieApi('/payments/' + encodeURIComponent(id), 'DELETE');
    console.log('Empreinte rendue reqId=' + reqId + ' ' + id + ' (' + st + '), ' + (del.ok ? 'ok' : 'échec'));
  } catch (e) { console.warn('releaseMollieHold', e); }
}
exports.releaseHoldOnDelete = onDocumentDeleted({document: 'requests/{reqId}', secrets: ['MOLLIE_ACCESS_TOKEN']}, async (event) => {
  const r = (event.data && typeof event.data.data === 'function' && event.data.data()) || {};
  await releaseMollieHold(getFirestore(), event.params.reqId, r, 'supprimée');
});

/**
 * settleCancellation : les ANNULATIONS et EXPIRATIONS, enfin traitées côté serveur.
 * Jusqu'ici, un statut « cancelled » ou « expired » ne déclenchait RIEN :
 *  - l'artisan assigné n'apprenait l'annulation qu'en rouvrant l'app ;
 *  - l'empreinte bancaire du client restait réservée jusqu'à expiration naturelle
 *    (seule la SUPPRESSION du document la libérait) ;
 *  - l'indemnité d'annulation tardive « appliquée » par l'artisan n'existait que dans
 *    ses statistiques locales : rien n'était réellement prélevé au client, rien n'était
 *    versé à l'artisan, rien n'entrait au registre.
 */
exports.settleCancellation = onDocumentUpdated({document: 'requests/{reqId}', secrets: ['MOLLIE_ACCESS_TOKEN', SMTP_PASS]}, async (event) => {
  const before = (event.data && event.data.before && event.data.before.data()) || {};
  const after = (event.data && event.data.after && event.data.after.data()) || {};
  const reqId = event.params.reqId;
  const db = getFirestore();
  const svc = (after.serviceName || after.service || 'prestation').toString().slice(0, 60);

  const notifieArtisan = async (titre, corps) => {
    const uid = after.providerUid || before.providerUid;
    if (!uid) return;
    const tokens = await userPushTokens(db, uid);
    await pushMulticast(tokens, titre, corps, '/?open=promissions',
      (tok) => db.collection('users').doc(uid).update({pushTokens: FieldValue.arrayRemove(tok)}), 'ti-annul-' + reqId);
    try {
      const u = (await db.collection('users').doc(uid).get()).data() || {};
      if (u.email) await sendMail(db, u.email, {subject: 'Ti-Services · ' + titre, html: '<p>' + escHtmlS(corps) + '</p><p>Le détail est dans votre espace Missions.</p>'});
    } catch (_) {}
  };
  const notifieClient = async (titre, corps, mailAussi) => {
    const uid = after.clientUid;
    if (!uid) return;
    const tokens = await userPushTokens(db, uid);
    await pushMulticast(tokens, titre, corps, '/?open=wallet&r=' + reqId,
      (tok) => db.collection('users').doc(uid).update({pushTokens: FieldValue.arrayRemove(tok)}), 'ti-annul-' + reqId);
    if (mailAussi) {
      try {
        const u = (await db.collection('users').doc(uid).get()).data() || {};
        if (u.email) await sendMail(db, u.email, {subject: 'Ti-Services · ' + titre, html: '<p>' + escHtmlS(corps) + '</p>'});
      } catch (_) {}
    }
  };

  // 1) ANNULATION. Tardive (lateCancel) : l'empreinte RESTE en place — le prestataire
  //    décide de l'indemnité. Sinon : on libère la somme réservée et on prévient.
  if (before.status !== 'cancelled' && after.status === 'cancelled') {
    if (after.lateCancel) {
      await notifieArtisan('Mission annulée à moins de 8 h',
        (after.clientName || 'Le client') + ' a annulé « ' + svc + ' ». C\'est à vous de décider : appliquer l\'indemnité de 50 % ou y renoncer, depuis votre espace Missions.');
    } else {
      await releaseMollieHold(db, reqId, after, 'annulée');
      await rendreArrhes(db, reqId, after, 'annulation sans frais');
      await notifieArtisan('Mission annulée', (after.clientName || 'Le client') + ' a annulé « ' + svc + ' ». Le créneau est de nouveau libre.');
    }
    return;
  }

  // 2) EXPIRATION (demande non honorée, purgée 12 h après son créneau) : on libère
  //    l'empreinte et on informe les deux parties — avant, PERSONNE n'était prévenu et
  //    la somme restait réservée sur la carte du client jusqu'à expiration bancaire.
  if (before.status !== 'expired' && after.status === 'expired') {
    await releaseMollieHold(db, reqId, after, 'expirée');
    await rendreArrhes(db, reqId, after, 'demande expirée');
    if (after.molliePaymentId && !after.mollieCaptured) {
      await notifieClient('Demande expirée', 'Votre demande de ' + svc + ' n\'a pas été honorée : rien n\'est prélevé, la somme réservée vous est rendue.', true);
    }
    await notifieArtisan('Mission expirée', 'La mission « ' + svc + ' » n\'a pas été honorée dans les temps, elle est retirée de votre planning.');
    return;
  }

  // 3) DÉCISION SUR L'INDEMNITÉ d'une annulation tardive.
  if (after.status !== 'cancelled' || before.feeDecision === after.feeDecision) return;

  if (after.feeDecision === 'waived') {
    // Le prestataire renonce : la somme réservée est rendue au client.
    await releaseMollieHold(db, reqId, after, 'annulée (indemnité levée)');
    await rendreArrhes(db, reqId, after, 'indemnité levée');
    await notifieClient('Annulation sans frais', 'Le prestataire a renoncé à l\'indemnité pour « ' + svc + ' » : rien n\'est prélevé, la somme réservée vous est rendue.', true);
    return;
  }

  if (after.feeDecision !== 'applied' || after.cancelFeeSettled) return;
  // Le prestataire applique l'indemnité de 50 % : on la PRÉLÈVE réellement (capture
  // partielle de l'empreinte), on retient la commission, on VERSE le net à l'artisan et
  // on inscrit le tout au registre. L'app de l'artisan affichait déjà tout cela — mais
  // aucun argent ne bougeait.
  /* LE MONTANT EST DÉCIDÉ ICI, PAS DANS LE NAVIGATEUR DU CLIENT. `cancelFee` est écrit
     par l'application de celui qui annule, c'est-à-dire par la partie qui a tout intérêt
     à ce qu'il soit nul. Tant que la part était de 50 % sur une heure de ménage, l'enjeu
     était de trente euros ; réglée par métier, elle peut valoir sept cent quarante-cinq
     euros sur une journée de catamaran. On recalcule donc à partir de deux valeurs que
     le SERVEUR a écrites lui-même : le montant réellement autorisé chez Mollie, et la
     part lue dans le catalogue. La valeur du client n'est qu'un affichage, et si elle
     diffère on réécrit la vraie — sans quoi le prestataire lirait un chiffre et en
     toucherait un autre. */
  const pctArrhes = await arrhesPctServeur(db, after.service);
  /* LES ARRHES DÉJÀ PRISES SONT L'INDEMNITÉ. Quand elles ont été prélevées à
     l'acceptation, l'argent est DÉJÀ chez nous : il n'y a rien à capturer sur
     l'empreinte, et c'est précisément ce que « les arrhes détenues » veut dire. On
     commissionne et l'on verse le net depuis CE paiement-là. Reprendre en plus le même
     pourcentage sur l'empreinte ferait payer deux fois la même annulation. */
  const arrhesPrises = (String(after.arrhesStatut || '') === 'preleve') ? round2(Number(after.arrhesAmount) || 0) : 0;
  const payId = arrhesPrises > 0 ? String(after.arrhesPaymentId || '') : (after.molliePaymentId || '');
  let fee = 0;
  if (!payId || !mollieApiConfigured()) {
    console.warn('Indemnité inapplicable reqId=' + reqId + ' pay=' + (payId || 'aucun'));
    try {
      await sendMail(db, ADMIN_EMAIL, {
        subject: 'Indemnité d\'annulation NON prélevable, ' + svc,
        html: '<p>Le prestataire a appliqué l\'indemnité, mais elle ne peut pas être prélevée automatiquement.</p>'
          + '<ul><li><b>Demande :</b> ' + escHtmlS(reqId) + '</li>'
          + '<li><b>Cause :</b> aucun paiement Mollie sur la demande</li></ul>',
      });
    } catch (_) {}
    return;
  }
  try {
    if (arrhesPrises > 0) {
      // Déjà encaissé à l'acceptation : on ne capture rien, on passe au partage.
      fee = arrhesPrises;
      console.log('Indemnité = arrhes déjà prises reqId=' + reqId + ' ' + fee + ' €');
    } else {
    const p = await mollieApi('/payments/' + encodeURIComponent(payId), 'GET');
    const st = (p.ok && p.data) ? (p.data.status || '') : '';
    /* L'ASSIETTE EST CE QUE MOLLIE TIENT, PAS CE QUE LE CLIENT ANNONCE. On préfère le
       montant que le serveur a écrit à l'autorisation ; s'il manque (demande d'avant ce
       champ), on le DEMANDE À MOLLIE plutôt que de retomber sur une valeur écrite par le
       navigateur de celui qui annule. Sans l'un ni l'autre, on ne capture rien et on le
       dit : une assiette inconnue ne se devine pas. */
    const assietteMollie = (p.ok && p.data && p.data.amount && p.data.amount.value != null)
      ? round2(Number(p.data.amount.value)) : 0;
    const assiette = round2(Number(after.molliePaymentAmount) || assietteMollie || 0);
    fee = round2(assiette * pctArrhes / 100);
    // Jamais plus que l'empreinte posée : on ne capture pas ce qui n'a pas été autorisé.
    if (assiette > 0 && fee > assiette) fee = assiette;
    const feeAnnonce = round2(Number(after.cancelFee) || 0);
    // ON NE RÉÉCRIT PAS LA DEMANDE ICI. Ce déclencheur écoute les mises à jour de la
    // demande : une écriture à cet endroit le relancerait AVANT que `cancelFeeSettled`
    // soit posé, et la capture partirait deux fois. La vraie valeur part donc avec
    // l'écriture FINALE, celle qui ferme le dossier.
    if (Math.abs(fee - feeAnnonce) > 0.009) {
      console.warn('Indemnité recalculée reqId=' + reqId + ' annoncée=' + feeAnnonce
        + ' retenue=' + fee + ' (' + pctArrhes + ' % de ' + assiette + ')');
    }
    if (!(fee > 0)) {
      console.warn('Indemnité nulle reqId=' + reqId + ' assiette=' + assiette + ' pct=' + pctArrhes);
      try {
        await sendMail(db, ADMIN_EMAIL, {
          subject: 'Indemnité d\'annulation NON prélevable, ' + svc,
          html: '<p>Le prestataire a appliqué l\'indemnité, mais le montant à prélever est nul.</p>'
            + '<ul><li><b>Demande :</b> ' + escHtmlS(reqId) + '</li>'
            + '<li><b>Part du métier :</b> ' + escHtmlS(String(pctArrhes)) + ' %</li>'
            + '<li><b>Assiette connue :</b> ' + eurTxt(assiette) + '</li></ul>',
        });
      } catch (_) {}
      return;
    }
    if (st !== 'authorized') {
      console.warn('Indemnité : empreinte non capturable reqId=' + reqId + ' (' + st + ')');
      try {
        await sendMail(db, ADMIN_EMAIL, {
          subject: 'Indemnité d\'annulation à régulariser, ' + svc,
          html: '<p>Le prestataire a appliqué l\'indemnité (' + escHtmlS(String(pctArrhes)) + ' %), mais l\'empreinte n\'est plus capturable (statut Mollie : ' + escHtmlS(st || 'inconnu') + ').</p>'
            + '<ul><li><b>Demande :</b> ' + escHtmlS(reqId) + '</li><li><b>Indemnité :</b> ' + eurTxt(fee) + '</li>'
            + '<li><b>Paiement :</b> ' + escHtmlS(payId) + '</li></ul>'
            + '<p>À faire : prélever ou facturer à la main, puis régler l\'artisan.</p>',
        });
      } catch (_) {}
      return;
    }
    const cap = await mollieApi('/payments/' + encodeURIComponent(payId) + '/captures', 'POST',
      {amount: {currency: 'EUR', value: fee.toFixed(2)}, description: ('Ti-Services · indemnité annulation · ' + svc).slice(0, 100)});
    if (!cap.ok) {
      console.warn('Indemnité : capture refusée reqId=' + reqId, cap.status);
      try {
        await sendMail(db, ADMIN_EMAIL, {
          subject: 'Indemnité d\'annulation : capture refusée, ' + svc,
          html: '<p>Mollie a refusé la capture de l\'indemnité (' + eurTxt(fee) + ') sur la demande ' + escHtmlS(reqId) + ' (HTTP ' + escHtmlS(String(cap.status || '?')) + ').</p>',
        });
      } catch (_) {}
      return;
    }
    }
    // Commission sur l'indemnité : même règle que l'app de l'artisan (taux de fidélité,
    // avantage fondateur, plancher petits montants sur l'assiette de l'indemnité).
    let jobsTotal = 0; let isFounder = false; let founderSinceMs = null; let founderGross = 0; let refBonusJobs = 0; let tierForce = '';
    try {
      const a = (await db.collection('artisans').doc(after.providerUid).get()).data() || {};
      jobsTotal = a.jobsTotal || 0; isFounder = !!a.founder; founderGross = Number(a.founderGross) || 0;
      founderSinceMs = (a.founderSince && a.founderSince.toMillis) ? a.founderSince.toMillis() : (typeof a.founderSince === 'number' ? a.founderSince : null);
      refBonusJobs = Number(a.refBonusJobs) || 0;
      tierForce = a.tierForce || '';
    } catch (_) {}
    let cfgTiers = null;
    try { const cfg = (await db.collection('settings').doc('config').get()).data() || {}; if (Array.isArray(cfg.fidTiers)) cfgTiers = cfg.fidTiers; } catch (_) {}
    const founderStartMs = Math.max(founderSinceMs || 0, FOUNDER_LAUNCH_MS);
    const founderActive = isFounder && (Date.now() - founderStartMs) < FOUNDER_DAYS * 86400000 && founderGross < FOUNDER_GROSS_CAP;
    const pctForce2 = tierPctForce(tierForce, cfgTiers);
    const basePct = founderActive ? FOUNDER_COMM_PCT
      : (pctForce2 != null ? pctForce2 : commissionTierPct(jobsTotal + refBonusJobs, cfgTiers));
    const pct = (fee < SMALL_COMM_MIN) ? Math.max(basePct, SMALL_COMM_PCT) : basePct;
    const commission = round2(fee * pct / 100);
    const net = round2(fee - commission);
    // Registre comptable (document distinct : la demande n'a jamais été réglée).
    try {
      await db.collection('ledger').doc(reqId + '-annulation').set({
        type: 'cancel-fee', reqId: reqId,
        clientUid: after.clientUid || null, clientName: (after.clientName || '').toString().slice(0, 80),
        providerUid: after.providerUid || null, providerName: (after.providerName || '').toString().slice(0, 80),
        service: after.service || '', serviceName: svc,
        grossTotal: fee, commissionPct: pct, commissionAmount: commission, netAmount: net,
        molliePaymentId: payId, settledAt: FieldValue.serverTimestamp(),
      }, {merge: true});
    } catch (e) { console.warn('ledger annulation', e); }
    // Versement du net à l'artisan — même circuit que les prestations : en cas de refus,
    // la fiche passe « unrouted » et tous les rattrapages existants prennent le relais.
    let orgId = '';
    try { orgId = ((await db.collection('artisans').doc(after.providerUid).get()).data() || {}).mollieOrgId || ''; } catch (_) {}
    const routed = (orgId && net > 0) ? await mollieRouteNet(payId, orgId, net, 'Ti-Services · indemnité annulation · ' + svc) : false;
    await event.data.after.ref.update({
      cancelFeeSettled: true, cancelFee: fee, cancelFeePct: pctArrhes,
      cancelFeeCommissionPct: pct, cancelFeeCommission: commission, cancelFeeNet: net,
      mollieCaptured: true, mollieCaptureAmount: fee,
      molliePayout: routed ? 'routed' : 'unrouted',
      molliePayoutIssue: routed ? '' : issueDuRefus(orgId),
      molliePayoutMotif: routed ? '' : (routeMotif() || ''), molliePayoutNet: net,
    });
    try { await db.collection('ledger').doc(reqId + '-annulation').set({molliePayout: routed ? 'routed' : 'unrouted'}, {merge: true}); } catch (_) {}
    await notifieClient('Indemnité d\'annulation prélevée',
      'Annulation à moins de 8 h de « ' + svc + ' » : le prestataire a appliqué l\'indemnité de 50 %, soit ' + eurTxt(fee) + ', prélevée sur votre carte comme prévu par les conditions générales.', true);
    await notifieArtisan('Indemnité appliquée · ' + eurTxt(fee),
      'L\'indemnité d\'annulation de « ' + svc + ' » a été prélevée au client, vous percevez ' + eurTxt(net) + (routed ? '.' : ' (versement en cours).'));
    console.log('Indemnité réglée reqId=' + reqId + ' ' + fee + ' € (net ' + net + ' €, ' + (routed ? 'routé' : 'à router') + ')');
  } catch (e) { console.warn('settleCancellation', reqId, e); }
});

exports.welcomeClientEmail = onDocumentCreated({document: 'users/{uid}', secrets: [SMTP_PASS]}, async (event) => {
  const snap = event.data; if (!snap) return;
  const u = snap.data() || {};
  const email = u.email || '';
  if (!email) return;
  const role = u.role || 'client';
  const isPro = (role === 'artisan' || role === 'concierge' || role === 'pro');
  const first = String(u.name || '').trim().split(' ')[0] || (isPro ? 'à bord' : 'à bord');
  const subject = isPro ?
    'Bienvenue chez Ti-Services, votre profil intervenant' :
    'Bienvenue sur Ti-Services';
  // Logo intégré à l'e-mail (cid:tilogo) : s'affiche toujours, sans dépendre d'une URL.
  const attachments = [];
  try {
    const logo = require('fs').readFileSync(require('path').join(__dirname, 'mail-logo.png'));
    attachments.push({ filename: 'ti-services.png', content: logo, cid: 'tilogo' });
  } catch (_) {}
  try {
    await sendMail(getFirestore(), email, { subject, html: welcomeHtml(first, role), attachments });
    console.log('E-mail de bienvenue (' + (isPro ? 'intervenant' : 'client') + ') → ' + email);
  } catch (e) { console.warn('welcomeClientEmail', e); }
});


/* ============================================================
   AGENDA PERSO (iCal) — chaque prestataire dispose d'un flux privé
   listant ses missions Ti-Services, à ABONNER dans Google Agenda ou
   Apple Calendrier (et donc visible dans Planity si le prestataire a
   activé la synchro Google côté Planity). L'URL porte un JETON secret
   (crypto), révocable en régénérant le lien. Le flux ne contient
   AUCUNE donnée sensible : service, prénom du client, secteur —
   les détails (adresse exacte, téléphone) restent dans l'application.
   ============================================================ */
function icsEscape(s) {
  return String(s == null ? '' : s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
}
// Événements → texte iCalendar. Heures LOCALES de Saint-Barthélemy (UTC−4, sans
// heure d'été) converties en UTC — affichage correct dans tous les agendas.
function buildIcs(events) {
  const utc = (ms) => {
    const d = new Date(ms);
    const p = (n) => (n < 10 ? '0' : '') + n;
    return d.getUTCFullYear() + p(d.getUTCMonth() + 1) + p(d.getUTCDate()) + 'T' + p(d.getUTCHours()) + p(d.getUTCMinutes()) + '00Z';
  };
  const stamp = utc(Date.now());
  const L = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Ti-Services//Agenda prestataire//FR',
    'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'X-WR-CALNAME:Ti-Services', 'X-WR-TIMEZONE:America/St_Barthelemy'];
  (events || []).forEach((ev) => {
    L.push('BEGIN:VEVENT', 'UID:' + ev.id + '@ti-services.fr', 'DTSTAMP:' + stamp);
    if (ev.allDay) {
      const day = ev.dateISO.replace(/-/g, '');
      const next = new Date(Date.parse(ev.dateISO + 'T12:00:00Z') + 24 * 3600 * 1000);
      const p = (n) => (n < 10 ? '0' : '') + n;
      L.push('DTSTART;VALUE=DATE:' + day,
        'DTEND;VALUE=DATE:' + next.getUTCFullYear() + p(next.getUTCMonth() + 1) + p(next.getUTCDate()));
    } else {
      const start = Date.parse(ev.dateISO + 'T' + (ev.slot.length < 5 ? '0' : '') + ev.slot + ':00-04:00');
      L.push('DTSTART:' + utc(start), 'DTEND:' + utc(start + (ev.hours || 1) * 3600 * 1000));
    }
    L.push('SUMMARY:' + icsEscape(ev.summary), 'LOCATION:' + icsEscape(ev.location || ''),
      'DESCRIPTION:' + icsEscape(ev.description || ''), 'END:VEVENT');
  });
  L.push('END:VCALENDAR');
  return L.join('\r\n');
}

// Crée (ou régénère avec {rotate:true}) le lien d'agenda privé du prestataire connecté.
exports.getIcalUrl = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Connexion requise.');
  const uid = request.auth.uid;
  const db = getFirestore();
  const ref = db.collection('artisans').doc(uid);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError('failed-precondition', 'Profil prestataire introuvable.');
  let tok = (snap.data() || {}).icalToken || '';
  const rotate = !!(request.data && request.data.rotate);
  if (!tok || rotate) {
    const old = tok;
    tok = require('crypto').randomBytes(24).toString('base64url');
    await ref.set({ icalToken: tok }, { merge: true });
    await db.collection('icalTokens').doc(tok).set({ uid: uid, createdAt: FieldValue.serverTimestamp() });
    if (old) { try { await db.collection('icalTokens').doc(old).delete(); } catch (_) {} }
  } else {
    await db.collection('icalTokens').doc(tok).set({ uid: uid }, { merge: true });
  }
  // Via la réécriture Hosting (firebase.json) : une adresse au nom de ti-services.fr,
  // rassurante et cohérente (l'ancienne adresse cloudfunctions.net reste servie).
  return { url: 'https://ti-services.fr/icalFeed?t=' + tok };
});

// Le flux lui-même : text/calendar, authentifié par le jeton porteur de l'URL.
exports.icalFeed = onRequest(async (req, res) => {
  try {
    const tok = String((req.query && req.query.t) || '');
    if (!/^[A-Za-z0-9_-]{20,80}$/.test(tok)) { res.status(404).send('Introuvable'); return; }
    const db = getFirestore();
    const map = await db.collection('icalTokens').doc(tok).get();
    const uid = map.exists ? (map.data() || {}).uid : null;
    if (!uid) { res.status(404).send('Introuvable'); return; }
    const snap = await db.collection('requests').where('providerUid', '==', uid).limit(500).get();
    const keep = { accepted: 1, done_pro: 1, completed: 1, paid: 1 };
    const cutoff = Date.now() - 60 * 24 * 3600 * 1000; // 60 jours d'historique
    const events = [];
    snap.forEach((doc) => {
      const r = doc.data() || {};
      if (!keep[r.status]) return;
      const dateISO = r.dateISO || '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateISO)) return;
      const t = Date.parse(dateISO + 'T12:00:00Z');
      if (isFinite(t) && t < cutoff) return;
      const slot = /^\d{1,2}:\d{2}$/.test(r.acceptedSlot || '') ? r.acceptedSlot
        : (/^\d{1,2}:\d{2}$/.test(r.slot || '') ? r.slot : '09:00');
      const allDay = r.unit === 'j';
      const hours = Math.max(1, Math.min(12, Number(r.duration) || 1));
      const first = (((r.clientName || '').trim().split(/\s+/)[0]) || 'Client');
      const salon = r.locationMode === 'salon';
      events.push({
        id: doc.id, dateISO: dateISO, slot: slot, hours: hours, allDay: allDay,
        summary: 'Ti-Services, ' + (r.serviceName || r.service || 'Mission') + ' · ' + first,
        location: salon ? 'Votre salon / studio' : (r.zone || 'Saint-Barthélemy'),
        description: 'Réservation Ti-Services' + (r.zone ? ' · ' + r.zone : '') + ', détails dans l’application.'
      });
    });
    events.sort((a, b) => (a.dateISO + a.slot).localeCompare(b.dateISO + b.slot));
    res.set('Content-Type', 'text/calendar; charset=utf-8');
    res.set('Cache-Control', 'private, max-age=300');
    res.status(200).send(buildIcs(events));
  } catch (e) {
    console.error('icalFeed', e);
    res.status(500).send('Erreur');
  }
});

/* ============================================================
   AGENDA GOOGLE (OAuth) — le prestataire connecte son Google Agenda :
   1) LECTURE des créneaux occupés (freeBusy) → alerte « conflit possible »
      sur la fiche mission AVANT d'accepter ;
   2) ÉCRITURE automatique : mission acceptée → événement dans son agenda
      (et suppression si la mission est annulée). Comme Planity sait se
      synchroniser avec Google Agenda, la boucle se ferme sans toucher Planity.
   Config Google Cloud (une fois, projet t-service-prod) :
   - Écran de consentement + client OAuth « Web » avec l'URI de redirection
     https://europe-west1-t-service-prod.cloudfunctions.net/gcalOAuthReturn
   - remplacer GCAL_CLIENT_ID ci-dessous ;
   - secret : firebase functions:secrets:set GCAL_OAUTH_SECRET
   Jetons de rafraîchissement dans gcalTokens/{uid} (serveur uniquement).
   ============================================================ */
const GCAL_CLIENT_ID = '616112558398-hrcn1vp27gfv69ssqclkkamq2va78a97.apps.googleusercontent.com';
const GCAL_OAUTH_SECRET = defineSecret('GCAL_OAUTH_SECRET');
const GCAL_SCOPES = 'https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.freebusy';
function gcalConfigured() { return GCAL_CLIENT_ID.indexOf('A_CONFIGURER') < 0; }
function gcalRedirectUri() {
  // Via la réécriture Hosting (firebase.json) : l'autorisation Google s'affiche au nom
  // de ti-services.fr — pas du domaine technique cloudfunctions.net (anxiogène).
  return 'https://ti-services.fr/gcalOAuthReturn';
}
// Fenêtre d'une mission en ISO avec fuseau de Saint-Barthélemy (UTC−4, sans heure d'été).
function gcalWindow(dateISO, slot, hours) {
  const s = /^\d{1,2}:\d{2}$/.test(slot || '') ? ((slot.length < 5 ? '0' : '') + slot) : '09:00';
  const start = dateISO + 'T' + s + ':00-04:00';
  const endMs = Date.parse(start) + Math.max(1, Math.min(12, Number(hours) || 1)) * 3600 * 1000;
  // Fin reformatée en heure LOCALE (UTC−4) : on retire l'offset pour réutiliser les getters UTC.
  const loc = new Date(endMs - 4 * 3600 * 1000);
  const p = (n) => (n < 10 ? '0' : '') + n;
  const end = loc.getUTCFullYear() + '-' + p(loc.getUTCMonth() + 1) + '-' + p(loc.getUTCDate())
    + 'T' + p(loc.getUTCHours()) + ':' + p(loc.getUTCMinutes()) + ':00-04:00';
  return { timeMin: start, timeMax: end };
}
async function gcalAccessToken(uid) {
  const db = getFirestore();
  const doc = await db.collection('gcalTokens').doc(uid).get();
  const refresh = doc.exists ? (doc.data() || {}).refresh : null;
  if (!refresh) return null;
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: GCAL_CLIENT_ID, client_secret: GCAL_OAUTH_SECRET.value(), refresh_token: refresh, grant_type: 'refresh_token' }).toString()
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) {
    // Accès révoqué côté Google : on nettoie pour que l'app repasse en « non connecté ».
    if (j && j.error === 'invalid_grant') {
      try { await db.collection('gcalTokens').doc(uid).delete(); } catch (_) {}
      try { await db.collection('artisans').doc(uid).set({ gcalOn: false }, { merge: true }); } catch (_) {}
    }
    return null;
  }
  return j.access_token;
}

// URL de consentement pour l'artisan connecté (état signé, 15 min).
exports.gcalAuthUrl = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Connexion requise.');
  if (!gcalConfigured()) throw new HttpsError('failed-precondition', 'Connexion Google Agenda pas encore configurée.');
  const uid = request.auth.uid;
  const db = getFirestore();
  const art = await db.collection('artisans').doc(uid).get();
  if (!art.exists) throw new HttpsError('failed-precondition', 'Profil prestataire introuvable.');
  const state = require('crypto').randomBytes(24).toString('base64url');
  await db.collection('gcalStates').doc(state).set({ uid: uid, exp: Date.now() + 15 * 60 * 1000 });
  const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
    client_id: GCAL_CLIENT_ID, redirect_uri: gcalRedirectUri(), response_type: 'code',
    access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true',
    scope: GCAL_SCOPES, state: state
  }).toString();
  return { url: url };
});

// Retour du consentement Google : échange du code, stockage du refresh token.
exports.gcalOAuthReturn = onRequest({ secrets: [GCAL_OAUTH_SECRET] }, async (req, res) => {
  const back = 'https://ti-services.fr/';
  try {
    const state = String(req.query.state || '');
    const code = String(req.query.code || '');
    const db = getFirestore();
    const st = state ? await db.collection('gcalStates').doc(state).get() : null;
    const uid = (st && st.exists && (st.data() || {}).exp > Date.now()) ? (st.data() || {}).uid : null;
    if (state) { try { await db.collection('gcalStates').doc(state).delete(); } catch (_) {} }
    if (!uid || !code) { res.redirect(back + '?gcal=err'); return; }
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: GCAL_CLIENT_ID, client_secret: GCAL_OAUTH_SECRET.value(), code: code, grant_type: 'authorization_code', redirect_uri: gcalRedirectUri() }).toString()
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.refresh_token) { console.error('gcalOAuthReturn: échange', j); res.redirect(back + '?gcal=err'); return; }
    // e-mail Google (informatif) depuis l'id_token — payload non vérifié : affichage seulement.
    let email = '';
    try { email = JSON.parse(Buffer.from(String(j.id_token || '').split('.')[1] || '', 'base64').toString('utf8')).email || ''; } catch (_) {}
    await db.collection('gcalTokens').doc(uid).set({ refresh: j.refresh_token, email: email, updatedAt: FieldValue.serverTimestamp() });
    await db.collection('artisans').doc(uid).set({ gcalOn: true, gcalEmail: email }, { merge: true });
    res.redirect(back + '?gcal=ok');
  } catch (e) { console.error('gcalOAuthReturn', e); res.redirect(back + '?gcal=err'); }
});

// Déconnexion : révoque le jeton côté Google et nettoie.
exports.gcalDisconnect = onCall({ secrets: [GCAL_OAUTH_SECRET] }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Connexion requise.');
  const uid = request.auth.uid;
  const db = getFirestore();
  const doc = await db.collection('gcalTokens').doc(uid).get();
  const refresh = doc.exists ? (doc.data() || {}).refresh : null;
  if (refresh) {
    try { await fetch('https://oauth2.googleapis.com/revoke?token=' + encodeURIComponent(refresh), { method: 'POST' }); } catch (_) {}
  }
  try { await db.collection('gcalTokens').doc(uid).delete(); } catch (_) {}
  await db.collection('artisans').doc(uid).set({ gcalOn: false, gcalEmail: '' }, { merge: true });
  return { ok: true };
});

// Créneaux occupés autour d'une mission : alerte « conflit possible » avant d'accepter.
exports.gcalFreeBusy = onCall({ secrets: [GCAL_OAUTH_SECRET] }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Connexion requise.');
  const uid = request.auth.uid;
  const d = request.data || {};
  const tok = await gcalAccessToken(uid);
  // Occupations d'une fenêtre : Google (si connecté) + « autres agendas » (liens iCal).
  const busyFor = async (w) => {
    let busy = [];
    if (tok) {
      const r = await fetch('https://www.googleapis.com/calendar/v3/freeBusy', {
        method: 'POST', headers: { 'Authorization': 'Bearer ' + tok, 'Content-Type': 'application/json' },
        body: JSON.stringify({ timeMin: w.timeMin, timeMax: w.timeMax, items: [{ id: 'primary' }] })
      });
      const j = await r.json().catch(() => ({}));
      if (r.ok) busy = (((j.calendars || {}).primary || {}).busy || []).slice(0, 5);
    }
    (await extCalsBusy(uid, Date.parse(w.timeMin), Date.parse(w.timeMax))).forEach((b) => busy.push(b));
    return busy.slice(0, 8);
  };
  const hasExt = (((await getFirestore().collection('artisans').doc(uid).get()).data() || {}).extCals || []).length > 0;
  if (!tok && !hasExt) return { connected: false };
  // Mode LISTE (badges de la liste des missions) : jusqu'à 20 fenêtres, un drapeau chacune.
  if (Array.isArray(d.windows)) {
    const results = [];
    for (const win of d.windows.slice(0, 20)) {
      const dateISO = String((win || {}).dateISO || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateISO)) { results.push({ conflict: false }); continue; }
      const busy = await busyFor(gcalWindow(dateISO, win.slot, win.hours));
      results.push({ conflict: busy.length > 0 });
    }
    return { connected: true, results: results };
  }
  const dateISO = String(d.dateISO || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateISO)) throw new HttpsError('invalid-argument', 'Date invalide.');
  const busy = await busyFor(gcalWindow(dateISO, d.slot, d.hours));
  return { connected: true, conflict: busy.length > 0, busy: busy };
});

/* ── Autres agendas (import iCal inverse) : le prestataire colle le lien iCal exporté
   par SA plateforme (Planity via Google, Fresha, Calendly, iCloud partagé, Outlook…) —
   Ti-Services lit ses créneaux occupés quelle que soit la plateforme. ── */
// Analyse minimale d'un flux iCalendar : rend les intervalles occupés [start,end] (ms)
// chevauchant la fenêtre. Formats gérés : UTC (…Z), heure locale/TZID (traitée en heure
// de Saint-Barthélemy, UTC−4 — le public visé est local), et VALUE=DATE (journée entière).
// Les récurrences (RRULE) ne sont pas développées : limite acceptée en v1.
function parseIcsBusy(text, fromMs, toMs) {
  const busy = [];
  const chunks = String(text || '').split('BEGIN:VEVENT').slice(1);
  const parseDt = (line) => {
    const v = line.split(':').pop().trim();
    if (/^\d{8}$/.test(v)) return { ms: Date.parse(v.slice(0, 4) + '-' + v.slice(4, 6) + '-' + v.slice(6, 8) + 'T00:00:00-04:00'), allDay: true };
    const m = v.match(/^(\d{8})T(\d{6})(Z?)$/);
    if (!m) return null;
    const iso = m[1].slice(0, 4) + '-' + m[1].slice(4, 6) + '-' + m[1].slice(6, 8) + 'T' + m[2].slice(0, 2) + ':' + m[2].slice(2, 4) + ':' + m[2].slice(4, 6) + (m[3] ? 'Z' : '-04:00');
    return { ms: Date.parse(iso), allDay: false };
  };
  for (const c of chunks) {
    const body = c.split('END:VEVENT')[0];
    // lignes dépliées (continuation par espace) puis repérage DTSTART/DTEND
    const lines = body.replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
    let ds = null, de = null;
    for (const l of lines) {
      if (/^DTSTART/i.test(l)) ds = parseDt(l);
      else if (/^DTEND/i.test(l)) de = parseDt(l);
    }
    if (!ds || !isFinite(ds.ms)) continue;
    let end = (de && isFinite(de.ms)) ? de.ms : (ds.allDay ? ds.ms + 24 * 3600 * 1000 : ds.ms + 3600 * 1000);
    if (ds.allDay && de && de.allDay) end = de.ms; // DTEND exclusif déjà au lendemain
    if (end > fromMs && ds.ms < toMs) busy.push({ start: new Date(Math.max(ds.ms, fromMs)).toISOString(), end: new Date(Math.min(end, toMs)).toISOString() });
    if (busy.length >= 20) break;
  }
  return busy;
}
async function extCalsBusy(uid, fromMs, toMs) {
  const db = getFirestore();
  let urls = [];
  try { urls = ((await db.collection('artisans').doc(uid).get()).data() || {}).extCals || []; } catch (_) {}
  const out = [];
  for (const u of urls.slice(0, 3)) {
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 6000);
      const r = await fetch(u, { signal: ctl.signal });
      clearTimeout(t);
      if (!r.ok) continue;
      const txt = await r.text();
      if (txt.indexOf('BEGIN:VCALENDAR') < 0) continue;
      parseIcsBusy(txt, fromMs, toMs).forEach((b) => out.push(b));
    } catch (_) {}
  }
  return out;
}

// Enregistre les liens iCal des « autres agendas » du prestataire (3 max, validés).
exports.setExtCals = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Connexion requise.');
  const db = getFirestore();
  const art = await db.collection('artisans').doc(request.auth.uid).get();
  if (!art.exists) throw new HttpsError('failed-precondition', 'Profil prestataire introuvable.');
  const raw = Array.isArray((request.data || {}).urls) ? request.data.urls : [];
  const urls = [];
  for (let u of raw.slice(0, 3)) {
    u = String(u || '').trim().replace(/^webcal:\/\//i, 'https://');
    if (!/^https:\/\/[^\s]{8,500}$/i.test(u)) continue;
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 6000);
      const r = await fetch(u, { signal: ctl.signal });
      clearTimeout(t);
      const txt = r.ok ? (await r.text()).slice(0, 200000) : '';
      if (txt.indexOf('BEGIN:VCALENDAR') >= 0) urls.push(u);
    } catch (_) {}
  }
  if (raw.length && !urls.length) throw new HttpsError('invalid-argument', "Ce lien ne renvoie pas un calendrier iCal, vérifiez l'adresse (elle finit souvent par .ics).");
  await db.collection('artisans').doc(request.auth.uid).set({ extCals: urls }, { merge: true });
  return { ok: true, count: urls.length };
});

/* ── Annuaire public des prestataires d'un métier : le client peut viser un prestataire
   PRÉCIS dès la première commande (défaut : « le premier disponible »). On n'expose que
   le profil public — jamais téléphone, e-mail ou adresse exacte. ── */
exports.listProviders = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Connexion requise.');
  const svc = String((request.data || {}).service || '').slice(0, 40);
  if (!svc) throw new HttpsError('invalid-argument', 'Service requis.');
  const db = getFirestore();
  const snap = await db.collection('artisans').where('status', '==', 'valide').get();
  /* SON CATALOGUE VOYAGE AVEC L'ANNUAIRE, et c'est ce qui permet au client de lire SA
     carte dès qu'il l'a choisie, sans second aller-retour. Il est BORNÉ par le noyau
     (quarante lignes, nom et prix nettoyés) : ce qui vient d'un compte et finit sur
     l'écran d'un autre ne passe que par cette porte. À côté d'une photo de profil que
     la même réponse borne à 90 000 caractères, deux kilo-octets ne pèsent rien. */
  const REGL = await reglagesCatalogueServeur(db);
  const regMet = REGL.metier[svc];
  const out = [];
  snap.docs.forEach((doc) => {
    const a = doc.data() || {};
    if ((a.cats || []).indexOf(svc) < 0) return;
    // Hors grille sans carte : aucun prix à proposer, donc pas dans la liste (CATP.commandable).
    if (!CATP.commandable(a, svc, regMet)) return;
    const sm = a.siteMode || 'both';
    const propre = CATP.catalogueProprePose(a, svc, regMet);
    out.push({
      /* ON N'ENVOIE SON CATALOGUE QUE S'IL EN A UN EN SERVICE. Une liste vide dirait
         « il n'a rien à proposer » là où la vérité est « il est à la grille », et
         l'écran du client n'aurait plus de quoi les distinguer. */
      ownCat: propre,
      cat: propre ? CATP.lignesPropres((((a.ownCatalog || {})[svc]) || {}).lines).lignes : null,
      /* REÇOIT-IL LA DEMANDE OUVERTE À TOUS ? La même décision que la diffusion
         (`recoitLAleatoire`), dite à l'écran : « Le premier disponible » ne doit pas
         s'offrir quand personne ne le reçoit — un seul prestataire, avec sa carte, et
         l'écran proposait la grille Ti-Services que personne n'applique (l'éditeur,
         19/11/2026). */
      alea: CATP.recoitLAleatoire(a, svc, regMet),
      uid: doc.id,
      name: String(a.name || 'Prestataire').slice(0, 60),
      // Photo de profil (vignette recadrée par l'app) — bornée pour la taille de réponse.
      photo: (typeof a.photo === 'string' && a.photo.indexOf('data:image') === 0 && a.photo.length < 90000) ? a.photo : null,
      jobs: Number(a.jobsTotal) || 0,
      founder: !!a.founder,
      /* « VÉRIFIÉ · ASSURÉ » A QUITTÉ L'ÉCRAN DU CHOIX, ET LE FAIT NE CIRCULE PLUS AVEC
         L'ANNUAIRE. La mention était la même sur tout le monde : elle ne distinguait
         personne et occupait la seule ligne où le client cherche ce qui DIFFÈRE d'une
         personne à l'autre. L'assurance reste un fait, et elle voyage là où elle sert —
         avec la mission ACCEPTÉE (`providerInsured`), quand il y a quelqu'un en face. */
      siteMode: a.siteMode || 'both',
      salonZone: String(a.salonZone || '').slice(0, 40),
      /* L'ADRESSE DU LOCAL VOYAGE, ET C'EST LE CLIENT QUI EN A BESOIN. « Ça ne marque
         pas l'adresse où elle exerce, et donc où l'on doit se déplacer. » L'écran
         promettait l'adresse « dès qu'il accepte » : juste quand la demande part à tous,
         faux dès qu'on a choisi quelqu'un — on ne décide pas de traverser l'île sans
         savoir où. Elle ne part que pour qui a déclaré RECEVOIR : celui qui se déplace
         n'a pas de local à montrer, et son adresse personnelle n'a rien à faire ici. */
      salonAddress: sm === 'domicile' ? '' : String(a.salonAddress || '').slice(0, 160),
      salonGeo: (sm !== 'domicile' && a.salonGeo && isFinite(Number(a.salonGeo.lat)) && isFinite(Number(a.salonGeo.lng)))
        ? { lat: Number(a.salonGeo.lat), lng: Number(a.salonGeo.lng) } : null,
      /* `salonPret` A VÉCU ICI UNE VERSION, ET LA LEÇON EST CONSIGNÉE PLUTÔT QUE LE
         CHAMP. Il disait si l'adresse du local était saisie, pour que l'écran de commande
         ne promette pas « son adresse dès qu'il accepte » quand il n'y en a pas. Deux
         fautes, l'une dans l'autre. La petite : il était posé sur l'objet de travail et
         ABSENT de la projection finale, trois lignes plus bas — il n'est donc jamais
         arrivé chez personne, et le client l'a lu `undefined`, c'est-à-dire faux, sur
         TOUT LE PARC. La grande : s'en servir pour retirer quelqu'un de la liste. Une
         masseuse qui exerce bel et bien dans son local a disparu de l'écran de commande
         parce qu'une case de sa fiche était vide. Ce qu'on affiche se règle désormais sur
         la pratique DÉCLARÉE ; l'adresse manquante se chasse par la pastille de sa fiche
         et par la console, jamais en effaçant la personne. Et une valeur qui n'est pas
         dans la projection ne voyage pas : la liste blanche est la seule porte. */
      cal: ((a.extCals || []).length > 0)
    });
  });
  // Agenda vérifiable ? (Google connecté compte aussi — collection serveur gcalTokens.)
  await Promise.all(out.map(async (p) => {
    if (p.cal) return;
    try { p.cal = (await db.collection('gcalTokens').doc(p.uid).get()).exists; } catch (_) {}
  }));
  out.sort((x, y) => (Number(y.founder) - Number(x.founder)) || (y.jobs - x.jobs));
  // Le nombre de missions sert au TRI côté serveur mais ne sort JAMAIS vers le client
  // (le client ne doit pas voir les volumes d'activité des prestataires).
  /* LE CATALOGUE PROPRE MANQUAIT À CETTE PROJECTION, et c'est la faute que le commentaire
     de `salonPret` décrit trois champs plus haut : « une valeur qui n'est pas dans la
     projection ne voyage pas : la liste blanche est la seule porte ». L'en-tête de cette
     fonction promet depuis le début que « son catalogue voyage avec l'annuaire, et c'est
     ce qui permet au client de lire SA carte dès qu'il l'a choisie » — il était posé sur
     l'objet de travail, puis laissé tomber ici. Côté client, `catalogueDuChoisi` lit
     `p.ownCat` et `p.cat` : elle ne trouvait donc JAMAIS rien, et `catalogueQuiFaitFoi`
     retombait en silence sur la grille pour TOUT LE PARC. Celle qui a son propre
     catalogue le voyait ignoré, et le message « choisissez parmi les siennes » de
     `rechiffrerActes` ne pouvait pas se déclencher. Les deux champs sont déjà bornés
     plus haut (quarante lignes, nom et prix nettoyés par le noyau). */
  return { providers: out.slice(0, 20).map((p) => ({ uid: p.uid, name: p.name, photo: p.photo, founder: p.founder, siteMode: p.siteMode, salonZone: p.salonZone, salonAddress: p.salonAddress, salonGeo: p.salonGeo, cal: p.cal, ownCat: p.ownCat, cat: p.cat })) };
});

/* ── LA POIGNÉE D'UN PRESTATAIRE, ET LA FICHE QUE N'IMPORTE QUI PEUT LIRE ──

   « Un lien internet du site qui mène directement sur la commande de la prestation de
   l'artisan en particulier. » Pour une publicité — une vidéo qui dit « réservez avec
   Maya » — la page doit se lire AVANT d'avoir un compte, comme la page d'un restaurant :
   sinon on perd la personne qu'on vient de convaincre. Le compte se demande au paiement,
   et la commande configurée revient avec lui (`adopterBrouillonAnonyme`, côté client).

   `listProviders` NE CHANGE PAS D'UN CARACTÈRE : elle exige toujours une session et elle
   rend la LISTE. Celle-ci rend UNE fiche, celle que la poignée nomme, et jamais la liste
   — une fonction publique qui rendrait l'annuaire serait un outil pour l'aspirer.

   LA POIGNÉE EST CHOISIE, JAMAIS UN NUMÉRO DE SÉRIE : devinable ou séquentielle, elle
   permettrait d'énumérer le parc fiche par fiche. Son unicité est garantie par un
   `create()` sur `poignees/<poignee>` — une écriture qui ÉCHOUE si le document existe,
   le motif déjà employé pour n'ouvrir les droits d'un paiement qu'une seule fois.

   CE QUI NE SORT PAS : ni e-mail, ni téléphone, ni SIRET, ni revenus, ni nombre de
   missions (la règle de `listProviders`, qui s'en sert pour trier et ne l'envoie jamais).
   Ce qu'un client voit en choisissant quelqu'un dans l'application, et rien de plus.

   ET SEULEMENT QUELQU'UN DE VALIDÉ : une fiche en candidature, refusée ou suspendue n'est
   pas une vitrine. On répond « introuvable » dans les deux cas — la page ne doit pas
   permettre de distinguer « cette poignée n'existe pas » de « cette personne n'est pas
   validée », sinon elle devient un oracle sur l'état du parc. ── */
const POIGNEE_MAX = 40;
function poigneeNette(v) {
  let t = String(v == null ? '' : v).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  t = t.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').replace(/-{2,}/g, '-');
  return t.slice(0, POIGNEE_MAX);
}
// Trois caractères au moins : « a » et « ab » se tapent au hasard, et la poignée est la
// seule chose qui protège l'annuaire d'une énumération.
function poigneeValide(p) { return /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/.test(String(p || '')); }

exports.poigneePoser = onCall(async (request) => {
  // LA PORTE DE L'ADMINISTRATEUR EST SON ADRESSE, comme aux seize autres appels réservés.
  const who = (request.auth && request.auth.token && request.auth.token.email) || '';
  if (!who || who.toLowerCase() !== ADMIN_EMAIL.toLowerCase()) {
    throw new HttpsError('permission-denied', 'Réservé à l\'administrateur.');
  }
  const d = request.data || {};
  const uid = String(d.uid || '').slice(0, 128);
  if (!uid) throw new HttpsError('invalid-argument', 'Prestataire requis.');
  const db = getFirestore();
  const ref = db.collection('artisans').doc(uid);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError('not-found', 'Prestataire introuvable.');
  const avant = String((snap.data() || {}).handle || '');
  const demande = String(d.poignee == null ? '' : d.poignee).trim();

  // RETIRER : la poignée part, et son lien cesse de mener quelque part.
  if (!demande) {
    if (avant) { try { await db.collection('poignees').doc(avant).delete(); } catch (_) {} }
    await ref.set({ handle: '' }, { merge: true });
    return { poignee: '', retiree: true };
  }

  const p = poigneeNette(demande);
  if (!poigneeValide(p)) {
    throw new HttpsError('invalid-argument',
      'Poignée invalide : 3 à 40 caractères, lettres sans accent, chiffres et tirets.');
  }
  if (p === avant) return { poignee: p, inchangee: true };

  // L'UNICITÉ EST UNE ÉCRITURE QUI ÉCHOUE, pas une lecture suivie d'une écriture : entre
  // les deux, une autre pose passerait. `create()` refuse un document qui existe déjà.
  try {
    await db.collection('poignees').doc(p).create({ uid: uid, at: Date.now() });
  } catch (e) {
    const pris = await db.collection('poignees').doc(p).get();
    if (pris.exists && String((pris.data() || {}).uid || '') === uid) {
      await ref.set({ handle: p }, { merge: true });
      if (avant && avant !== p) { try { await db.collection('poignees').doc(avant).delete(); } catch (_) {} }
      return { poignee: p };
    }
    throw new HttpsError('already-exists', 'Cette poignée est déjà prise.');
  }
  await ref.set({ handle: p }, { merge: true });
  // L'ancienne est libérée APRÈS que la nouvelle est posée : si la seconde écriture
  // échoue, la personne garde un lien qui marche plutôt que deux qui ne mènent nulle part.
  if (avant) { try { await db.collection('poignees').doc(avant).delete(); } catch (_) {} }
  return { poignee: p };
});

exports.providerPublic = onCall(async (request) => {
  // AUCUNE AUTHENTIFICATION : c'est tout l'objet de cette fonction. Elle ne rend QUE la
  // fiche nommée, et rien qui permette d'en découvrir une autre.
  //
  // ET AUCUNE LIMITE DE DÉBIT, PAR DÉCISION (éditeur, 31/10/2026). Mesuré : deux
  // lectures Firestore par appel au plus — une seule quand la poignée n'existe pas,
  // la fonction sortant avant d'ouvrir la fiche. Les deux autres appels publics de
  // l'application (`trackFunnel`, `sendResetEmail`) n'en ont pas non plus : en poser
  // une ici seulement serait incohérent, et la vraie question est « une limite pour
  // les trois, ou aucune ». À rouvrir devant un fait — une facture Firestore qui
  // sort de l'ordinaire, ou des appels en rafale dans le journal — jamais par
  // précaution : une poignée est faite pour être tapée par des inconnus.
  const p = poigneeNette((request.data || {}).poignee);
  if (!poigneeValide(p)) throw new HttpsError('not-found', 'Introuvable.');
  const db = getFirestore();
  const pg = await db.collection('poignees').doc(p).get();
  const uid = pg.exists ? String((pg.data() || {}).uid || '') : '';
  if (!uid) throw new HttpsError('not-found', 'Introuvable.');
  const snap = await db.collection('artisans').doc(uid).get();
  const a = snap.exists ? (snap.data() || {}) : null;
  // Même réponse que pour une poignée inconnue : la page ne dit pas l'état du parc.
  if (!a || a.status !== 'valide') throw new HttpsError('not-found', 'Introuvable.');

  const REGL = await reglagesCatalogueServeur(db);
  /* SA PAGE NE PROPOSE QUE CE QU'ON PEUT LUI COMMANDER : un métier hors grille sans carte
     n'a aucun prix (CATP.commandable). S'il n'en reste aucun, la page répond comme une
     poignée inconnue — elle ne dit pas l'état du parc. */
  const cats = (Array.isArray(a.cats) ? a.cats : []).map((c) => String(c || '').slice(0, 40))
    .filter(Boolean).filter((c) => CATP.commandable(a, c, REGL.metier[c])).slice(0, 6);
  if (!cats.length) throw new HttpsError('not-found', 'Introuvable.');
  const catalogues = {};
  cats.forEach((svc) => {
    const propre = CATP.catalogueProprePose(a, svc, REGL.metier[svc]);
    catalogues[svc] = {
      ownCat: propre,
      cat: propre ? CATP.lignesPropres((((a.ownCatalog || {})[svc]) || {}).lines).lignes : null,
    };
  });
  const sm = a.siteMode || 'both';
  return {
    poignee: p,
    uid: uid,
    name: String(a.name || 'Prestataire').slice(0, 60),
    photo: (typeof a.photo === 'string' && a.photo.indexOf('data:image') === 0 && a.photo.length < 90000) ? a.photo : null,
    founder: !!a.founder,
    cats: cats,
    catalogues: catalogues,
    siteMode: sm,
    salonZone: String(a.salonZone || '').slice(0, 40),
    // L'adresse ne part que pour qui a déclaré RECEVOIR : celui qui se déplace n'a pas de
    // local à montrer, et son adresse personnelle n'a rien à faire sur une page publique.
    salonAddress: sm === 'domicile' ? '' : String(a.salonAddress || '').slice(0, 160),
  };
});

/* ── Créneaux réellement libres d'un prestataire pour UNE journée : le client qui vise
   un prestataire précis voit quelles heures sont réellement disponibles. Sources :
   agenda Google, liens iCal externes, missions Ti-Services déjà acceptées ce jour-là.
   Réponse : un booléen libre/occupé par créneau — jamais le détail des rendez-vous. ── */
exports.providerSlots = onCall({ secrets: [GCAL_OAUTH_SECRET] }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Connexion requise.');
  const d = request.data || {};
  const uid = String(d.providerUid || '').slice(0, 128);
  const dateISO = String(d.dateISO || '');
  if (!uid || !/^\d{4}-\d{2}-\d{2}$/.test(dateISO)) throw new HttpsError('invalid-argument', 'Paramètres invalides.');
  const slots = (Array.isArray(d.slots) ? d.slots : []).slice(0, 48)
    .map((s) => String(s || '')).filter((s) => /^\d{1,2}:\d{2}$/.test(s));
  const hours = Math.min(12, Math.max(1, Number(d.hours) || 1));
  const db = getFirestore();
  const fromMs = Date.parse(dateISO + 'T00:00:00-04:00');
  const toMs = fromMs + 24 * 3600 * 1000;
  const busy = [];
  // 1) Agenda Google du prestataire (une seule requête pour la journée entière).
  const tok = await gcalAccessToken(uid);
  if (tok) {
    try {
      const r = await fetch('https://www.googleapis.com/calendar/v3/freeBusy', {
        method: 'POST', headers: { 'Authorization': 'Bearer ' + tok, 'Content-Type': 'application/json' },
        body: JSON.stringify({ timeMin: new Date(fromMs).toISOString(), timeMax: new Date(toMs).toISOString(), items: [{ id: 'primary' }] })
      });
      const j = await r.json().catch(() => ({}));
      if (r.ok) (((j.calendars || {}).primary || {}).busy || []).slice(0, 20).forEach((b) => busy.push(b));
    } catch (_) {}
  }
  // 2) Autres agendas (liens iCal — Planity via Google, Fresha, Calendly…).
  (await extCalsBusy(uid, fromMs, toMs)).forEach((b) => busy.push(b));
  const hasExt = ((((await db.collection('artisans').doc(uid).get()).data() || {}).extCals) || []).length > 0;
  // 3) Missions Ti-Services déjà acceptées ce jour-là (toujours prises en compte).
  try {
    const reqs = await db.collection('requests')
      .where('providerUid', '==', uid).where('dateISO', '==', dateISO).get();
    reqs.docs.forEach((doc) => {
      const q = doc.data() || {};
      if (['accepted', 'working'].indexOf(q.status) < 0) return;
      const sl = String(q.acceptedSlot || q.slot || '09:00');
      const st = Date.parse(dateISO + 'T' + (sl.length < 5 ? '0' : '') + sl + ':00-04:00');
      if (!isFinite(st)) return;
      const dur = (q.unit === 'j') ? 8 : Math.max(1, Number(q.duration) || 1);
      busy.push({ start: new Date(st).toISOString(), end: new Date(st + dur * 3600 * 1000).toISOString() });
    });
  } catch (_) {}
  const free = {};
  slots.forEach((s) => {
    const st = Date.parse(dateISO + 'T' + (s.length < 5 ? '0' : '') + s + ':00-04:00');
    const en = st + hours * 3600 * 1000;
    free[s] = !busy.some((b) => Date.parse(b.start) < en && Date.parse(b.end) > st);
  });
  return { cal: (!!tok || hasExt), free: free };
});

// Mission acceptée → événement dans l'agenda Google du prestataire ; annulée → retiré.
exports.gcalSyncEvent = onDocumentUpdated({ document: 'requests/{reqId}', secrets: [GCAL_OAUTH_SECRET] }, async (event) => {
  if (!gcalConfigured()) return;
  const before = (event.data && event.data.before && event.data.before.data()) || {};
  const after = (event.data && event.data.after && event.data.after.data()) || {};
  if (before.status === after.status) return;
  const uid = after.providerUid;
  if (!uid) return;
  const db = getFirestore();
  const reqId = event.params.reqId;
  // Acceptation : insertion (une seule fois).
  if (after.status === 'accepted') {
    const tok = await gcalAccessToken(uid);
    if (!tok) return;
    const seen = await db.collection('gcalEvents').doc(reqId).get();
    if (seen.exists) return;
    const dateISO = after.dateISO || '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateISO)) return;
    const slot = after.acceptedSlot || after.slot || '09:00';
    const first = (((after.clientName || '').trim().split(/\s+/)[0]) || 'Client');
    const salon = after.locationMode === 'salon';
    let body;
    if (after.unit === 'j') {
      const next = new Date(Date.parse(dateISO + 'T12:00:00Z') + 24 * 3600 * 1000);
      const p = (n) => (n < 10 ? '0' : '') + n;
      const nd = next.getUTCFullYear() + '-' + p(next.getUTCMonth() + 1) + '-' + p(next.getUTCDate());
      body = { start: { date: dateISO }, end: { date: nd } };
    } else {
      const w = gcalWindow(dateISO, slot, after.duration);
      body = { start: { dateTime: w.timeMin, timeZone: 'America/St_Barthelemy' }, end: { dateTime: w.timeMax, timeZone: 'America/St_Barthelemy' } };
    }
    body.summary = 'Ti-Services, ' + (after.serviceName || after.service || 'Mission') + ' · ' + first;
    body.location = salon ? 'Votre salon / studio' : (after.zone || 'Saint-Barthélemy');
    body.description = 'Réservation Ti-Services, détails dans l’application.';
    const r = await fetch('https://www.googleapis.com/calendar/v3/calendars/primary/events', {
      method: 'POST', headers: { 'Authorization': 'Bearer ' + tok, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.id) {
      await db.collection('gcalEvents').doc(reqId).set({ uid: uid, eventId: j.id, createdAt: FieldValue.serverTimestamp() });
      console.log('gcalSyncEvent: événement créé pour ' + reqId);
    } else { console.error('gcalSyncEvent: insertion', j); }
    return;
  }
  // Annulation après acceptation : on retire l'événement.
  if (after.status === 'cancelled' || after.status === 'declined') {
    const seen = await db.collection('gcalEvents').doc(reqId).get();
    if (!seen.exists) return;
    const ev = seen.data() || {};
    const tok = await gcalAccessToken(ev.uid || uid);
    if (tok && ev.eventId) {
      try { await fetch('https://www.googleapis.com/calendar/v3/calendars/primary/events/' + encodeURIComponent(ev.eventId), { method: 'DELETE', headers: { 'Authorization': 'Bearer ' + tok } }); } catch (_) {}
    }
    try { await db.collection('gcalEvents').doc(reqId).delete(); } catch (_) {}
    console.log('gcalSyncEvent: événement retiré pour ' + reqId);
  }
});

// Export interne pour les tests unitaires (inerte en production : TI_TEST non défini).
if (process.env.TI_TEST) { module.exports.__test = { mailPalette, buildInvoicePdf, buildProcurationPdf, invoiceLines, eurTxt, frDate, welcomeHtml, inviteArtisanHtml, approvedArtisanHtml, resetPasswordEmail, buildIcs, icsEscape, gcalWindow, parseIcsBusy }; }

/* ============================================================================
 * PURGE D'UN COMPTE — depuis la console admin, et rien ne survit en silence.
 *
 * Deux modes, parce que deux besoins réels :
 *   • 'profil' — efface l'identifiant de connexion et les fiches (client, artisan,
 *     conciergerie, jetons). GARDE la comptabilité (registre `ledger`) et les
 *     commandes, qui appartiennent AUSSI à l'autre partie et que la loi impose de
 *     conserver. C'est le mode pour un vrai compte qui s'en va.
 *   • 'total' — efface en plus les commandes du compte, leurs sous-documents privés,
 *     leurs lignes de registre et les événements d'agenda liés. Pour les comptes de
 *     TEST, dont il ne doit rien rester.
 *
 * Écrit côté serveur uniquement : le client n'a jamais le droit de toucher au
 * registre, et l'admin n'a pas les droits pour supprimer un compte d'authentification
 * depuis le navigateur.
 * ========================================================================== */
async function effacerDocs(refs) {
  let n = 0;
  for (const ref of refs) { try { await ref.delete(); n++; } catch (_) {} }
  return n;
}
// Supprime les documents rendus par une requête, sous-collection `private` comprise.
async function effacerRequetes(db, snapDocs) {
  let n = 0;
  for (const d of snapDocs) {
    try {
      const priv = await d.ref.collection('private').get();
      for (const p of priv.docs) { try { await p.ref.delete(); } catch (_) {} }
    } catch (_) {}
    try { await d.ref.delete(); n++; } catch (_) {}
  }
  return n;
}
// Cœur de la purge, partagé par l'appel admin et le déclencheur Authentication.
// JOURNAL DES DÉPARTS. « Je reçois un e-mail de candidature, j'y vais plus tard, la
// personne n'y est plus » : sans trace, impossible de savoir si quelqu'un s'est
// désinscrit avant validation ou s'il ne s'est jamais vraiment inscrit. On inscrit donc
// le DÉPART lui-même, avant d'effacer quoi que ce soit.
// Volontairement MAIGRE et TEMPORAIRE : la personne a demandé son effacement, on ne
// garde que ce qui répond à la question — qui, quand, quel rôle, où en était le
// dossier — et le journal se purge tout seul au bout de JOURNAL_JOURS.
const JOURNAL_JOURS = 90;
/* UNE CONVERSATION DE SUPPORT GÉNÉRAL SURVIT AU COMPTE.
   « Je ne retrouve pas cette conversation, ça m'embête » — l'éditeur, le 12/10/2026,
   capture à l'appui : un échange avec une prestataire au sujet de Mollie, disparu.

   ELLE NE VIT PAS OÙ VIVENT LES AUTRES. Une conversation liée à une prestation est un
   champ de la DEMANDE, et une purge « profil » ne touche pas aux demandes : elle reste.
   Une question générale, hors réservation, est un champ de la FICHE UTILISATEUR
   (`users/{uid}.support`) — et la fiche part dans les DEUX modes de purge. Le fil
   s'effaçait donc avec le compte, quelle que soit l'origine du départ, y compris une
   simple désinscription.

   OR C'EST EXACTEMENT LE FIL QU'ON VEUT GARDER : « la messagerie et les messages doivent
   rester, c'est une preuve en cas de litige ». Un échange sur un paiement refusé ou une
   inscription qui n'aboutit pas est précisément ce qu'on ressort des mois après.

   ON ARCHIVE AVANT D'EFFACER, dans une collection à part, en lecture ADMIN seulement.
   PAS DANS LE JOURNAL DES DÉPARTS : celui-ci se purge à quatre-vingt-dix jours, ce qui
   est le bon délai pour savoir qui est parti et le mauvais pour une pièce de litige.
   L'archive, elle, n'expire pas.

   BORNÉE, parce qu'un document Firestore plafonne à un mébioctet : les derniers messages,
   chacun tronqué. Un fil qui dépasserait ces bornes serait coupé par le DÉBUT, et l'on
   garde le nombre réel pour que la coupe se voie. */
/* CE BLOC A ÉTÉ RÉÉCRIT LE 12/10/2026, ET LA RAISON VAUT D'ÊTRE ÉCRITE ICI.
   Cette archive était prise AU MOMENT DE LA SUPPRESSION, et le commentaire de
   `journaliserDepart`, trois lignes plus bas, disait déjà pourquoi elle ne pouvait pas
   tenir : « les fiches ont pu être effacées AVANT nous ». Quand l'application supprime
   `users/{uid}` puis l'identifiant de connexion, `u` arrive VIDE et il n'y a plus rien à
   copier — silencieusement, et c'est le seul instant où la conversation était lisible.
   Une archive qui dépend du bon ordre de deux effacements n'est pas une archive.

   LA COPIE SE FAIT DÉSORMAIS À L'ÉCRITURE (`archiverMessagesSupport`, plus bas). Ce
   passage-ci reste comme FILET : il rattrape une conversation écrite avant que le
   déclencheur existe. Et il ne REMPLACE plus le tableau — il fusionne : l'archive ne
   peut plus rétrécir, ce qui est exactement le défaut qu'on corrige. */
const ARCHIVE_MSG_MAX = ARCH.ARCHIVE_MSG_MAX;
const ARCHIVE_TXT_MAX = ARCH.ARCHIVE_TXT_MAX;
async function archiverSupportGeneral(db, uid, u, a) {
  try {
    const brut = Array.isArray(u && u.support) ? u.support : [];
    if (!brut.length) return 0;
    const ref = db.collection('supportArchive').doc(uid);
    let deja = {};
    try { deja = (await ref.get()).data() || {}; } catch (_) {}
    const f = ARCH.fusionMessages(deja.support, brut, ARCHIVE_MSG_MAX);
    const qui = ARCH.identiteArchive(
      {name: (a && a.name) || (u && u.name), email: (u && u.email) || (a && a.email),
        role: (u && u.role) || ((a && a.name) ? 'artisan' : 'client')}, deja);
    await ref.set({
      uid: uid, nom: qui.nom, email: qui.email, role: qui.role,
      support: f.liste, nTotal: f.total, tronque: f.tronque, archiveLe: Date.now(),
    }, {merge: true});
    return f.liste.length;
  } catch (e) { console.warn('archiverSupportGeneral', e && e.message); return 0; }
}

/* LE DÉCLENCHEUR QUI REND LA PREUVE INDÉPENDANTE DU COMPTE.
   « Les messages … ont disparu de la console, je n'ai plus le moyen de prouver ce qu'elle
   m'a dit, cela ne doit plus se reproduire. »

   Chaque message de la messagerie générale est copié dans `supportArchive/{uid}` À LA
   SECONDE OÙ IL EST ÉCRIT. Après quoi, plus rien de ce que fait un compte — ni sa
   désinscription, ni un vidage depuis la console, ni une fiche perdue — ne peut retirer
   la pièce : la collection est en écriture INTERDITE au règlement, seul l'Admin SDK y
   entre, et l'on n'y enlève jamais rien.

   IL VOIT TOUTES LES ÉCRITURES DE `users` — un jeton de notification, une adresse, un
   jalon. Sortir tôt n'est donc pas une optimisation mais une exigence : sans
   `supportBouge`, chaque geste de chaque utilisateur du parc coûterait une lecture et une
   écriture de plus. Le test se fait sur ce qu'on a DÉJÀ EN MAIN (avant/après), sans
   toucher la base.

   ET L'ON N'ÉCRIT QUE S'IL Y A DU NEUF : la fusion dit combien de messages elle ajoute,
   zéro arrête tout. Sans cela, deux appareils qui réordonnent le tableau se renverraient
   des écritures sans fin — le défaut des deux appareils ouverts, sur une autre table. */
exports.archiverMessagesSupport = onDocumentWritten('users/{uid}', async (event) => {
  const avant = (event.data && event.data.before && event.data.before.exists) ? event.data.before.data() : null;
  const apres = (event.data && event.data.after && event.data.after.exists) ? event.data.after.data() : null;
  if (!ARCH.supportBouge(avant, apres)) return;
  const uid = (event.params && event.params.uid) || '';
  if (!uid) return;
  const db = getFirestore();
  try {
    const ref = db.collection('supportArchive').doc(uid);
    const deja = (await ref.get()).data() || {};
    const f = ARCH.fusionMessages(deja.support, apres.support, ARCHIVE_MSG_MAX);
    if (!f.ajoutes) return;
    const qui = ARCH.identiteArchive(apres, deja);
    await ref.set({
      uid: uid, nom: qui.nom, email: qui.email, role: qui.role,
      support: f.liste, nTotal: f.total, tronque: f.tronque, archiveLe: Date.now(),
    }, {merge: true});
    console.log('[supportArchive] ' + uid + ' +' + f.ajoutes + ' message(s), ' + f.liste.length + ' gard\u00e9(s)');
  } catch (e) { console.warn('archiverMessagesSupport', e && e.message); }
});

async function journaliserDepart(db, uid, origine, authUser) {
  try {
    let u = {}; let a = {};
    try { u = (await db.collection('users').doc(uid).get()).data() || {}; } catch (_) {}
    try { a = (await db.collection('artisans').doc(uid).get()).data() || {}; } catch (_) {}
    // Les fiches ont pu être effacées AVANT nous (l'application supprime ses documents
    // puis le compte) : le compte d'authentification, lui, nous parvient toujours.
    const au = authUser || {};
    const inscrit = (a.createdAt && a.createdAt.toMillis) ? a.createdAt.toMillis()
      : (u.createdAt && u.createdAt.toMillis) ? u.createdAt.toMillis()
      : (au.metadata && au.metadata.creationTime) ? Date.parse(au.metadata.creationTime) || 0 : 0;
    // AVANT D'ÉCRIRE LE JOURNAL : les deux fiches sont encore là, c'est le seul instant
    // où la conversation est lisible.
    const nArchive = await archiverSupportGeneral(db, uid, u, a);
    await db.collection('comptesSupprimes').doc(uid).set({
      supportArchive: nArchive,
      uid: uid,
      nom: String(a.name || u.name || au.displayName || '').slice(0, 80),
      email: String(u.email || a.email || au.email || '').slice(0, 200),
      role: String(u.role || (a.name ? 'artisan' : 'client')).slice(0, 20),
      // Où en était le dossier au moment du départ — c'est LA réponse à la question :
      // « attente » = il s'est désinscrit avant que je le valide.
      statut: String(a.status || '').slice(0, 20),
      avaitCandidature: !!a.name,
      metiers: Array.isArray(a.cats) ? a.cats.slice(0, 12) : [],
      inscritLe: inscrit,
      supprimeLe: Date.now(),
      origine: origine,          // console-total | console-profil | auth
      expireLe: Date.now() + JOURNAL_JOURS * 86400000,
    }, {merge: true});
    return true;
  } catch (e) { console.error('journaliserDepart ÉCHEC uid=' + uid + ' : ' + (e && e.message)); return false; }
}

async function purgerCompte(db, uid, mode, authUser, origine) {
  const bilan = {profils: 0, jetons: 0, demandes: 0, registre: 0, agenda: 0, auth: false};

  /* 0) ON NOTE LE DÉPART AVANT D'EFFACER — après, il ne resterait rien à noter.
        ET SI L'ON N'Y ARRIVE PAS, ON N'EFFACE RIEN. Cet appel avalait son erreur : une
        écriture refusée ou un réseau coupé laissait la purge continuer, et la personne
        disparaîtrait sans la moindre ligne — exactement ce qu'on cherche à rendre
        impossible. Un compte qui reste se resupprime ; un compte effacé sans trace, non.
        La levée remonte à l'appelant : la désinscription dit à la personne que ça n'a
        pas marché, la console le dit à l'éditeur, et les deux peuvent recommencer. */
  const inscrit0 = await journaliserDepart(db, uid, origine || (authUser ? 'auth' : ('console-' + mode)), authUser);
  if (!inscrit0) {
    throw new HttpsError('aborted',
      'Le départ n’a pas pu être inscrit au journal : rien n’a été effacé. Réessayez.');
  }

  // 1) FICHES DE PROFIL (toujours) — une par collection, l'uid EST l'identifiant.
  bilan.profils = await effacerDocs(['users', 'artisans', 'concierges']
    .map((c) => db.collection(c).doc(uid)));

  // 2) JETONS ET COMPTEURS liés à la personne (toujours) : Mollie, Google Agenda,
  //    numérotation de facture. Un compte purgé ne doit plus rien pouvoir signer.
  bilan.jetons = await effacerDocs(['mollieTokens', 'gcalTokens', 'counters']
    .map((c) => db.collection(c).doc(uid)));
  // Jetons dont l'identifiant est le jeton lui-même : on les retrouve par leur champ uid.
  for (const col of ['icalTokens', 'fcmOwners']) {
    try {
      const q = await db.collection(col).where('uid', '==', uid).get();
      bilan.jetons += await effacerDocs(q.docs.map((d) => d.ref));
    } catch (_) {}
  }

  // 3) COMMANDES, REGISTRE, AGENDA — mode 'total' seulement.
  if (mode === 'total') {
    const vues = new Set();
    for (const champ of ['clientUid', 'providerUid']) {
      try {
        const q = await db.collection('requests').where(champ, '==', uid).get();
        q.docs.forEach((d) => vues.add(d.id));
        bilan.demandes += await effacerRequetes(db, q.docs);
      } catch (_) {}
    }
    for (const reqId of vues) {
      bilan.registre += await effacerDocs([db.collection('ledger').doc(reqId),
        db.collection('ledgerSupprime').doc(reqId)]);
      bilan.agenda += await effacerDocs([db.collection('gcalEvents').doc(reqId)]);
    }
  }

  // 4) IDENTIFIANT DE CONNEXION (toujours, s'il existe encore). Volontairement EN
  //    DERNIER : si une étape précédente échouait, le compte resterait joignable
  //    plutôt que de laisser des données orphelines et inaccessibles.
  try { await getAuth().deleteUser(uid); bilan.auth = true; }
  catch (e) { if (!(e && e.code === 'auth/user-not-found')) throw e; }

  return bilan;
}

/**
 * selfDeleteAccount : SE DÉSINSCRIRE PASSE PAR LE SERVEUR, ET L'ORDRE COMPTE.
 *
 * « Je veux juste continuer de voir que ce prestataire a existé un jour, et voir qu'il a
 * lui-même décidé de partir ; la messagerie et les messages doivent rester, c'est une
 * preuve en cas de litige. » — l'éditeur, le 12/10/2026.
 *
 * L'APPLICATION EFFAÇAIT LES FICHES ELLE-MÊME, PUIS LE COMPTE. Quand le déclencheur
 * `onUserDeleted` se réveillait pour écrire le journal des départs, il lisait
 * `users/{uid}` et `artisans/{uid}` : deux documents qui n'existaient plus. Le journal
 * ne gardait donc que l'adresse e-mail, et sa ligne `role: a.name ? 'artisan' : 'client'`
 * répondait toujours CLIENT. Un prestataire parti de lui-même était inscrit comme un
 * client sans métier, sans état de dossier et sans candidature : introuvable, dans une
 * carte rangée sous « Clients ».
 *
 * ICI, ON JOURNALISE PUIS ON EFFACE, dans cet ordre, exactement comme la purge depuis la
 * console le fait déjà. Le serveur a tout sous les yeux au moment où il écrit.
 *
 * MODE « PROFIL », TOUJOURS. Une désinscription n'est pas une instruction d'effacer la
 * comptabilité : les demandes, le registre et LES MESSAGES restent. C'est ce qui permet
 * de dire qui a fait quoi, et de produire un échange en cas de litige. Seul l'admin peut
 * demander un effacement total, et seulement depuis sa console.
 *
 * ET L'ORIGINE EST DITE : « desinscription » n'est pas « auth ». La seconde couvre aussi
 * une suppression faite dans la console Firebase ; confondre les deux reviendrait à ne
 * pas savoir si la personne est partie d'elle-même.
 */
exports.selfDeleteAccount = onCall({timeoutSeconds: 300}, async (request) => {
  const uid = (request.auth && request.auth.uid) || '';
  if (!uid) throw new HttpsError('unauthenticated', 'Connectez-vous pour supprimer votre compte.');
  const who = (request.auth.token && request.auth.token.email) || '';
  // Même garde que la purge console : on ne se coupe pas la branche.
  if (who && who.toLowerCase() === ADMIN_EMAIL.toLowerCase()) {
    throw new HttpsError('failed-precondition', 'Le compte administrateur ne se supprime pas depuis l\'application.');
  }
  const bilan = await purgerCompte(getFirestore(), uid, 'profil', null, 'desinscription');
  console.log('Désinscription uid=' + uid + ' → ' + JSON.stringify(bilan));
  return {ok: true};
});

exports.adminPurgeAccount = onCall({timeoutSeconds: 300}, async (request) => {
  const who = (request.auth && request.auth.token && request.auth.token.email) || '';
  if (!who || who.toLowerCase() !== ADMIN_EMAIL.toLowerCase()) {
    throw new HttpsError('permission-denied', 'Réservé à l\'administrateur.');
  }
  const uid = String((request.data && request.data.uid) || '').trim().slice(0, 128);
  const mode = ((request.data && request.data.mode) === 'total') ? 'total' : 'profil';
  if (!uid) throw new HttpsError('invalid-argument', 'Compte à purger manquant.');
  if (uid === (request.auth && request.auth.uid)) {
    throw new HttpsError('failed-precondition', 'Vous ne pouvez pas purger votre propre compte administrateur.');
  }
  const db = getFirestore();
  const bilan = await purgerCompte(db, uid, mode);
  console.log('Purge ' + mode + ' uid=' + uid + ' → ' + JSON.stringify(bilan));
  return bilan;
});

/**
 * onUserDeleted : LA CONSOLE SUIT, QUELLE QUE SOIT L'ORIGINE. Supprimer un compte
 * depuis l'onglet Authentication de Firebase n'efface QUE l'identifiant de connexion :
 * les fiches Firestore survivaient, et la console admin continuait de les afficher —
 * avec, à la réinscription, une seconde fiche portant la même adresse.
 * Ce déclencheur n'existe pas en v2 : on emprunte l'ancienne interface, qui cohabite
 * sans problème. Nettoyage de PROFIL uniquement : une suppression faite dans la console
 * Firebase n'est pas une instruction d'effacer la comptabilité.
 */
exports.onUserDeleted = require('firebase-functions/v1')
  .region('europe-west1').auth.user().onDelete(async (user) => {
    try {
      const bilan = await purgerCompte(getFirestore(), user.uid, 'profil', user);
      console.log('Compte supprimé (Authentication) uid=' + user.uid + ' → ' + JSON.stringify(bilan));
    } catch (e) { console.warn('onUserDeleted', e); }
  });
