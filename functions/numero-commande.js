'use strict';
/* LE NUMÉRO DE COMMANDE — module PUR : aucune base, aucun réseau, aucun hasard propre (les
   octets aléatoires se reçoivent, tirés par crypto.randomBytes chez l'appelant).

   « Nos commandes n'ont pas de numéro de commande ; en cas de litige aucun numéro ne peut
   être transmis et c'est très problématique. Les numéros sont donnés de manière aléatoire
   pour ne pas deviner un ordre. » — l'éditeur, le 29/12/2026.

   ALÉATOIRE, PAS SÉQUENTIEL. Un numéro qui se suit dirait combien de commandes passent par
   Ti-Services, et permettrait d'en deviner une autre. Le numéro de FACTURE, lui, reste
   séquentiel par prestataire : c'est la loi (art. 242 nonies A du CGI) ; les deux ne se
   confondent pas.

   LISIBLE AU TÉLÉPHONE. Sept signes en deux groupes, « TS-K7P-4QXM », pris dans un alphabet
   sans les signes qu'on confond à l'oral ou à l'écran (0/O, 1/I/L, 2/Z, 5/S, 8/B) : un
   client le dicte sans qu'on lui fasse répéter. 25 signes, 7 positions : 6,1 milliards de
   numéros. L'unicité ne repose pas sur ce nombre : l'appelant réserve chaque numéro par un
   document à son nom, créé dans une transaction, et retire au sort s'il est pris.

   SANS BIAIS. Un octet vaut 0 à 255 ; le prendre « modulo 25 » favoriserait les six
   premiers signes. On écarte donc les octets de 250 à 255 (250 = 10 × 25). */
const ALPHABET = 'ACDEFGHJKMNPQRTUVWXY34679';
const LONGUEUR = 7;
const MOTIF = new RegExp('^TS-[' + ALPHABET + ']{3}-[' + ALPHABET + ']{4}$');

function numeroDepuisOctets(octets) {
  const s = [];
  for (const b of (octets || [])) {
    const n = Number(b);
    if (!(n >= 0 && n < 250)) continue;
    s.push(ALPHABET[n % 25]);
    if (s.length === LONGUEUR) break;
  }
  if (s.length < LONGUEUR) return null;
  return 'TS-' + s.slice(0, 3).join('') + '-' + s.slice(3).join('');
}
function numeroValide(n) { return MOTIF.test(String(n || '')); }
/* Ce qu'on tape dans une recherche : minuscules, espaces, tirets oubliés. On compare sans
   le « TS » ni les tirets. */
function cleRecherche(q) { return String(q || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^TS/, ''); }

module.exports = {ALPHABET, LONGUEUR, numeroDepuisOctets, numeroValide, cleRecherche};
