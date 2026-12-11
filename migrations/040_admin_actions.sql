-- Journal des actions de l'administrateur (espace /admin, étape 2).
--
-- Chaque connexion admin, chaque recherche de compte et chaque déblocage y
-- laissent une ligne. Le journal est en AJOUT SEUL : l'application n'a aucune
-- route qui modifie ou efface une ligne.
--
-- Rien de secret n'y est écrit : ni mot de passe, ni PIN, ni code. Le numéro
-- recherché n'y figure que MASQUÉ (+237 6•• ••• •12) : assez pour se
-- souvenir de qui on a aidé, pas assez pour reconstituer un annuaire.
CREATE TABLE admin_actions (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  action       TEXT NOT NULL CHECK (action IN ('login', 'login_failed', 'search', 'unlock')),
  -- Compte concerné, s'il y en a un (recherche fructueuse, déblocage).
  user_id      UUID REFERENCES users(id) ON DELETE SET NULL,
  phone_masked TEXT,
  -- Issue : found / not_found pour une recherche, done / not_locked pour un déblocage.
  outcome      TEXT,
  ip           INET,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX admin_actions_created_idx ON admin_actions (created_at DESC);
