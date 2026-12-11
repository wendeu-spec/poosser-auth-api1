-- Retours des utilisateurs (fenêtre « Retours et support » de l'espace admin).
--
-- Envoyés depuis l'application (Paramètres › Votre avis). L'utilisateur choisit
-- s'il accepte d'être recontacté : seulement dans ce cas l'administrateur voit
-- son numéro en entier ; sinon il ne voit que le numéro masqué.
CREATE TABLE feedback (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('bug', 'question', 'idee')),
  message     TEXT NOT NULL CHECK (char_length(message) BETWEEN 1 AND 1000),
  contact_ok  BOOLEAN NOT NULL DEFAULT false,
  status      TEXT NOT NULL DEFAULT 'nouveau' CHECK (status IN ('nouveau', 'traite')),
  handled_at  TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX feedback_created_idx ON feedback (created_at DESC);
CREATE INDEX feedback_user_idx ON feedback (user_id, created_at DESC);

-- Le journal admin enregistre aussi le changement de statut d'un retour.
ALTER TABLE admin_actions DROP CONSTRAINT admin_actions_action_check;
ALTER TABLE admin_actions ADD CONSTRAINT admin_actions_action_check
  CHECK (action IN ('login', 'login_failed', 'search', 'unlock', 'feedback_status'));
