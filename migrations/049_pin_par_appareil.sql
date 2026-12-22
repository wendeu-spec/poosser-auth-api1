-- Les erreurs de PIN faites depuis un appareil déjà connu du compte sont
-- comptées sur cet appareil ; celles d'un appareil inconnu restent comptées sur
-- le compte (users). Chacun a son propre blocage (voir services/pinService.ts).
ALTER TABLE devices ADD COLUMN IF NOT EXISTS pin_failed_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE devices ADD COLUMN IF NOT EXISTS pin_locked_until TIMESTAMPTZ;
