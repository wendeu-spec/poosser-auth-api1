-- Fiche du jour et du lendemain (dépenses et entrées prévues).
--
-- recurrence : deux fréquences de plus, pour ce qui revient chaque jour
-- (taxi, repas de midi). Les tontines gardent leurs trois fréquences.
--
-- skip_dates : jours décochés dans la fiche (« pas demain »), au format
-- AAAA-MM-JJ. L'échéance reste ; elle n'est simplement pas comptée ce jour-là.
--
-- next_event_id : l'occurrence suivante déjà créée. Remplace la recherche par
-- titre, qui confondait deux échéances de même nom (taxi aller, taxi retour) :
-- valider la première arrêtait la seconde.
--
-- day_only : noté dans la fiche pour ce jour-là (« marché, 5 000 »). Ne doit pas
-- être repris dans la proposition de budget du mois suivant (migration 028),
-- qui recopie les échéances ponctuelles et finit par s'appliquer seule.
ALTER TABLE planner_events DROP CONSTRAINT planner_events_recurrence_check;
ALTER TABLE planner_events
  ADD CONSTRAINT planner_events_recurrence_check
    CHECK (recurrence IN ('quotidienne', 'jours_ouvrables', 'hebdomadaire', 'mensuelle', 'trimestrielle')),
  ADD COLUMN skip_dates TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN day_only BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN next_event_id UUID REFERENCES planner_events(id) ON DELETE SET NULL;

CREATE INDEX planner_events_next_event_idx ON planner_events (next_event_id) WHERE next_event_id IS NOT NULL;
