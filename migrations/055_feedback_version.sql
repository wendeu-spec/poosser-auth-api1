-- Version de l'application (ex. « 0.9 ») au moment où l'avis est envoyé, pour
-- savoir si la personne utilise une ancienne version. Vide pour les avis plus
-- anciens et pour les applications restées ouvertes avant cette mise à jour.
ALTER TABLE feedback ADD COLUMN app_version TEXT CHECK (app_version ~ '^[0-9]{1,3}(\.[0-9]{1,3}){1,2}$');
