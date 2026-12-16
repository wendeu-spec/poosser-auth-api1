-- maj44 : les comptes créés avant l'e-mail (maj42) n'ont pas d'adresse, et ne
-- peuvent donc pas recevoir le lien « PIN oublié ». À leur prochaine
-- connexion, l'application leur demande une adresse, confirmée par un code
-- envoyé à cette adresse. Le code n'est gardé que haché (Argon2id).
CREATE TABLE IF NOT EXISTS email_verifications (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email        CITEXT NOT NULL,
  code_hash    TEXT NOT NULL,
  attempts     INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL,
  expires_at   TIMESTAMPTZ NOT NULL,
  consumed_at  TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS email_verifications_user_idx ON email_verifications (user_id) WHERE consumed_at IS NULL;
