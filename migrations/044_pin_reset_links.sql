-- maj43 : PIN oublié par lien e-mail. L'utilisateur tape son numéro ; si le
-- compte a une adresse e-mail, il reçoit un lien « Choisir un nouveau PIN ».
-- Seule l'empreinte SHA-256 du jeton est gardée ici (comme pour les refresh
-- tokens) : une copie de la base ne permet pas de réutiliser un lien.
-- Un lien vaut 30 minutes et ne sert qu'une fois (consumed_at).
CREATE TABLE IF NOT EXISTS pin_reset_links (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  TEXT NOT NULL UNIQUE,
  email       CITEXT NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  request_ip  INET,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS pin_reset_links_user_idx ON pin_reset_links (user_id) WHERE consumed_at IS NULL;
