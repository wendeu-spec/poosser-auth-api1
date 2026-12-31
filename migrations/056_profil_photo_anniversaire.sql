-- « Mon profil » : date de naissance (message d'anniversaire), jour de paie
-- (rappel de noter le salaire) et photo. Tout est facultatif.
ALTER TABLE user_profiles
  ADD COLUMN birth_date DATE CHECK (birth_date >= DATE '1900-01-01'),
  -- 31 = dernier jour du mois, quel que soit le mois.
  ADD COLUMN pay_day SMALLINT CHECK (pay_day BETWEEN 1 AND 31);

-- Table à part : le profil est relu à chaque connexion, la photo non.
-- L'application la réduit avant l'envoi (petit JPEG carré).
CREATE TABLE user_photos (
  user_id     UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  jpeg        BYTEA NOT NULL CHECK (octet_length(jpeg) <= 22000),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
