-- «Ya le escribí» (S4/S5 of agency-os `instagram-m1-v2`): Víctor wrote the first
-- message from his phone without pressing «Copiar», so no text was registered
-- and the thread stayed in «M1 por enviar» asking for the same M1 again.
--
-- The mark takes the thread out of every M1 queue without closing it: the state
-- stays `m1_pendiente`, so a later echo or inbound can still enroll it. NULL on
-- every thread written before this migration.
ALTER TABLE prospect_threads ADD COLUMN m1_sent_by_hand_at INTEGER;
