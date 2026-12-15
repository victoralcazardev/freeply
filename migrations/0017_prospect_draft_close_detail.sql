-- The rejection detail a reply draft carries so approving it can document why
-- the lead said no without the operator retyping it on close. Both nullable, so
-- every draft written before this migration keeps working untouched.
--
-- `close_category` is the same closed list agency-os, the Sheet and
-- `PROSPECT_CLOSE_CATEGORIES` share; the CHECK keeps a value outside the list
-- from ever reaching a draft row. `close_phrase` is the lead's own short words,
-- capped at 200 bytes by the API.
ALTER TABLE prospect_drafts ADD COLUMN close_category TEXT
  CHECK (close_category IS NULL OR close_category IN (
    'no_le_interesa_ahora', 'dinero', 'tiempo', 'desconfianza',
    'fuera_de_nicho', 'ya_tiene_agencia', 'sin_respuesta', 'otro'
  ));

ALTER TABLE prospect_drafts ADD COLUMN close_phrase TEXT;
