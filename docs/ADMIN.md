# Espace administrateur

## Menu horizontal

La page est découpée en cinq onglets, un seul affiché à la fois :

| Onglet | Contenu |
|---|---|
| Accueil | Santé du système, inscrits, activité |
| Chiffres | Répartition par forfait, abonnements et revenus, statistiques d'usage |
| Aide | Aider un utilisateur, retours et support (pastille : retours à traiter) |
| Annonces | Annonces dans l'application |
| Sécurité | Sécurité, journal des actions administrateur |

L'onglet ouvert est dans l'adresse (`/admin#aide`). Une pastille « ! » apparaît
sur Accueil si la santé du système signale un problème.

## Étape 1 : tableau de bord (lecture seule)

Adresse : `https://<serveur>/admin` (en production : https://poosser-backend-syhy.onrender.com/admin).

Il affiche uniquement des **totaux** : comptes inscrits, nouveaux inscrits,
personnes actives (15 dernières minutes, aujourd'hui, 7 jours, 30 jours) et
répartition par forfait. Aucun nom, aucun numéro, aucune donnée financière :
c'est la promesse faite aux utilisateurs, vérifiée par `tests/admin.test.ts`.

### Ouvrir l'espace admin

1. Sur Render, dans *Environment*, ajouter la variable `ADMIN_PASSWORD` avec
   un mot de passe d'**au moins 16 caractères** (sinon l'espace reste fermé).
2. Enregistrer : Render redémarre le serveur.
3. Aller sur `/admin` et taper ce mot de passe.

Le mot de passe n'est **jamais** écrit dans ce dépôt (il est public).

### Sécurité

- Variable vide ou trop courte : `/admin` répond 404, comme s'il n'existait pas.
- 5 essais ratés par quart d'heure et par adresse, 200 par heure au total.
- Une connexion admin dure 30 minutes (`ADMIN_SESSION_TTL_SECONDS`).
- Changer `ADMIN_PASSWORD` déconnecte immédiatement toute session admin ouverte.
- Un jeton d'utilisateur ordinaire n'ouvre pas l'admin, et un jeton admin
  n'ouvre aucune donnée d'utilisateur.

### Définition de « actif »

Une personne est active si elle a ouvert l'application dans la période :
chaque connexion et chaque renouvellement automatique de session (environ
toutes les 15 minutes, application ouverte) crée une ligne dans `sessions`.

## Étape 2 : aide aux utilisateurs et journal

Dans la même page, partie « Aider un utilisateur » :

- **Rechercher** un compte par numéro. La fiche montre seulement : numéro
  masqué, prénom (pour vérifier qu'on parle à la bonne personne), date
  d'inscription, forfait, dernière activité, et si le compte est bloqué.
  Jamais de nom de famille, de mail, de montant ni d'opération.
- **Débloquer** un compte bloqué après trop d'erreurs de PIN (15 min). Le PIN
  lui-même n'est jamais touché : la personne se reconnecte avec son PIN.
- Recherches limitées à 60 par heure (pas d'annuaire en masse).

**Journal** (table `admin_actions`, migration 040) : chaque connexion admin,
mot de passe refusé, recherche et déblocage, avec date, numéro masqué et
résultat. Aucune route ne modifie ni n'efface une ligne.

**Pas de réinitialisation de PIN par l'admin** (décision du 11/12) : un code
visible par l'admin lui permettrait d'entrer dans le compte. Elle viendra
quand les SMS fonctionneront, avec un code envoyé directement à l'utilisateur.

## Fenêtre « Abonnements et revenus »

- Par forfait payant : combien paient, combien sont en essai, combien l'ont
  offert. Échéances dans les 7 jours, comptes en délai de grâce.
- Revenus du mois et du mois dernier (heure de Douala), paiements échoués et
  en attente, lus dans `subscription_payments`.
- Tant que le paiement Mobile Money n'est pas branché, cette table est vide :
  les revenus affichent 0 et se rempliront d'eux-mêmes ensuite.
- Ce sont les abonnements payés à POOSSER, jamais l'argent des utilisateurs.

## Fenêtre « Santé du système »

En haut de la page : un bandeau (bon / à surveiller / problème) et quatre cases.

- Serveur : en ligne, depuis quand, version déployée (`RENDER_GIT_COMMIT`).
- Base : répond-elle, en combien de millisecondes, taille.
- SMS : fournisseur, envois et échecs depuis le redémarrage, demandes de code
  en 24 h. **Période de test** : tant que le code d'invitation est actif, les
  SMS sont volontairement suspendus et ce n'est PAS une alerte. Le code
  d'invitation n'est jamais affiché, seulement sa date de fin.
- Erreurs serveur (5xx) : nombre sur 1 h et 24 h, la dernière avec une adresse
  nettoyée de tout identifiant.

Compteurs SMS et erreurs en mémoire (`src/lib/healthMonitor.ts`) : ils
repartent de zéro à chaque redémarrage. Les sauvegardes de la base se
vérifient sur Render.

## Fenêtre « Messages des utilisateurs » (onglet Aide)

- Dans l'application : bouton « Aide » sur chaque écran (question, problème ou
  idée, 1 000 caractères) et « Répondre » sous chaque annonce. La personne
  retrouve ses messages et les réponses au même endroit, avec une pastille rouge
  tant qu'une réponse n'est pas lue. Aucun e-mail ne la prévient.
- Routes, toujours pour le compte du jeton : `GET` et `POST /api/feedback` (10
  envois par heure), `POST /api/feedback/:id/messages` (20 par heure),
  `POST /api/feedback/:id/read`.
- Dans /admin : messages à traiter et traités, avec prénom, numéro masqué,
  version de l'application et annonce concernée. « Envoyer la réponse » classe
  le message ; « Classer sans répondre » aussi. Une suite de la personne le
  remet à traiter. Si elle écrit pendant la réponse, l'envoi est refusé (409)
  pour que ce nouveau message soit lu. Le journal note l'action, pas le texte.
- Le numéro entier n'apparaît que pour les anciens messages où la personne
  avait coché « J'accepte d'être recontacté » (case retirée en 0.9.5).
- Tables `feedback` (migrations 041, 055) et `feedback_messages` (057).

## Fenêtre « Annonces dans l'application »

- Dans /admin : écrire un titre (40 caractères) et un message (280 caractères), type Information ou
  Maintenance, durée de 1 à 30 jours ; « Arrêter maintenant » à tout moment.
  Publication et arrêt inscrits au journal. Table `announcements`, migration 042.
- « Programmer » : jour et heure de publication (heure du Cameroun, un an au plus).
  L'annonce porte l'étiquette « Programmée », se modifie ou s'annule avant l'heure,
  puis apparaît et disparaît d'elle-même. Pas de tâche planifiée : la lecture
  compare `starts_at` à l'heure de la base. Une fois publiée, elle ne se modifie plus.
- Même carte pour tous les types : titre, message, signature, avec aperçu (migration 054).
  Une ancienne annonce sans titre s'affiche avec « Message de l'équipe POOSSER » ou « Maintenance ».
- Type « Fête » : décor en plus (fleurs, feux d'artifice,
  guirlande). Colonnes `title` et `decor`, migration 053. Les dessins sont
  dans `public/app/decor-fete.js`, partagé par l'application et /admin.
- Dans l'app : bandeau en haut, chargé après la connexion et au retour dans l'app (`GET /api/announcements`,
  3 au plus) ; une croix le masque sur cet appareil.

## Fenêtre « Statistiques d'usage »

Pour chaque module (opérations, virements, favoris, budget, épargne, tontine,
projets, planner, assistant, SMS collés) : nombre de personnes qui s'en
servent, part des inscrits, ajouts sur 30 jours. Uniquement des comptages :
jamais de montant, de libellé ni rien par personne.

## Fenêtre « Sécurité »

Connexions refusées (24 h, 7 jours), comptes bloqués maintenant, alertes de
vol de session, nouveaux appareils, PIN changés, comptes récupérés ;
connexions et mots de passe refusés de l'espace admin ; état du code
d'invitation (actif, date de fin), jamais le code. Comptages seulement : ni
numéro, ni adresse IP, ni identifiant.

## Étape suivante (pas encore faite)

- Connexion admin renforcée, plusieurs comptes admin avec des droits différents.
- Réinitialisation du PIN par SMS direct à l'utilisateur, quand les SMS marchent.
