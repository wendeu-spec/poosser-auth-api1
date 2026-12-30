-- Toutes les annonces peuvent porter un titre (présentation identique à celle
-- des fêtes). Les anciennes, sans titre, gardent le titre par défaut. Le décor
-- reste réservé aux fêtes.
ALTER TABLE announcements DROP CONSTRAINT announcements_fete_check;
ALTER TABLE announcements ADD CONSTRAINT announcements_fete_check
  CHECK ((level = 'fete') = (decor IS NOT NULL) AND (level <> 'fete' OR title IS NOT NULL));
