-- Annonces de fête : un titre et un décor (fleurs, feux d'artifice, guirlande).
-- Les annonces ordinaires n'ont ni l'un ni l'autre et ne changent pas.
ALTER TABLE announcements DROP CONSTRAINT announcements_level_check;
ALTER TABLE announcements
  ADD CONSTRAINT announcements_level_check CHECK (level IN ('info', 'maintenance', 'fete')),
  ADD COLUMN title TEXT CHECK (char_length(title) BETWEEN 1 AND 40),
  ADD COLUMN decor TEXT CHECK (decor IN ('fleurs', 'feux', 'guirlande')),
  ADD CONSTRAINT announcements_fete_check
    CHECK ((level = 'fete') = (title IS NOT NULL) AND (level = 'fete') = (decor IS NOT NULL));
