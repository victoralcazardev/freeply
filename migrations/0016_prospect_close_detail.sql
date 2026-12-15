-- Why a thread closed, in the lead's own terms: a closed category and the short
-- phrase they said (T11 of agency-os `coproduccion-v3`). Both nullable, so every
-- row written before this migration keeps working untouched and `close_reason`
-- keeps its four values.
--
-- `close_category` is the closed list agency-os and the Sheet share; the CHECK
-- is the same membership rule `db.ts` validates before writing, so a value
-- outside the list can never reach a row. A close a person made without saying
-- why keeps NULL here and is still described by `close_reason` alone.
ALTER TABLE prospect_threads ADD COLUMN close_category TEXT
  CHECK (close_category IS NULL OR close_category IN (
    'no_le_interesa_ahora', 'dinero', 'tiempo', 'desconfianza',
    'fuera_de_nicho', 'ya_tiene_agencia', 'sin_respuesta', 'otro'
  ));

-- The lead's words, one short phrase (200 bytes, capped at the API), not the
-- conversation: NULL when they did not say why, and also for the day-14 close.
ALTER TABLE prospect_threads ADD COLUMN close_phrase TEXT;
