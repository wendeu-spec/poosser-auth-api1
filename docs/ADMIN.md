# Espace administrateur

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
- 5 essais ratés par quart d'heure et par adresse, 20 par heure au total.
- Une connexion admin dure 30 minutes (`ADMIN_SESSION_TTL_SECONDS`).
- Changer `ADMIN_PASSWORD` déconnecte immédiatement toute session admin ouverte.
- Un jeton d'utilisateur ordinaire n'ouvre pas l'admin, et un jeton admin
  n'ouvre aucune donnée d'utilisateur.

### Définition de « actif »

Une personne est active si elle a ouvert l'application dans la période :
chaque connexion et chaque renouvellement automatique de session (environ
toutes les 15 minutes, application ouverte) crée une ligne dans `sessions`.

## Étapes suivantes (pas encore faites)

- Étape 2 : aide aux utilisateurs (débloquer un compte, réinitialiser un PIN
  par code temporaire choisi ensuite par l'utilisateur lui-même).
- Étape 3 : connexion renforcée et journal des actions administrateur.
