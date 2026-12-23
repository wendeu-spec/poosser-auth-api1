-- Caisse d'un projet : sortir de l'argent d'un compte pour alimenter un projet.
--
-- Jusqu'ici un projet n'était qu'une étiquette (transactions.project_id) : on
-- pouvait y rattacher une dépense, jamais lui réserver de l'argent.
--
-- Choix validés avec Jean Pierre (23/12/2026) :
--   * la caisse est un COMPTE de type `projet`. L'alimenter est un virement
--     neutre : ni dépense ni revenu, donc rien n'est compté deux fois et le
--     bénéfice du projet ne bouge pas ;
--   * seule la dépense payée AVEC la caisse compte, une fois, comme toute
--     dépense de ce projet ;
--   * l'argent non utilisé se rend à un compte, par le virement inverse.
--
-- La caisse est créée au premier versement : les projets existants ne changent
-- pas tant qu'on ne les alimente pas.

ALTER TABLE accounts DROP CONSTRAINT accounts_type_check;
ALTER TABLE accounts ADD CONSTRAINT accounts_type_check
  CHECK (type IN ('especes', 'mobile_money', 'banque', 'epargne', 'tontine', 'caisse', 'projet', 'autre'));

-- SET NULL et non RESTRICT : la suppression complète d'un utilisateur efface
-- ses comptes avant ses projets. En usage normal un compte de type `projet` ne
-- se supprime pas à la main (accountService.deleteAccount le refuse).
ALTER TABLE projects
  ADD COLUMN caisse_account_id UUID REFERENCES accounts(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX projects_caisse_account_key
  ON projects (caisse_account_id)
  WHERE caisse_account_id IS NOT NULL;
