# POOSSER — Référence API d'authentification

Base URL : `/auth`. Toutes les requêtes et réponses sont en JSON. Les endpoints marqués
🔒 exigent un `Authorization: Bearer <accessToken>` valide. Les endpoints marqués 🔒🔒
exigent en plus un step-up token valide (voir `POST /auth/step-up`).

Convention d'erreur commune :

```json
{ "error": { "code": "OTP_INVALID", "message": "Code invalide ou expiré." } }
```

Les messages sont toujours résolus depuis `src/i18n/*.json` selon la langue du client, et
**jamais** formulés de façon à révéler si un numéro de téléphone est enregistré ou non
(§18 du cahier des charges).

---

## POST /auth/request-otp

Demande l'envoi d'un code OTP à un numéro de téléphone.

- **Paramètres (body)** : `{ phone: string, purpose: "registration" | "account_recovery" }`
- **Validation** : `phone` doit être un numéro international valide (libphonenumber-js,
  aucun indicatif pays supposé) ; `purpose` doit être l'une des deux valeurs autorisées.
- **Réponse 200** : `{ expiresInSeconds: 300, retryAfterSeconds: 60 }` — **toujours** la
  même forme, que le numéro soit déjà enregistré ou non, et que `purpose` soit cohérent
  avec l'état réel du compte ou non.
- **Erreurs** : `400 VALIDATION_ERROR` (numéro invalide), `429 RATE_LIMITED` (avec
  `retryAfterSeconds`).
- **Règles de sécurité** : rate limit par téléphone (3/15 min) et par IP (10/heure) ;
  cooldown de renvoi de 60 s ; invalide tout challenge actif précédent pour ce couple
  `(phone, purpose)` ; le code n'est jamais renvoyé dans la réponse HTTP ; pour
  `purpose="account_recovery"` sur un numéro non enregistré, **aucun SMS n'est envoyé**
  mais la réponse est identique (anti-énumération).

## POST /auth/verify-otp

Vérifie le code reçu par SMS.

- **Paramètres** : `{ phone: string, purpose: string, code: string(6) }`
- **Validation** : code = exactement 6 chiffres.
- **Réponse 200** : `{ otpVerificationTicket: string, expiresInSeconds: 600 }` — un JWT
  courte-durée attestant que ce téléphone vient d'être vérifié pour ce `purpose`.
- **Erreurs** : `400 OTP_INVALID` (code faux, expiré, déjà consommé, ou aucun challenge
  actif), `429 RATE_LIMITED` (trop de vérifications). Inscription, une fois le bon code
  tapé : `409 PHONE_ALREADY_REGISTERED`, ou `409 EMAIL_ALREADY_REGISTERED` avec
  `details.phoneEnding` (3 derniers chiffres du numéro du compte lié à cette adresse).
- **Règles de sécurité** : comparaison via `argon2.verify` (jamais en clair) ; incrémente
  `attempts` à chaque échec, le challenge est définitivement invalidé après
  `max_attempts` (5) ; message d'erreur identique quel que soit le motif exact de
  l'échec, pour ne pas aider un attaquant à distinguer « mauvais code » de « compte
  inexistant ».

## POST /auth/register

Crée le compte après vérification du téléphone. Connexion automatique.

- **Paramètres** : `{ otpVerificationTicket, firstName, lastName, displayName?, email?, profileTypeCode, pin: string(6), pinConfirmation: string(6), device: { fingerprint, name, platform } }`
- **Validation** : ticket signé avec `purpose="registration"`, non expiré, non déjà
  consommé ; prénom/nom non vides (bornés en longueur) ; `profileTypeCode` doit exister
  dans `profile_types` et être actif ; email optionnel mais si fourni, syntaxiquement
  valide et unique ; `pin === pinConfirmation` ; PIN rejeté s'il est une séquence
  triviale (`123456`, `654321`, chiffre répété `xxxxxx`, séquence strictement croissante
  ou décroissante) — liste complète dans `src/lib/crypto.ts::WEAK_PIN_PATTERNS`.
- **Réponse 201** : `{ user: {...}, accessToken, refreshToken, expiresIn }`
- **Erreurs** : `400 VALIDATION_ERROR`, `400 OTP_TICKET_INVALID`, `409 PHONE_ALREADY_REGISTERED`,
  `400 PIN_TOO_WEAK`.
- **Règles de sécurité** : toute la création (users + user_profiles + devices + session)
  se fait dans **une seule transaction SQL** ; le PIN est haché avec les paramètres
  Argon2id renforcés (§5 ARCHITECTURE.md) avant tout `INSERT` ; le ticket OTP est
  marqué consommé pour empêcher un rejeu.

## POST /auth/login

Connexion normale : téléphone + PIN.

- **Paramètres** : `{ phone, pin, device: { fingerprint, name, platform } }`
- **Réponse 200** : `{ user, accessToken, refreshToken, expiresIn, newDevice: boolean }`
- **Erreurs** : `401 INVALID_CREDENTIALS` (numéro inconnu **ou** PIN faux — volontairement
  fusionnés), `423 ACCOUNT_LOCKED` (verrou temporaire actif, avec `retryAfterSeconds`),
  `429 RATE_LIMITED`.
- **Règles de sécurité** : si le numéro n'existe pas, une vérification Argon2 factice
  contre un hash fixe est tout de même exécutée pour que le temps de réponse ne trahisse
  pas l'existence du compte ; 5 échecs en 15 min déclenchent un verrou temporaire
  (`devices.pin_locked_until` depuis un appareil déjà connu du compte, sinon
  `users.pin_locked_until`) ; chaque tentative (succès ou échec) est journalisée dans
  `login_attempts` ; un appareil dont l'empreinte n'a jamais été vue pour cet utilisateur
  déclenche un `security_events` de type `new_device` et positionne `newDevice: true`
  dans la réponse pour que le client puisse afficher la notification prévue au §8 du
  cahier des charges.

## POST /auth/refresh

Rafraîchit une session (rotation obligatoire).

- **Paramètres** : `{ refreshToken }`
- **Réponse 200** : `{ accessToken, refreshToken, expiresIn }` (nouveau refresh token à
  chaque appel — l'ancien devient immédiatement inutilisable)
- **Erreurs** : `401 REFRESH_INVALID` (token inconnu/expiré/révoqué), `401 REFRESH_REUSE_DETECTED`
  (token déjà tourné présenté à nouveau — toute la famille de sessions vient d'être
  révoquée, ré-authentification complète requise).
- **Règles de sécurité** : voir §4 ARCHITECTURE.md (rotation + détection de réutilisation).

## POST /auth/logout

🔒 Déconnecte l'appareil courant.

- **Paramètres** : `{ refreshToken }`
- **Réponse 204**
- **Règles de sécurité** : révoque uniquement la session correspondant au refresh token
  fourni (doit appartenir à l'utilisateur authentifié par l'access token).

## POST /auth/logout-all

🔒 Déconnecte **toutes** les sessions de l'utilisateur, y compris l'appareil courant.

- **Réponse 204**
- **Règles de sécurité** : révoque toutes les lignes `sessions` actives du `user_id`,
  journalise un événement `global_logout`.

## POST /auth/forgot-pin

Démarre une récupération de compte (délègue à `request-otp` avec
`purpose="account_recovery"`).

- **Paramètres** : `{ phone }`
- **Réponse 200** : identique à `request-otp` (même contrat anti-énumération).

## POST /auth/reset-pin

Termine la récupération de compte : définit un nouveau PIN de connexion.

- **Paramètres** : `{ otpVerificationTicket, newPin, newPinConfirmation, revokeOtherDevices?: boolean = true, device: { fingerprint, name, platform } }`
- **Réponse 200** : `{ user, accessToken, refreshToken, expiresIn }`
- **Erreurs** : `400 OTP_TICKET_INVALID`, `400 PIN_TOO_WEAK`.
- **Règles de sécurité** : par défaut, révoque tous les appareils/sessions existants
  (scénario « téléphone perdu ») ; journalise `account_recovered` ; le nouvel appareil
  utilisé pour la récupération devient le nouvel appareil principal.

## POST /auth/forgot-pin-link

PIN oublié par lien e-mail (maj43) : c'est ce qu'utilise l'application.

- **Paramètres** : `{ phone }`
- **Réponse 202** : `{ expiresInSeconds, retryAfterSeconds }`, **toujours la même**, que le
  numéro ait un compte, une adresse e-mail, ou non (anti-énumération).
- **Erreurs** : `429 RATE_LIMITED` (mêmes plafonds que `request-otp`).
- **Effet** : si le compte est actif et a une adresse e-mail, envoie un lien
  `APP_PUBLIC_URL/app/#nouveau-pin=<jeton>`, valable `PIN_RESET_LINK_TTL_SECONDS`
  (30 min), à usage unique. Un nouveau lien annule le précédent. Seule l'empreinte
  SHA-256 du jeton est gardée (table `pin_reset_links`).

## POST /auth/pin-reset-link/check

- **Paramètres** : `{ token }`
- **Réponse 200** : `{ valid: boolean }` (ne consomme pas le lien).

## POST /auth/pin-reset-link

- **Paramètres** : `{ token, newPin, newPinConfirmation, device: { fingerprint, name, platform } }`
- **Réponse 200** : `{ user, accessToken, refreshToken, expiresIn }`
- **Erreurs** : `400 PIN_RESET_LINK_INVALID` (inconnu, expiré ou déjà utilisé), `400 PIN_TOO_WEAK`
  (le lien n'est alors pas consommé).
- **Règles de sécurité** : révoque tous les appareils et sessions du compte, puis connecte
  l'appareil courant ; journalise `account_recovered` (`via: pin_reset_link`).

## POST /auth/email/request-code

🔒 Ajout d'une adresse e-mail à un compte qui n'en a pas (maj44). L'application
l'exige à la connexion quand `OTP_CHANNEL=email`.

- **Paramètres** : `{ email, pin }` (PIN de connexion)
- **Réponse 200** : `{ expiresInSeconds, retryAfterSeconds }` ; un code est envoyé à cette adresse.
- **Erreurs** : `401 INVALID_CREDENTIALS` (PIN incorrect), `409 EMAIL_ALREADY_SET` (le compte a déjà une adresse), `409 EMAIL_ALREADY_REGISTERED`
  (adresse d'un autre compte), `429 RATE_LIMITED`, `502 EMAIL_SEND_FAILED`.

## POST /auth/email/confirm

🔒 - **Paramètres** : `{ code }`
- **Réponse 200** : `{ user }` (avec `email` désormais renseigné).
- **Erreurs** : `400 OTP_INVALID` (mauvais code, expiré, ou trop d'essais : `OTP_MAX_ATTEMPTS`).

## POST /auth/change-pin

🔒 Change le PIN de connexion (utilisateur déjà authentifié, connaît son PIN actuel).

- **Paramètres** : `{ currentPin, newPin, newPinConfirmation }`
- **Réponse 200** : `{ success: true }`
- **Erreurs** : `401 INVALID_CREDENTIALS` (mauvais PIN actuel), `400 PIN_TOO_WEAK`.
- **Règles de sécurité** : rate-limité (5/heure/utilisateur) ; journalise `pin_changed`
  sans jamais logger la valeur du PIN.

## GET /auth/me

🔒 Retourne le profil de l'utilisateur authentifié.

- **Réponse 200** : `{ id, phone, firstName, lastName, displayName, email, profileType, locale, currency, birthDate, payDay, createdAt }`
  — jamais de hash, jamais de token.

## PATCH /auth/me

🔒 Change la devise, la langue et/ou le prénom, le nom, le type de profil, la
date de naissance, le jour de paie. Au
moins un champ ; tout autre champ (e-mail, téléphone…) est refusé.

Une seule devise à la fois par compte : elle s'applique à l'affichage de tous
les montants déjà enregistrés, qui ne sont PAS convertis.

- **Body** : `{ currency?, locale?, firstName?, lastName?, profileTypeCode?, birthDate?, payDay? }` —
  `currency` parmi `XAF`, `XOF`, `EUR`, `USD`, `GBP`, `CAD` ; `locale` parmi
  `fr`, `en` ; `birthDate` au format `AAAA-MM-JJ`, 18 ans au moins ; `payDay` de 1 à 31
  (31 = dernier jour du mois). `null` efface ces deux derniers.
- **Réponse 200** : `{ user }` (même forme que la réponse de `/auth/login`,
  contrairement à `GET /me` qui renvoie l'objet nu).
- **Erreurs** : `VALIDATION_ERROR` (400) si aucun champ n'est fourni, ou si une valeur
  est hors de la liste supportée.

## GET, PUT, DELETE /auth/me/photo

🔒 Photo de profil, visible uniquement par son propriétaire.

- **GET** → `{ photo }` : JPEG en base64, ou `null`.
- **PUT** avec `{ photo }` : JPEG en base64, 22 000 octets au plus (l'application
  réduit l'image avant l'envoi). Autre format ou image trop lourde : `400`.
- **DELETE** : retire la photo.

## GET /auth/devices

🔒 Liste les appareils de l'utilisateur.

- **Réponse 200** : `{ devices: [{ id, name, platform, isPrimary, isCurrent, status, lastSeenAt, createdAt }] }`

## DELETE /auth/devices/:id

🔒 Révoque un appareil spécifique.

- **Réponse 204**
- **Erreurs** : `404 DEVICE_NOT_FOUND` (y compris si l'appareil appartient à un autre
  utilisateur — même code pour ne pas révéler l'existence de l'ID chez autrui).
- **Règles de sécurité** : révoque l'appareil et **toutes** ses sessions actives.

## POST /auth/devices/revoke-others

🔒 Révoque tous les appareils sauf celui utilisé pour l'appel courant.

- **Réponse 200** : `{ revokedCount: number }`

## GET /auth/security-events

🔒 Historique des événements de sécurité de l'utilisateur (pagination par curseur).

- **Paramètres (query)** : `?limit=20&before=<eventId>`
- **Réponse 200** : `{ events: [{ id, type, severity, deviceName, createdAt }] }`

## POST /auth/transaction-pin

🔒 Crée ou met à jour le PIN transactionnel (distinct du PIN de connexion).

- **Paramètres** : `{ currentTransactionPin?, newTransactionPin, newTransactionPinConfirmation }`
  (`currentTransactionPin` absent uniquement lors de la toute première création)
- **Réponse 200** : `{ success: true }`
- **Règles de sécurité** : mêmes règles de robustesse et de hachage que le PIN de
  connexion, stocké dans `transaction_credentials`, jamais comparé ni confondu avec le
  PIN de connexion.

## POST /auth/step-up

🔒 Élève temporairement le niveau d'authentification pour une action sensible.

- **Paramètres** : `{ transactionPin }` (aujourd'hui) — extensible demain à
  `{ transactionPin, otp }` ou `{ transactionPin, biometricAssertion }` sans changer la
  forme de la réponse.
- **Réponse 200** : `{ stepUpToken, expiresIn: 300, amr: ["transaction_pin"] }`
- **Erreurs** : `401 INVALID_CREDENTIALS`, `400 TRANSACTION_PIN_NOT_SET`.
- **Règles de sécurité** : rate-limité indépendamment du login ; le step-up token est un
  JWT distinct de l'access token, à très courte durée de vie (5 min), consulté par le
  futur middleware `requireStepUp([...])` sur les endpoints financiers.

---

# Routes métier (`/api/*`)

Toutes les routes ci-dessous exigent 🔒 un access token valide (`Authorization: Bearer
<accessToken>`) et n'opèrent jamais que sur les données de l'utilisateur authentifié —
toute tentative d'accéder à une ressource d'un autre utilisateur répond `404` avec le
code `*_NOT_FOUND` correspondant, jamais une fuite d'information sur son existence.
Catégories acceptées (`category`) : voir `src/lib/categories.ts` (liste reprise telle
quelle du prototype front-end). Montants toujours en FCFA, nombres positifs.

## Transactions

- `GET /api/transactions` → `{ transactions: [...] }`, triées par date décroissante.
- `POST /api/transactions` → `{ type, category, amount, occurredOn, method, note? }` →
  `201 { transaction }`.
- `PATCH /api/transactions/:id` → champs partiels → `200 { transaction }`. `note`,
  `projectId` et `rubriqueId` sont traités en **tri-état** : absent du body = inchangé,
  `null` = effacé/détaché (ex : retirer la note, ou détacher le projet/la rubrique d'une
  transaction), valeur = remplacé. Les autres champs (`type`, `category`, `amount`,
  `occurredOn`, `method`) ne prennent qu'une valeur ou sont absents (jamais `null`).
- `DELETE /api/transactions/:id` → `204`.
- Erreurs : `404 TRANSACTION_NOT_FOUND`.
- Compte : `accountId` (facultatif) rattache le mouvement à un compte de l'utilisateur ;
  absent = compte par défaut (son plus ancien compte actif, « Espèces » créé au besoin).
  Chaque transaction renvoyée porte `account_id` et `transfer_id` (renseigné seulement
  pour les frais d'un virement). Erreurs : `404 ACCOUNT_NOT_FOUND`, `409 ACCOUNT_ARCHIVED`,
  `409 TRANSACTION_LINKED_TO_TRANSFER` (modifier ou supprimer des frais de virement :
  passer par le virement).

## Formules d'abonnement (maj22, migration 032)

- `GET /api/subscription` 🔒 → `{ subscription: { plan, planName, status, currentPeriodEnd,
  enforced, limits, usage, plans, prices } }`. Lu par l'app au démarrage
  pour griser ce qui n'est pas accessible. **Confort d'affichage seulement** : c'est le
  serveur qui refuse, jamais ce que l'app croit.
- Les définitions des formules vivent dans `src/config/plans.ts`, pas en base : une limite
  ne peut pas être desserrée par une écriture en base.
- Trois forfaits : Gratuit, Standard, Premium. `plans` donne pour chacun ses limites, quotas
  et prix ; l'écran « Mon abonnement » s'affiche à partir de cette liste.
- Deux refus possibles, tous en `403`, avec des `details` qui nomment la formule qui
  lèverait la limite (`upgradeTo`) pour que l'app propose une sortie plutôt qu'un mur :
  - `PLAN_LIMIT_REACHED` — `{ resource, limit, current, plan, upgradeTo }` sur la création
    d'un compte, budget, projet, tontine, objectif d'épargne ou échéance récurrente.
  - `PLAN_QUOTA_EXHAUSTED` — `{ quota, limit, used, plan, upgradeTo, resetsOn }` sur
    `POST /api/sms/parse` et `POST /api/assistant/ask`.
- **Interrupteur `PLANS_ENFORCED`** (défaut `false`) : limites calculées et quotas comptés,
  mais rien n'est jamais refusé. Les compteurs tournent quand même, pour mesurer l'usage
  réel avant d'allumer les limites.
- **Les limites bloquent la création, jamais l'existant.** Un compte déclassé garde ses
  données, les voit et saisit dedans. L'export PDF/Excel reste accessible à toutes les
  formules.
- Expiration calculée à la lecture : `current_period_end` + `PLAN_GRACE_DAYS` (défaut 7).

## Frais d'une opération (maj21, migration 031)

- `POST /api/transactions` et `PATCH /api/transactions/:id` acceptent `fee?: number` (≥ 0).
  Si `fee` > 0, une dépense de frais **liée** est créée dans la même transaction SQL :
  même compte, même date, même moyen de paiement, note `Frais · <note ou catégorie>`,
  catégorie selon le type de compte (`Frais Mobile Money`, `Frais bancaires`, `Frais`),
  `fee_parent_id` = l'opération. Réponse : `{ transaction, feeTransaction }`
  (`feeTransaction` = `null` sans frais).
- En `PATCH` : `fee` absent = montant des frais inchangé (mais date, compte, moyen de
  paiement et catégorie suivent l'opération) ; `0` = frais supprimés ; valeur = créés ou
  remplacés.
- `DELETE` d'une opération supprime ses frais. Une dépense de frais ne se modifie ni ne se
  supprime seule : `409 TRANSACTION_IS_FEE`.
- Les frais de virement utilisent la même règle de catégorie (compte débité).

## Comptes et virements

Voir `migrations/029_accounts_transfers.sql`. Solde d'un compte = `opening_balance`
+ revenus − dépenses (frais compris) + virements reçus − virements émis, calculé à la lecture.

- `GET /api/accounts` → `{ accounts: [...] }`, chaque compte avec `balance`. Crée le compte
  « Espèces » par défaut si l'utilisateur n'en a aucun.
- `POST /api/accounts` → `{ name, type, openingBalance? }` (`type` : `especes`,
  `mobile_money`, `banque`, `epargne`, `autre` ; `openingBalance` peut être négatif) →
  `201 { account }`.
- `PATCH /api/accounts/:id` → `{ name?, type?, openingBalance?, archived? }` → `200 { account }`.
  Un compte archivé ne reçoit plus de nouveaux mouvements ni virements.
- `DELETE /api/accounts/:id` → `204`, seulement pour un compte jamais utilisé.
- `GET /api/transfers` → `{ transfers: [...] }`, triés par date décroissante.
- `POST /api/transfers` → `{ fromAccountId, toAccountId, amount, fee?, occurredOn, note? }` →
  `201 { transfer, feeTransaction }`. Le virement est neutre ; si `fee > 0`, une dépense
  « Frais Mobile Money » est créée sur le compte débité et liée au virement.
- `DELETE /api/transfers/:id` → `204` ; supprime aussi ses frais.
- Erreurs : `404 ACCOUNT_NOT_FOUND`, `409 ACCOUNT_NAME_TAKEN`, `409 ACCOUNT_IN_USE`
  (supprimer un compte utilisé : l'archiver), `409 ACCOUNT_ARCHIVED`,
  `409 ACCOUNT_LAST_ACTIVE` (archiver ou supprimer le dernier compte actif),
  `404 TRANSFER_NOT_FOUND`, `400 VALIDATION_ERROR` (même compte des deux côtés).
- `category` est une **chaîne libre** (1 à 60 caractères), pas un enum fermé : elle
  accepte aussi bien les catégories de base (`src/lib/categories.ts`) que les
  catégories personnalisées de l'utilisateur (voir section Catégories ci-dessous).
  Même chose pour `category` sur Favoris, Budgets et Planner financier.

## Catégories personnalisées

En plus de la liste fixe (Alimentation, Transport, Logement, Santé, Éducation,
Loisirs, Tontine, Salaire, Commerce, Freelance, Autres), un utilisateur peut créer
ses propres catégories — disponibles aussi bien pour les dépenses que les revenus
(pas de distinction à la création, décision produit volontairement simplifiée).

- `GET /api/categories` → `{ categories: [...] }`, triées par date de création
  croissante. Chaque catégorie a `{ id, name, color, created_at }` — `color` est
  assignée une fois à la création (cycle sur une palette fixe) et reste stable.
- `POST /api/categories` → `{ name }` → `201 { category }`. Refuse un nom déjà pris,
  insensible à la casse, que ce soit par une catégorie de base ou une catégorie
  personnalisée existante de ce même utilisateur (`409 CATEGORY_ALREADY_EXISTS`).
  L'unicité est par utilisateur : deux utilisateurs peuvent chacun avoir une
  catégorie "Abonnements".
- `DELETE /api/categories/:id` → `204`. `category` est une simple chaîne portée par
  chaque transaction/budget/événement planner (pas de clé étrangère) : supprimer une
  catégorie personnalisée ne touche jamais l'historique déjà enregistré avec son nom,
  elle disparaît seulement des listes proposées pour une nouvelle saisie. Pas de
  `PATCH` (renommer) : supprimer puis recréer plutôt que de devoir décider si
  renommer doit aussi renommer l'historique.
- Erreurs : `404 CATEGORY_NOT_FOUND`, `409 CATEGORY_ALREADY_EXISTS`.

## Favoris de saisie rapide

Un favori est un **gabarit** de transaction (bouton "☆ Favori" sur une ligne de
l'historique, puis rejoué depuis la section "⭐ Favoris" de l'onglet Transactions) —
aucun lien avec les transactions déjà saisies, le supprimer n'efface rien. Choix
structurant validé avec l'utilisateur : rejouer un favori **pré-remplit le
formulaire** (comme "↻ Répéter"), ça ne crée pas la transaction instantanément — le
montant reste modifiable avant validation.

- `GET /api/transaction-favorites` → `{ transactionFavorites: [...] }`, triés par
  date de création croissante (ordre de création de l'utilisateur).
- `POST /api/transaction-favorites` → `{ label, type, category, amount, method,
  note?, projectId?, rubriqueId? }` → `201 { transactionFavorite }`.
- `PATCH /api/transaction-favorites/:id` → champs partiels → `200 { transactionFavorite }`.
  Même sémantique **tri-état** que `PATCH /api/transactions/:id` pour `note`,
  `projectId` et `rubriqueId` : absent = inchangé, `null` = effacé/détaché, valeur =
  remplacé.
- `DELETE /api/transaction-favorites/:id` → `204`.
- `rubriqueId` exige `projectId` sur le même favori, et la rubrique doit appartenir à
  ce projet — mêmes règles que pour une transaction (voir section Rubriques).
- Erreurs : `404 TRANSACTION_FAVORITE_NOT_FOUND`.

## Budgets

- `GET /api/budgets` → `{ budgets: [...] }`.
- `POST /api/budgets` → `{ category, monthlyLimit }` → **upsert** : si un budget existe
  déjà pour cette catégorie chez cet utilisateur, sa limite est mise à jour plutôt que
  d'en créer un second (`UNIQUE(user_id, category)`) → `201 { budget }`.
- `DELETE /api/budgets/:id` → `204`.
- Erreurs : `404 BUDGET_NOT_FOUND`.

## Épargne

**Modèle** (migrations/033_savings_goal_accounts.sql) : un objectif est rattaché à un
COMPTE HÔTE (`account_id`), et `current_amount` est une RÉSERVATION sur ce compte — une
part du solde mise de côté, pas une poche supplémentaire. L'argent épargné est encore
dans le compte. Invariant appliqué par le serveur : pour un compte donné, la somme des
réservations de tous les objectifs ne peut pas dépasser son solde. Un client qui affiche
« disponible » doit donc soustraire les réservations du solde des comptes, sinon il
compte le même argent deux fois.

- `GET /api/savings-goals` → `{ savingsGoals: [...] }`, chaque objectif portant
  `account_id`.
- `POST /api/savings-goals` → `{ name, targetAmount, currentAmount?, deadline?, accountId? }`
  → `201 { savingsGoal }`. `accountId` absent = compte par défaut. `currentAmount` est une
  réservation immédiate sur ce compte, et n'est PAS journalisée (ce n'est pas un versement
  du jour : le journaliser fausserait « épargné cette semaine »).
- `PATCH /api/savings-goals/:id` → champs partiels (renommer, changer l'objectif,
  l'échéance ou le compte hôte via `accountId`) → `200 { savingsGoal }`. Pour enregistrer
  un versement, préférer les routes ci-dessous plutôt qu'un PATCH direct de
  `currentAmount` : seules elles journalisent la date et, le cas échéant, déplacent
  réellement l'argent.
- `DELETE /api/savings-goals/:id` → `204`. La réservation disparaît avec l'objectif :
  l'argent redevient disponible sur le compte hôte. Les virements réels, eux, restent
  dans l'historique des comptes.
- `POST /api/savings-goals/:id/contributions` → versement (« + Verser ») :
  `{ amount, mode?, counterpartAccountId?, fee?, occurredOn?, note? }` →
  `201 { savingsGoal, contribution, transfer, feeTransaction }`.
  - `mode: "reservation"` (défaut) : l'argent est déjà sur le compte hôte, on met une part
    de côté. Aucun virement, aucune opération. `transfer` et `feeTransaction` sont `null`.
  - `mode: "virement"` : `counterpartAccountId` est le compte d'origine. Un vrai virement
    vers le compte hôte est créé, frais compris, DANS LA MÊME transaction SQL que la
    réservation — jamais l'un sans l'autre.
  - L'objectif peut être dépassé (`current_amount` > `target_amount`) : le plafonnement
    d'origine faisait disparaître le surplus du total affiché.
- `POST /api/savings-goals/:id/withdrawals` → retrait (« − Retirer »), même corps.
  En mode `virement`, `counterpartAccountId` est le compte de DESTINATION. Route séparée
  plutôt qu'un montant négatif sur `/contributions` : un signe inversé côté client ne doit
  pas pouvoir vider une épargne.
- `GET /api/savings-goal-contributions` → `{ savingsGoalContributions: [...] }` — journal
  complet des mouvements d'épargne, tous objectifs confondus, le plus récent en premier.
  **Les montants sont signés** : un retrait est négatif. Chaque ligne porte `kind`
  (`reservation` / `virement`) et `transfer_id`. Non imbriqué sous `/savings-goals/:id`
  (même convention que `/transaction-favorites`) pour éviter une requête par objectif.
- Erreurs : `404 SAVINGS_GOAL_NOT_FOUND`, `404 ACCOUNT_NOT_FOUND`, `409 ACCOUNT_ARCHIVED`,
  `409 SAVINGS_EXCEEDS_ACCOUNT` (details : `accountBalance`, `reservedAfter`, `requested`,
  `maxAllowed`), `409 SAVINGS_WITHDRAWAL_TOO_LARGE` (details : `requested`, `available`),
  `409 SAVINGS_GOAL_ACCOUNT_MISSING`.
- Côté comptes : `DELETE /api/transfers/:id` renvoie `409 TRANSFER_BACKS_SAVINGS` si le
  virement adosse un mouvement d'épargne — le supprimer laisserait la réservation de
  l'objectif figée sur un argent qui a disparu. Passer par `/withdrawals`.

## Projets

- `GET /api/projects` → `{ projects: [...] }`, chaque projet incluant ses totaux
  calculés depuis les transactions rattachées : `total_in`, `total_out`, `balance`,
  `transaction_count`.
- `GET /api/projects/:id` → `{ project }` (mêmes totaux).
- `POST /api/projects` → `{ name, icon?, targetAmount?, targetDate? }` → `201 { project }`
  (statut initial `actif`, `icon` par défaut `📁`).
- `PATCH /api/projects/:id` → champs partiels, y compris `status: "actif" | "termine" |
  "archive"` → `200 { project }`.
- `DELETE /api/projects/:id` → `204` — détache (`project_id = NULL`) les transactions du
  projet sans les supprimer, elles restent dans le budget général.
- `GET /api/transactions?projectId=...` filtre la liste des transactions pour un projet
  donné (détail / feuille de dépenses-encaissements).
- `POST /api/transactions` et `PATCH /api/transactions/:id` acceptent un champ optionnel
  `projectId` pour rattacher la transaction à un projet — **vision consolidée** : elle
  reste comptée normalement dans le budget et la liste générale des transactions.
- `POST /api/transactions` et `PATCH /api/transactions/:id` acceptent aussi un champ
  optionnel `rubriqueId` (voir section Rubriques ci-dessous) — exige `projectId` sur la
  même transaction, et la rubrique doit appartenir à ce projet.
- Erreurs : `404 PROJECT_NOT_FOUND`.

## Rubriques

Postes de dépense à l'intérieur d'un projet (ex : pour un voyage, "Transport" et
"Hébergement" ; pour une construction, "Fondation", "Élévation", "Toiture"...). Une
rubrique appartient à un seul projet — jamais partagée entre projets. Comme pour les
totaux de projet, le montant réellement dépensé n'est pas stocké : à calculer côté
client en sommant les transactions `type: "depense"` rattachées (`rubriqueId`).

Une rubrique peut elle-même avoir une rubrique parente (`parentRubriqueId`), à
profondeur illimitée (ex : Transport > Billets d'avion, voire plus profond si besoin).
Une dépense peut être rattachée directement à une rubrique même si elle a des
sous-rubriques (ex : un taxi tagué sur "Transport" alors que "Billets d'avion" est une
sous-rubrique) — le total "roulé" d'une rubrique additionne alors sa propre dépense
directe et celles de toutes ses descendantes, à tout niveau. Ce cumul, comme le reste,
est toujours recalculé côté client, jamais stocké.

- `GET /api/rubriques` → `{ rubriques: [...] }` — toutes les rubriques de l'utilisateur,
  tous projets confondus (pratique pour le chargement initial). Chaque rubrique inclut
  `parentRubriqueId` (`null` si elle est de premier niveau) ; le front reconstruit
  l'arborescence à partir de ce champ.
- `GET /api/projects/:projectId/rubriques` → `{ rubriques: [...] }` filtrées sur un projet.
- `POST /api/projects/:projectId/rubriques` → `{ name, plannedAmount?, parentRubriqueId? }`
  → `201 { rubrique }` (`plannedAmount` est l'enveloppe prévisionnelle optionnelle,
  comparée au réel côté front ; `parentRubriqueId` doit référencer une rubrique du même
  projet, sinon `404 RUBRIQUE_NOT_FOUND`).
- `PATCH /api/projects/:projectId/rubriques/:id` → champs partiels → `200 { rubrique }`.
  `parentRubriqueId` a une sémantique à 3 états : absent du corps = parent inchangé,
  `null` = détache (la rubrique redevient de premier niveau), uuid = rattache à cette
  rubrique. Refuse un parent qui créerait un cycle (déplacer une rubrique sous l'une de
  ses propres sous-rubriques) avec `400 VALIDATION_ERROR`. `plannedAmount: null` retire
  l'enveloppe prévue (absent = inchangée).
- `DELETE /api/projects/:projectId/rubriques/:id` → `204` — détache (`rubrique_id = NULL`)
  les transactions concernées sans les supprimer. Si la rubrique supprimée avait des
  sous-rubriques, elles sont ré-attachées à SON propre parent (remontent d'un seul
  niveau, pas aplaties jusqu'en haut de l'arbre).
- Erreurs : `404 PROJECT_NOT_FOUND` (projet introuvable/pas à vous), `404 RUBRIQUE_NOT_FOUND`,
  `400 VALIDATION_ERROR` (parent invalide ou cycle).

## Tontines

**En pause par défaut** (`TONTINE_ENABLED=false`) : `GET /api/tontines` répond
`{ tontines: [], enabled: false, paused: <nombre de groupes conservés> }` et toute autre
route `/api/tontines/*` répond `403 TONTINE_PAUSED`. Rien n'est effacé en base ; mettre
`TONTINE_ENABLED=true` remet la rubrique en service (`enabled: true`), dans l'application aussi.

- `GET /api/tontines` → `{ tontines: [...] }`, chaque tontine incluant ses membres, le
  statut de cotisation du tour en cours (`paidThisRound`) avec sa date (`paidAtThisRound`,
  `null` si pas encore payé — utilisé par le résumé hebdomadaire pour compter les
  cotisations payées "cette semaine"), l'historique des tours clôturés, et
  `currentRoundStartedAt` (date de début du tour en cours — colonne dédiée
  `round_started_at`, voir migrations/025_tontine_round_started_at.sql, avancée
  uniquement à la création et à chaque clôture de tour). Le client calcule l'échéance de
  cotisation en ajoutant la fréquence du groupe à cette date, pour afficher un rappel
  ("cotisation due dans N jours" / "en retard") sans aucun champ supplémentaire à saisir.
- `GET /api/tontines/:id` → `{ tontine }`.
**Argent réel** (migrations/034_tontine_accounts.sql) : une tontine configurée possède un
COMPTE de type `tontine` — la cagnotte (`accountId`). Cotiser et encaisser sont des
**virements neutres** entre un compte réel choisi par l'utilisateur et cette cagnotte,
jamais un revenu ni une dépense : l'argent encaissé à son tour est son propre argent qui
revient. Sur un cycle complet la cagnotte retombe exactement à zéro ; entre-temps son
solde négatif dit ce qui reste dû au groupe. La caisse de solidarité et les pénalités de
retard, elles, sont de vraies dépenses (catégorie « Tontine ») : cet argent ne revient
jamais. Un compte de type `tontine` est **exclu du disponible**. Une tontine dont
`accountId` ou `myMemberId` est `null` n'est pas configurée : elle reste un simple
pointage, sans aucun mouvement.

- `POST /api/tontines` → `{ name, contributionAmount, frequency, members: string[],
  myMemberPosition?, role?, lateFee?, solidarityAmount? }` (2 à 50 membres, dans l'ordre de
  passage) → `201 { tontine }`. `myMemberPosition` désigne lequel des membres est
  l'utilisateur : le fournir crée la cagnotte et active les mouvements d'argent. `role`
  vaut `participant` (défaut — seules MES deux opérations touchent mes comptes) ou
  `collecteur` (j'encaisse l'argent de tous ; celui des autres entre dans la cagnotte
  depuis l'extérieur de mes finances, en revenu SUR la cagnotte, jamais en virement depuis
  un de mes comptes).
- `PATCH /api/tontines/:id` → champs partiels `{ name?, contributionAmount?, frequency?,
  memberNames?, myMemberPosition?, role?, lateFee?, solidarityAmount? }` → `200 { tontine }`.
  `memberNames` renomme les membres existants dans
  l'ordre de passage ; le nombre de noms doit être identique au nombre de membres actuels
  (ajouter/retirer un membre changerait l'ordre des bénéficiaires et le sens des
  cotisations déjà enregistrées pour le tour en cours, ce qui sort du cadre de cette
  modification) — sinon `400 VALIDATION_ERROR`. Ne modifie jamais `round_started_at` :
  éditer une tontine ne réinitialise pas l'échéance de cotisation affichée.
- `POST /api/tontines/:id/contributions` → `{ memberId, paid, accountId?, fee?, late?,
  occurredOn? }` — marque un membre payé/non payé pour le tour en cours (horodate
  automatiquement `paid_at` si `paid: true`) → `200 { tontine }`.
  - Ma propre cotisation, groupe configuré : `accountId` est le **compte à débiter**, et
    un virement vers la cagnotte est créé, frais compris.
  - Collecteur, cotisation d'un autre membre : son argent entre dans la cagnotte en
    revenu, aucun de mes comptes n'est touché. En mode participant, c'est un simple
    pointage.
  - `late: true` déclenche la pénalité du groupe (`lateFee`) ; elle est **virée vers la
    caisse de secours** avec la caisse de solidarité (migration 035), et non plus
    enregistrée en dépense sèche.
  - `paid: false` **défait** les mouvements que la cotisation avait créés : un clic
    malheureux ne laisse pas de virement fantôme.
- `POST /api/tontines/:id/close-round` → `{ accountId?, occurredOn? }` — clôture le tour
  en cours et verse au bénéficiaire suivant (ordre de passage) ; **refuse tant que tous les
  membres n'ont pas cotisé** → `200 { tontine }` ou `409 TONTINE_ROUND_NOT_READY`.
  Quand le bénéficiaire est l'utilisateur, `accountId` est le **compte à créditer** et la
  cagnotte s'y déverse par virement. Quand c'est un autre membre et que l'utilisateur est
  collecteur, la cagnotte sort de ses finances pour de bon (dépense sur la cagnotte).
- `DELETE /api/tontines/:id` → `204` — supprime définitivement le groupe. Contrairement à
  la suppression d'un projet ou d'une rubrique (qui détache les transactions sans les
  effacer), celle-ci efface vraiment tout : membres, cotisations et historique des tours
  partent avec (`ON DELETE CASCADE`, voir migrations/017_tontines.sql). Le client demande
  confirmation avant d'appeler cette route.
### Caisse de secours

**Modèle** (migrations/035_tontine_caisse.sql) : une tontine camerounaise distingue deux
caisses de nature opposée — la **caisse de secours** (*Ma'gwa'*), à **fonds perdus**, qui
verse des **dons** à un membre lors d'un événement, et la **bank** (caisse de prêt), qui
prête avec intérêt et qu'on « casse » en fin de cycle. POOSSER implémente la **caisse de
secours seule** ; la bank est une autre mécanique (échéanciers, intérêts, répartition au
prorata) et n'est pas traitée.

La caisse est un COMPTE de type `caisse`, créé **paresseusement** au premier mouvement qui
l'exige : un groupe sans solidarité ni pénalité n'en a pas. Comme la cagnotte, elle est
**exclue du disponible**. Deux règles sont tenues côté serveur, pas seulement dans l'écran :
l'argent ne sort **que vers un membre du groupe**, et la caisse **ne peut pas passer sous
zéro**.

- `GET /api/tontines/:id/caisse` → `{ caisseMovements: [...] }` — journal du groupe, le
  plus récent en premier. Les cotisations sociales et pénalités n'y figurent pas : elles
  restent rattachées à leur cotisation, et les dupliquer ferait compter deux fois.
- `POST /api/tontines/:id/caisse/versements` → `{ amount, motif?, accountId?, memberId?,
  occurredOn?, note? }` → `201 { tontine }`. Virement de `accountId` vers la caisse. Un
  collecteur peut passer `memberId` pour enregistrer le versement d'un **autre** membre :
  l'argent entre alors dans la caisse en revenu, sans toucher ses comptes.
- `POST /api/tontines/:id/caisse/secours` → `{ amount, memberId, motif, accountId?,
  occurredOn?, note? }` → `201 { tontine }`. `memberId` et `motif` sont **obligatoires**.
  Si le bénéficiaire est l'utilisateur, la caisse lui verse sur `accountId` ; si c'est un
  autre membre (collecteur seulement), l'argent quitte la caisse définitivement.
- `DELETE /api/tontines/:id/caisse/:movementId` → `200 { tontine }` — annule le mouvement
  et défait l'argent qu'il avait créé, comme décocher une cotisation.
- La vue d'une tontine porte `caisseAccountId`, `caisseBalance` (ce que le groupe détient),
  `caisseContributed` (ce que l'utilisateur y a versé, hors argent des autres) et
  `secoursMotifs`.

- Erreurs : `404 TONTINE_NOT_FOUND`, `404 TONTINE_MEMBER_NOT_FOUND`, `409
  TONTINE_ROUND_NOT_READY`, `404 ACCOUNT_NOT_FOUND`, `409 ACCOUNT_ARCHIVED`,
  `409 TONTINE_ACCOUNT_NOT_USABLE` (la cagnotte ou la caisse ne peut pas servir de compte
  payeur), `409 TONTINE_NOT_CONFIGURED` (aucun membre désigné), `409 TONTINE_NOT_COLLECTOR`
  (seul un collecteur saisit ce que font les autres membres),
  `409 CAISSE_INSUFFICIENT` (details : `available`, `requested`),
  `404 CAISSE_MOVEMENT_NOT_FOUND`.
- Côté comptes et opérations : `DELETE /api/transfers/:id` et les modifications ou
  suppressions d'une opération rattachée à une cotisation renvoient
  `409 TRANSACTION_IS_TONTINE_MOVEMENT` — les défaire par cette porte laisserait la
  cotisation cochée en face de rien. Passer par le module Tontine (décocher la
  cotisation), qui défait les deux ensemble.

## Planner financier

- `GET /api/planner-events` → `{ plannerEvents: [...] }`, triés par date/heure.
- `POST /api/planner-events` → `{ title, eventDate, eventTime, durationMinutes, type,
  category, amount, recurrence? }` → `201 { plannerEvent }` (statut initial `a_venir`).
  `recurrence` est optionnel : `"quotidienne" | "jours_ouvrables" (lundi à vendredi) |
  "hebdomadaire" | "mensuelle" | "trimestrielle"` pour un
  paiement qui revient régulièrement (loyer, abonnement...), absent/`null` pour un
  événement ponctuel.
- `PATCH /api/planner-events/:id` → champs partiels → `200 { plannerEvent }`.
  `recurrence` a une sémantique tri-état comme `note`/`projectId`/`rubriqueId` sur les
  transactions : absent du corps = inchangée, `null` = retire la récurrence (redevient
  ponctuel), valeur = la remplace.
- `POST /api/planner-events/:id/status` → `{ status: "a_venir" | "realise" |
  "non_realise" }` — c'est l'action déclenchée par les boutons de validation de la
  notification de rappel (15 min avant début/fin) → `200 { plannerEvent, nextPlannerEvent
  }`. Si l'événement traité (`"realise"` ou `"non_realise"`) a une `recurrence`, la prochaine
  occurrence est créée automatiquement à la date suivante (même titre, heure, durée,
  catégorie, montant et récurrence — seule la date avance, plafonnée au dernier jour du
  mois cible pour une récurrence mensuelle/trimestrielle plutôt que de déborder sur le
  mois suivant) et renvoyée dans `nextPlannerEvent` ; sinon `nextPlannerEvent` vaut
  `null`.
- Compte de l'échéance (maj19, migration 030) : `accountId?` (UUID) à la création ;
  en `PATCH`, tri-état (absent = inchangé, `null` = compte par défaut, valeur = le
  remplace). Le compte doit appartenir à l'utilisateur et être actif
  (`404 ACCOUNT_NOT_FOUND`, `409 ACCOUNT_ARCHIVED`). Champs renvoyés : `account_id`,
  `transaction_id`.
- Validation avec mouvement côté serveur : `POST /api/planner-events/:id/status` accepte
  aussi `createTransaction?: boolean` et `occurredOn?: "AAAA-MM-JJ"`. Avec
  `status: "realise"` et `createTransaction: true`, le serveur crée le mouvement (compte
  de l'échéance, ou compte par défaut s'il est absent ou archivé ; moyen de paiement
  déduit du type de compte ; note = titre) dans la même transaction SQL, le lie à
  l'échéance (`transaction_id`) et le renvoie dans `transaction`. Une échéance déjà liée
  ne recrée jamais de mouvement, et une prochaine occurrence n'est jamais créée deux fois.
  Sans `createTransaction`, `transaction` vaut `null` (comportement d'origine).
- `dayOnly?: true` à la création : noté pour ce jour-là dans la fiche, jamais repris dans la
  proposition de budget du mois suivant.
- Récurrences `quotidienne` et `jours_ouvrables` : la prochaine occurrence suit le jour
  indiqué par `occurredOn` (pas de rattrapage des jours oubliés) et saute les jours décochés.
- `POST /api/planner-events/:id/skip` (migration 051) → `{ date: "AAAA-MM-JJ", skipped:
  boolean }` → `200 { plannerEvent }`. Fiche du jour : décoche ou remet l'échéance ce
  jour-là (`skip_dates`), sans la traiter.
- `DELETE /api/planner-events/:id` → `204`.
- Erreurs : `404 PLANNER_EVENT_NOT_FOUND`.

## Caisse d'un projet

- `POST /api/projects/:id/caisse/alimenter` et `POST /api/projects/:id/caisse/rendre` →
  `{ accountId, amount, fee?, occurredOn }` → `201 { project, transfer, feeTransaction }`.
  Virement neutre entre un compte et la caisse du projet (compte de type `projet`, créé au
  premier versement, `project.caisse_account_id`). Une dépense payée avec ce compte doit
  appartenir au projet. Erreurs `409` : `PROJECT_FUND_EXCEEDS_ACCOUNT`,
  `PROJECT_CAISSE_INSUFFICIENT`, `PROJECT_CAISSE_NOT_EMPTY` (suppression du projet),
  `ACCOUNT_IS_PROJECT_CAISSE`.

## Lecture d'un SMS Mobile Money

- `POST /api/sms/parse` → `{ text }` (10 à 1000 caractères) → `200 { parsed: { operator,
  kind, direction, amount, fee, balanceAfter, date, counterparty, reference, missing } }`.
  `operator` : `"mtn" | "orange" | null` ; `kind` : `"reception" | "envoi" | "paiement" |
  "retrait" | "depot" | null` ; `direction` : `"revenu" | "depense" | null` (null pour un
  retrait/dépôt, qui est un virement entre comptes). Rien n'est lu ni écrit en base et le
  texte n'est pas journalisé : le résultat sert uniquement à pré-remplir un formulaire.

---

## Codes d'erreur utilisés

`VALIDATION_ERROR`, `RATE_LIMITED`, `OTP_INVALID`, `OTP_TICKET_INVALID`,
`PHONE_ALREADY_REGISTERED`, `PIN_TOO_WEAK`, `INVALID_CREDENTIALS`, `ACCOUNT_LOCKED`,
`REFRESH_INVALID`, `REFRESH_REUSE_DETECTED`, `DEVICE_NOT_FOUND`,
`TRANSACTION_PIN_NOT_SET`, `UNAUTHORIZED` (access token manquant/expiré/invalide),
`FORBIDDEN` (step-up manquant sur un endpoint qui l'exige), `INTERNAL_ERROR`,
`TRANSACTION_NOT_FOUND`, `BUDGET_NOT_FOUND`, `SAVINGS_GOAL_NOT_FOUND`, `PROJECT_NOT_FOUND`,
`TONTINE_NOT_FOUND`, `TONTINE_MEMBER_NOT_FOUND`, `TONTINE_ROUND_NOT_READY`,
`PLANNER_EVENT_NOT_FOUND`, `CATEGORY_NOT_FOUND`, `CATEGORY_ALREADY_EXISTS`,
`BUDGET_PROPOSAL_NOT_FOUND`, `ACCOUNT_NOT_FOUND`, `ACCOUNT_NAME_TAKEN`, `ACCOUNT_IN_USE`,
`ACCOUNT_ARCHIVED`, `ACCOUNT_LAST_ACTIVE`, `TRANSFER_NOT_FOUND`,
`TRANSACTION_LINKED_TO_TRANSFER`.
