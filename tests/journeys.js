/* Tests de parcours Ti-Services — harnais SANS framework (node + playwright-core).
 *
 * POURQUOI : les régressions récentes (verrou paiement, boutons de connexion,
 * formulaire d'inscription…) n'étaient détectables qu'en déroulant les VRAIS
 * parcours. Ce harnais ouvre l'app en local (Firebase bloqué → mode simulation),
 * clique comme un utilisateur et vérifie ce qui s'affiche. Il DOIT passer avant
 * tout déploiement (verrou dans le workflow GitHub Actions).
 *
 * Usage : node tests/journeys.js   (code de sortie ≠ 0 si un test échoue)
 */
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright-core');

const INDEX = 'file://' + path.resolve(__dirname, '..', 'index.html');
/* ON CLIQUE CE QUI EST VISIBLE. Plusieurs boutons de l'accueil existent EN DEUX
   exemplaires — un dans la coquille servie, un dans la vue rendue — et le sélecteur
   prenait le premier venu, c'est-à-dire le caché : le harnais s'arrêtait à l'épreuve 3
   depuis assez longtemps pour que plus personne ne le lance, et aucun workflow ne
   l'appelle. Un utilisateur, lui, clique forcément celui qu'il voit. */
const clic = (page, sel, opts) => page.locator(sel + ':visible').first().click(opts);
// Chromium : chemin pré-provisionné (environnement local) sinon celui de Playwright (CI).
const LOCAL_CHROMIUM = '/opt/pw-browsers/chromium';
const launchOpts = { headless: true };
if (fs.existsSync(LOCAL_CHROMIUM)) launchOpts.executablePath = LOCAL_CHROMIUM;

let failures = 0;
function ok(cond, label) {
  if (cond) { console.log('  ✓ ' + label); }
  else { failures++; console.log('  ✗ ÉCHEC : ' + label); }
}

async function newPage(browser, errs) {
  // Locale française forcée : l'app se traduit toute seule selon la langue du
  // navigateur, et les assertions du harnais sont écrites en français.
  const ctx = await browser.newContext({ locale: 'fr-FR' });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errs.push('PAGEERR: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errs.push('CONSOLE: ' + m.text()); });
  // Aucun appel réseau vers Firebase/Google : l'app démarre en mode simulation locale.
  await page.route('**/*', (route) => {
    const u = route.request().url();
    if (/gstatic|googleapis|firebase|firebaseio|cloudfunctions/.test(u)) return route.abort();
    return route.continue();
  });
  await page.goto(INDEX, { waitUntil: 'load', timeout: 30000 });
  await page.waitForTimeout(1800);
  // Parcours vécus DANS l'application installée : on se déclare installé, sinon la
  // barrière d'installation (depuis le site, on ne peut qu'installer) prend la main sur
  // tous les écrans de compte. Cette barrière est vérifiée à part, dans test-porte.js.
  await page.evaluate(() => { const vrai = window.matchMedia;
    window.matchMedia = function (q) { return /display-mode:\s*standalone/.test(q)
      ? { matches: true, addEventListener: function () {}, addListener: function () {} } : vrai.call(window, q); }; });
  return page;
}
function realErrors(errs) {
  return errs.filter((e) => !/net::ERR|Failed to load resource|firebase|firestore|ERR_FAILED/i.test(e));
}

(async () => {
  const browser = await chromium.launch(launchOpts);

  // ── Test 1 : démarrage sain ────────────────────────────────────────────────
  console.log('Test 1 — démarrage');
  {
    const errs = [];
    const page = await newPage(browser, errs);
    const len = await page.evaluate(() => document.body.innerHTML.length);
    ok(len > 100000, 'app rendue (' + len + ' caractères)');
    ok(realErrors(errs).length === 0, 'aucune erreur JS (' + realErrors(errs).join(' | ').slice(0, 200) + ')');
    await page.close();
  }

  // ── Test 2 : accueil — deux CTA, et « Je cherche un service » OUVRE LES PRESTATIONS ─
  //
  // CES DEUX ASSERTIONS ÉNONÇAIENT L'ANCIENNE RÈGLE, et c'est le bon signal. Elles
  // exigeaient l'ABSENCE du mode invité : « bouton découverte sans compte retiré ».
  // La demande de l'éditeur l'a renversé — « quand on clique sur Je cherche un service,
  // plutôt que tomber sur la page de création de compte, on tombe directement sur la
  // page d'accueil où on peut choisir la prestation ». Le compte n'est plus demandé pour
  // REGARDER, il l'est pour COMMANDER, et la commande configurée survit à sa naissance.
  //
  // CE QUI SE MESURE DONC MAINTENANT : une seule porte sous ces mots-là, elle mène aux
  // prestations, et la création de compte reste à un geste depuis cet écran — avec son
  // bouton Google, que les deux anciennes assertions gardaient à juste titre.
  console.log('Test 2 — création de compte');
  {
    const errs = [];
    const page = await newPage(browser, errs);
    ok(await page.$('[data-act="enter-guest"]'), 'bouton « Je cherche un service » présent');
    ok(await page.$('[data-act="go-artisan-signup"]'), 'bouton « Je propose un service » présent');
    ok(!(await page.$('[data-act="onb-start"]')),
      'et il n\'y a plus DEUX portes sous les mêmes mots (onb-start retiré)');
    // La porte mène aux prestations, pas au formulaire.
    await clic(page, '[data-act="enter-guest"]');
    await page.waitForTimeout(700);
    const accueil = await page.evaluate(() => document.body.innerText);
    ok(/service|servi/i.test(accueil) && (await page.$$('[data-svc]')).length >= 5,
      'les prestations s\'ouvrent sans compte (' + (await page.$$('[data-svc]')).length + ' métiers)');
    // Et la création de compte est à un geste depuis là : Google DOIT y être proposé.
    await clic(page, '[data-act="guest-signup"]');
    await page.waitForTimeout(700);
    let txt = await page.evaluate(() => document.body.innerText);
    ok(/Créer mon compte/.test(txt), 'écran infos de création affiché');
    ok(!!(await page.$('[data-act="google-client"]')), 'Google proposé à la création de compte');
    // Connexion : le bouton Google DOIT y être.
    const loginBtn = await page.$('[data-act="show-login"]');
    ok(!!loginBtn, 'lien « Se connecter » présent');
    if (loginBtn) {
      await loginBtn.click();
      await page.waitForTimeout(700);
      txt = await page.evaluate(() => document.body.innerText);
      ok(/Continuer avec Google/.test(txt), 'Google présent sur l\'écran de connexion');
      ok(!!(await page.$('[data-loginform]')) || /Mot de passe/i.test(txt), 'formulaire de connexion affiché');
    }
    ok(realErrors(errs).length === 0, 'aucune erreur JS (' + realErrors(errs).join(' | ').slice(0, 220) + ')');
    await page.close();
  }

  // ── Test 3 : inscription prestataire e-mail — compte court → profil en 4 étapes ──
  console.log('Test 3 — inscription prestataire (compte court + étapes)');
  {
    const errs = [];
    const page = await newPage(browser, errs);
    await clic(page, '[data-act="go-artisan-signup"]');
    await page.waitForTimeout(700);
    const kind = await page.$('[data-act="signup-kind:artisan"]');
    if (kind) { await kind.click(); await page.waitForTimeout(700); }
    // Écran d'entrée MINIMAL : juste de quoi créer le compte + option Google.
    ok(await page.$('[data-pf="name"]'), 'champ nom présent');
    ok(await page.$('[data-pf="email"]'), 'champ e-mail présent');
    ok(await page.$('[data-act="google-pro"]'), 'option Google présente');
    ok(!(await page.$('[data-pf="siret"]')), 'SIRET PAS demandé à l’entrée (repoussé au profil)');
    // Créer le compte (démo) → on entre en brouillon avec la checklist.
    await page.fill('[data-pf="name"]', 'Léa Artisan');
    await page.fill('[data-pf="email"]', 'lea@test.fr');
    await page.fill('[data-pf="password"]', 'azerty');
    await page.fill('[data-pf="password2"]', 'azerty');
    await clic(page, '[data-act="pro-account-create"]'); await page.waitForTimeout(700);
    const hub = await page.evaluate(() => document.body.innerText);
    ok(/Bienvenue Léa/.test(hub), 'brouillon : accueil « Bienvenue » après création');
    ok(/0\/4|1\/4/.test(hub), 'brouillon : compteur d’étapes');
    // Ouvrir l'étape Identité → les mentions société (forme/RCS) sont là.
    await clic(page, '[data-act="draft-step:id"]'); await page.waitForTimeout(600);
    ok(await page.$('[data-pf="siret"]'), 'étape Identité : champ SIRET présent');
    ok(await page.$('[data-pf="legalForm"]'), 'étape Identité : forme juridique (société)');
    ok(await page.$('[data-pf="rcsCity"]'), 'étape Identité : ville RCS (société)');
    ok(await page.$('[data-pf="refCode"]'), 'étape Identité : code de parrainage');
    const micro = await page.$('[data-pstatustype="micro"]');
    ok(!!micro, 'segment micro-entreprise présent');
    if (micro) {
      await micro.click();
      await page.waitForTimeout(500);
      ok(!(await page.$('[data-pf="legalForm"]')), 'mentions société masquées en micro-entreprise');
    }
    ok(realErrors(errs).length === 0, 'aucune erreur JS (' + realErrors(errs).join(' | ').slice(0, 220) + ')');
    await page.close();
  }

  // ── Test 4 : inscription via Google proposée côté client ET prestataire ─────
  console.log('Test 4 — inscription via Google (client & prestataire)');
  {
    const errs = [];
    const page = await newPage(browser, errs);
    // Le mode invité EST la porte de l'accueil (voir Test 2) : on la prend, puis on
    // demande la création de compte depuis les prestations.
    ok(!!(await page.$('[data-act="enter-guest"]')), 'accueil : la porte invité est là');
    // Client : Google proposé sur l'écran de création.
    await clic(page, '[data-act="enter-guest"]');
    await page.waitForTimeout(600);
    await clic(page, '[data-act="guest-signup"]');
    await page.waitForTimeout(700);
    ok(!!(await page.$('[data-act="google-client"]')), 'Google proposé à l’inscription client');
    ok(realErrors(errs).length === 0, 'aucune erreur JS (client)');
    await page.close();
    // Prestataire : Google proposé sur le formulaire de candidature.
    const page2 = await newPage(browser, errs);
    await clic(page2, '[data-act="go-artisan-signup"]');
    await page2.waitForTimeout(700);
    const kind = await page2.$('[data-act="signup-kind:artisan"]');
    if (kind) { await kind.click(); await page2.waitForTimeout(700); }
    ok(!!(await page2.$('[data-act="google-pro"]')), 'Google proposé à l’inscription prestataire');
    ok(realErrors(errs).length === 0, 'aucune erreur JS (prestataire)');
    await page2.close();
  }

  // ── Test 5 : point GPS OBLIGATOIRE avant de confirmer une commande à domicile ─
  console.log('Test 5 — point GPS obligatoire');
  {
    const errs = [];
    // Contexte avec géoloc autorisée + position fixée : « Enregistrer le point GPS » résout
    // immédiatement (sinon, sans permission, getCurrentPosition reste en attente en headless).
    const gctx = await browser.newContext({ locale: 'fr-FR', permissions: ['geolocation'], geolocation: { latitude: 17.9, longitude: -62.83 } });
    const page = await gctx.newPage();
    page.on('pageerror', (e) => errs.push('PAGEERR: ' + e.message));
    await page.route('**/*', (route) => {
      const u = route.request().url();
      if (/gstatic|googleapis|firebase|firebaseio|cloudfunctions/.test(u)) return route.abort();
      return route.continue();
    });
    await page.goto(INDEX, { waitUntil: 'load', timeout: 30000 });
    await page.waitForTimeout(1800);
    // Cette section ouvre sa propre page : même déclaration « application installée ».
    await page.evaluate(() => { const vrai = window.matchMedia;
      window.matchMedia = function (q) { return /display-mode:\s*standalone/.test(q)
        ? { matches: true, addEventListener: function () {}, addListener: function () {} } : vrai.call(window, q); }; });
    // Création de compte (démo) → l'accueil client (aucune adresse enregistrée).
    // La création de compte se demande depuis les prestations : une seule porte sur
    // l'accueil (« enter-guest »), puis « Créer un compte ».
    await clic(page, '[data-act="enter-guest"]'); await page.waitForTimeout(400);
    await clic(page, '[data-act="guest-signup"]'); await page.waitForTimeout(500);
    await page.fill('[data-cf="prenom"]', 'Jean'); await page.fill('[data-cf="nom"]', 'Test');
    await page.fill('[data-cf="email"]', 'jean@test.fr');
    await page.fill('[data-cf="password"]', 'azerty');
    await page.fill('[data-cf="password2"]', 'azerty');
    await clic(page, '[data-act="toggle-cterms"]'); await page.waitForTimeout(150);
    await clic(page, '[data-act="finish-onboard"]'); await page.waitForTimeout(600);
    ok(/Bonjour|Bonsoir/i.test(await page.evaluate(() => document.body.innerText)), 'compte créé → accueil client');
    // Commande d'un service à domicile → écran de configuration (adresse ponctuelle, sans GPS).
    const svc = await page.$('[data-svc="menage"]'); ok(!!svc, 'tuile Ménage présente');
    if (svc) { await svc.click(); await page.waitForTimeout(500); }
    // Confirmer SANS point GPS doit être BLOQUÉ (on reste sur la configuration).
    await clic(page, '[data-cfg="confirm"]'); await page.waitForTimeout(400);
    ok(/obligatoire/i.test(await page.evaluate(() => document.body.innerText)), 'blocage : « obligatoire » sans GPS');
    ok(!!(await page.$('[data-cfg="confirm"]')), 'toujours sur la configuration (commande non envoyée)');
    /* POSER LE POINT GPS → la commande avance. Le bouton s'appelait « Enregistrer le
       point GPS » et portait `data-cfg="geoloc"` ; depuis qu'on peut aussi poser le
       point SANS être sur place, il y en a deux — « Je suis sur place » (`cfg-geoloc`)
       et « Placer sur la carte ». L'épreuve suivait l'ancien identifiant et ne trouvait
       plus rien : elle a rougi en silence pendant tout ce temps, parce que ce harnais
       n'était plus lancé par personne. */
    const geo = await page.$('[data-act="cfg-geoloc"]');
    ok(!!geo, 'bouton « Je suis sur place » présent');
    ok(!!(await page.$('[data-act="pose-pt"], [data-cfg="pose-pt"], [data-act="cfg-pose"]'))
      || /Placer sur la carte/.test(await page.evaluate(() => document.body.innerText)),
      'et l’autre voie, « Placer sur la carte », pour qui n’y est pas');
    if (geo) { await geo.click(); await page.waitForTimeout(900); }
    await clic(page, '[data-cfg="confirm"]'); await page.waitForTimeout(600);
    ok(!(await page.$('[data-cfg="confirm"]')), 'GPS enregistré → la commande est acceptée');
    ok(realErrors(errs).length === 0, 'aucune erreur JS (' + realErrors(errs).join(' | ').slice(0, 220) + ')');
    await page.close(); await gctx.close();
  }

  // ── Test 6 : parrainage — code prérempli depuis un lien ?parrain= ────────────
  console.log('Test 6 — parrainage : préremplissage du code');
  {
    const errs = [];
    const ctx = await browser.newContext({ locale: 'fr-FR' });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errs.push('PAGEERR: ' + e.message));
    await page.route('**/*', (route) => {
      const u = route.request().url();
      if (/gstatic|googleapis|firebase|firebaseio|cloudfunctions/.test(u)) return route.abort();
      return route.continue();
    });
    await page.goto(INDEX + '?parrain=kevin-8a3f', { waitUntil: 'load', timeout: 30000 });
    await page.waitForTimeout(1800);
    // Cette section ouvre sa propre page : même déclaration « application installée ».
    await page.evaluate(() => { const vrai = window.matchMedia;
      window.matchMedia = function (q) { return /display-mode:\s*standalone/.test(q)
        ? { matches: true, addEventListener: function () {}, addListener: function () {} } : vrai.call(window, q); }; });
    await clic(page, '[data-act="go-artisan-signup"]'); await page.waitForTimeout(600);
    const kind = await page.$('[data-act="signup-kind:artisan"]');
    if (kind) { await kind.click(); await page.waitForTimeout(600); }
    // Créer le compte (démo) puis ouvrir l'étape Identité : le code parrain y est prérempli.
    await page.fill('[data-pf="name"]', 'Léa Artisan');
    await page.fill('[data-pf="email"]', 'lea@test.fr');
    await page.fill('[data-pf="password"]', 'azerty');
    await page.fill('[data-pf="password2"]', 'azerty');
    await clic(page, '[data-act="pro-account-create"]'); await page.waitForTimeout(600);
    await clic(page, '[data-act="draft-step:id"]'); await page.waitForTimeout(500);
    const val = await page.$eval('[data-pf="refCode"]', (el) => el.value).catch(() => null);
    ok(val === 'KEVIN-8A3F', 'code de parrainage prérempli en majuscules depuis le lien');
    ok(realErrors(errs).length === 0, 'aucune erreur JS (' + realErrors(errs).join(' | ').slice(0, 220) + ')');
    await page.close(); await ctx.close();
  }

  // ── Test 7 : Épilation définitive — catalogue Carma + « chez le prestataire » ─
  console.log('Test 7 — épilation définitive (chez le prestataire)');
  {
    const errs = [];
    const page = await newPage(browser, errs);
    // Création de compte (démo) → accueil client.
    // La création de compte se demande depuis les prestations : une seule porte sur
    // l'accueil (« enter-guest »), puis « Créer un compte ».
    await clic(page, '[data-act="enter-guest"]'); await page.waitForTimeout(400);
    await clic(page, '[data-act="guest-signup"]'); await page.waitForTimeout(500);
    await page.fill('[data-cf="prenom"]', 'Zoé'); await page.fill('[data-cf="nom"]', 'Test');
    await page.fill('[data-cf="email"]', 'zoe@test.fr');
    await page.fill('[data-cf="password"]', 'azerty');
    await page.fill('[data-cf="password2"]', 'azerty');
    await clic(page, '[data-act="toggle-cterms"]'); await page.waitForTimeout(150);
    await clic(page, '[data-act="finish-onboard"]'); await page.waitForTimeout(600);
    // Catégorie Beauté → tuile Épilation définitive.
    await clic(page, '[data-catopen="beaute"]'); await page.waitForTimeout(400);
    const tile = await page.$('[data-svc="epilationdef"]');
    ok(!!tile, 'tuile « Épilation définitive » dans Beauté');
    if (tile) { await tile.click(); await page.waitForTimeout(600); }
    let body = await page.evaluate(() => document.body.innerText);
    ok(/épilation définitive/i.test(body), 'écran de commande ouvert');
    // Catalogue repris tel quel (zones, combinés, packs).
    ok(/Aisselles/.test(body) && /Maillot complet/.test(body), 'actes « zones » présents');
    ok(/Pack 6 séances/.test(body) && /1[  ]?680|1680/.test(body.replace(/ | /g, '')), 'packs 6 séances présents (1 680 €)');
    /* LIEU IMPOSÉ CHEZ LE PRESTATAIRE. L'écran disait « Chez le prestataire » ; il NOMME
       désormais le local du métier — « institut » pour une épilation définitive, « salon
       de massage » pour un massage — et promet l'adresse exacte à l'acceptation. C'est
       plus précis, et l'épreuve suivait encore l'ancienne formule. */
    ok(/vous vous rendez|institut|salon|studio/i.test(body),
      'l’écran nomme le local où le client se rend');
    ok(/adresse exacte s’affiche dès qu’il accepte|adresse exacte s'affiche dès qu'il accepte/.test(body),
      'et promet l’adresse exacte dès l’acceptation');
    ok(!(await page.$('[data-loc="domicile"]')), 'aucun choix de lieu (salon imposé)');
    /* « Adresse de la prestation » était le libellé du champ ; depuis que l'écran est
       rangé par question, c'est le TITRE de la carte qui le porte — et il n'apparaît
       que hors salon. Chercher l'ancien libellé rendait l'assertion toujours vraie,
       donc muette : on cherche ce qui est rendu aujourd'hui. */
    ok(!/Adresse exacte/.test(body) && !(await page.$('[data-addr]')),
      'aucune adresse client demandée');
    ok(!/Enregistrer le point GPS/.test(body), 'aucun point GPS demandé');
    // Cocher un acte → le total suit ; la confirmation passe SANS GPS.
    await clic(page, '[data-actpick="ed_aiss"]'); await page.waitForTimeout(300);
    body = await page.evaluate(() => document.body.innerText);
    ok(/70/.test(body), 'acte « Aisselles » coché (70 €)');
    await clic(page, '[data-cfg="confirm"]'); await page.waitForTimeout(600);
    body = await page.evaluate(() => document.body.innerText);
    ok(!/obligatoire/i.test(body), 'aucun blocage GPS pour une prestation en salon');
    ok(realErrors(errs).length === 0, 'aucune erreur JS (' + realErrors(errs).join(' | ').slice(0, 220) + ')');
    await page.close();
  }

  await browser.close();
  if (failures) { console.log('\n' + failures + ' échec(s) — DÉPLOIEMENT À BLOQUER'); process.exit(1); }
  console.log('\nTous les parcours passent ✓');
})().catch((e) => { console.error('HARNAIS EN ÉCHEC', e); process.exit(2); });
