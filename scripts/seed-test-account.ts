/**
 * Crée (ou confirme) un compte de test prêt à l'emploi, pour se connecter
 * directement au prototype sans passer par le cycle OTP par SMS.
 *
 * Ce script appelle directement le service `registerUser()` — la même
 * fonction qu'utilise la vraie route POST /auth/register — mais sans passer
 * par un ticket OTP, puisqu'il tourne en local avec un accès direct à la
 * base. La route HTTP réelle, elle, continue d'exiger un OTP valide pour
 * absolument tout le monde : ce script est un outil de développement, pas
 * une porte dérobée dans l'application.
 *
 * AUCUN CODE PIN N'EST ÉCRIT DANS CE FICHIER — et il ne faut jamais en
 * remettre. Le dépôt est public : un code écrit ici est un code publié sur
 * Internet, pour un compte joignable depuis Internet. C'est exactement ce qui
 * s'est produit jusqu'au 6 décembre 2026, où une constante `TEST_PIN` en clair
 * protégeait un compte contenant de vraies données.
 *
 * Le code vient donc de l'environnement, ou il est tiré au hasard et affiché
 * une seule fois, à vous de le noter.
 *
 * Idempotent : si le compte existe déjà (même numéro), le script se contente
 * de le signaler. Il n'affiche alors AUCUN code : celui enregistré en base est
 * une empreinte argon2id, personne ne peut le relire — ni ce script, ni nous.
 *
 * Usage :
 *   npm run seed:test-account                     (code tiré au hasard)
 *   SEED_TEST_PIN=482913 npm run seed:test-account (code choisi)
 *   SEED_TEST_PHONE=+237690000042 npm run seed:test-account
 *
 * (nécessite que .env pointe vers une base où les migrations ont été
 * appliquées — voir README §5)
 */
import { randomInt } from "node:crypto";
import { pool } from "../src/db/pool.js";
import { registerUser, findUserByPhone } from "../src/services/userService.js";
import { isWeakPin } from "../src/lib/crypto.js";

const TEST_PHONE = process.env.SEED_TEST_PHONE ?? "+237690000099";
const TEST_FIRST_NAME = "Compte";
const TEST_LAST_NAME = "Test";
const TEST_PROFILE_TYPE = "salarie";

/**
 * Tire un code à six chiffres que le serveur acceptera. On réutilise
 * `isWeakPin()` — la fonction même qui refuse les codes faibles à
 * l'inscription — plutôt que de redéfinir ici une idée approximative de ce
 * qu'est un bon code : les deux ne pourraient que diverger.
 */
function pinAleatoire(): string {
  for (let essai = 0; essai < 100; essai += 1) {
    const candidat = String(randomInt(0, 1_000_000)).padStart(6, "0");
    if (!isWeakPin(candidat)) return candidat;
  }
  throw new Error("Impossible de tirer un code acceptable (cas improbable)");
}

function resoudrePin(): { pin: string; choisi: boolean } {
  const fourni = process.env.SEED_TEST_PIN?.trim();
  if (fourni) {
    if (!/^\d{6}$/.test(fourni)) {
      throw new Error("SEED_TEST_PIN doit faire exactement six chiffres.");
    }
    if (isWeakPin(fourni)) {
      throw new Error("SEED_TEST_PIN est trop simple — le serveur le refuserait aussi.");
    }
    return { pin: fourni, choisi: true };
  }
  return { pin: pinAleatoire(), choisi: false };
}

async function main() {
  const existing = await findUserByPhone(TEST_PHONE);

  if (existing) {
    // eslint-disable-next-line no-console
    console.log(
      [
        "[seed] Le compte de test existe déjà, rien à créer.",
        "",
        `  Téléphone : ${TEST_PHONE}`,
        "",
        "  Son code n'est pas affichable : la base ne contient qu'une empreinte",
        "  argon2id, irréversible par construction. Si vous l'avez perdu, passez",
        "  par la récupération par SMS de l'application, ou supprimez la ligne",
        "  correspondante dans `users` et relancez ce script.",
      ].join("\n"),
    );
    return;
  }

  const { pin, choisi } = resoudrePin();

  const { user } = await registerUser({
    phoneE164: TEST_PHONE,
    firstName: TEST_FIRST_NAME,
    lastName: TEST_LAST_NAME,
    profileTypeCode: TEST_PROFILE_TYPE,
    pin,
    device: { fingerprint: "seed-script-initial-device", name: "Compte de test (seed)", platform: "web" },
    ip: null,
  });

  // eslint-disable-next-line no-console
  console.log(
    [
      "[seed] Compte de test créé avec succès.",
      "",
      `  Téléphone : ${user.phone}`,
      `  Profil    : ${TEST_PROFILE_TYPE}`,
      "",
      choisi
        ? "  Code : celui que vous avez passé dans SEED_TEST_PIN."
        : `  Code : ${pin}   <-- tiré au hasard, AFFICHÉ UNE SEULE FOIS, notez-le.`,
      "",
      "  Connectez-vous avec ces identifiants sur l'écran de connexion de",
      "  l'application. Le compte n'a aucune donnée : vous partez d'un tableau",
      "  de bord vide.",
    ].join("\n"),
  );
}

main()
  .catch((err) => {
    // eslint-disable-next-line no-console
    console.error("[seed] Échec :", err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
