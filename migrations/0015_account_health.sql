-- What the daily cron last found out about Meta still delivering for this
-- account. Additive only: existing rows keep NULLs, which the export reads as
-- "never checked" rather than "unsubscribed" — a check that could not be made
-- must never ask the operator to reconnect a working account.
--
-- `webhook_subscribed` is the answer to GET /me/subscribed_apps: 1 when Meta
-- still lists the `comments` field for this account, 0 when it lists nothing.
-- `webhook_checked_at` is when that answer was given. `webhook_check_error` is
-- the reason a check failed, kept so the export can say what went wrong instead
-- of reporting silence.
ALTER TABLE accounts ADD COLUMN webhook_subscribed INTEGER;
ALTER TABLE accounts ADD COLUMN webhook_checked_at INTEGER;
ALTER TABLE accounts ADD COLUMN webhook_check_error TEXT;
