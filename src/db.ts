import { decrypt, encrypt } from "./crypto";

export interface Account {
  igUserId: string;
  username: string;
  tokenExpiresAt: number | null;
  connectedAt: number;
  /** The refresh cron gave up; only re-authorizing by hand will fix it. */
  needsReconnect: boolean;
  reconnectReason: string | null;
  /** What the daily check last found out — see `recordAccountHealth`. */
  webhookSubscribed: boolean | null;
  webhookCheckedAt: number | null;
  /** Why the check could not be made; null when it was. */
  webhookError: string | null;
}

export interface Campaign {
  id: string;
  igUserId: string;
  name: string;
  mediaId: string | null;
  /** Any one of these fires the campaign. Dedupe still keys on the campaign. */
  keywords: string[];
  matchMode: "whole_word" | "contains";
  /**
   * For an account-wide campaign, whether someone who comments on a second post
   * is messaged again. Ignored when mediaId is set — see dedupeKey().
   */
  dedupeScope: "per_post" | "campaign";
  /**
   * Also answer replies to this account's stories. Only consulted for an
   * account-wide campaign: a campaign pinned to a post is about that post.
   */
  storyReplies: boolean;
  /**
   * The question this campaign contributes to the account's Ice Breakers, or
   * null. Lives on Meta's servers once published — see publishIceBreakers.
   */
  iceBreaker: string | null;
  dmMessage: string;
  publicReply: string | null;
  linkId: string | null;
  active: boolean;
  createdAt: number;
}

/**
 * The key a commenter is claimed under in the account's Durable Object.
 *
 * Not simply the campaign id. An account-wide campaign watches every post, so
 * keying on the campaign alone means the first post someone comments on is the
 * only one that ever answers them — every later post is refused as a duplicate
 * of a message about something else.
 *
 * Falls back to the campaign id when the post isn't known. The webhook's media
 * id is optional and reconciliation always supplies one, so keying on a value
 * that might be absent would let the same comment claim under two different keys
 * depending on which path found it, and be messaged twice. Against a one-shot
 * private reply, one message too few beats one too many.
 *
 * **Assumes Meta's one-shot rule is per comment, not per commenter.** The rest of
 * this codebase says "once per commenter" (see sendPrivateReply), which if taken
 * literally would mean the second post can never be answered at all. The evidence
 * for per-comment is an observed thread on 25 July 2026: on another operator's
 * account, the same person commented on two posts and received two private
 * replies, both carrying Instagram's "messaged you about a comment you made on
 * their post" label. Not verified against our own account. If the stricter reading turns out to be right,
 * the second send is refused by Meta with a code that classify() treats as
 * permanent, so the claim is kept and the row lands as `failed` — visible in the
 * send log rather than silent, and no message is lost that would otherwise have
 * been delivered.
 */
export function dedupeKey(campaign: Campaign, mediaId?: string): string {
  const perPost = campaign.mediaId === null && campaign.dedupeScope === "per_post";
  return perPost && mediaId ? `${campaign.id}#${mediaId}` : campaign.id;
}

export interface Link {
  id: string;
  code: string;
  targetUrl: string;
  clicks: number;
  /** Campaign this link belongs to, or null if its campaign was deleted. */
  campaignName?: string | null;
  /** DMs sent by that campaign — the denominator for click-through. */
  dmsSent?: number;
  /** False sends the destination URL itself, with no wrapping or click data. */
  tracked?: boolean;
}

export interface Send {
  id: string;
  campaignId: string;
  commenterUsername: string | null;
  status: string;
  error: string | null;
  createdAt: number;
}

export function newId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 16);
}

/**
 * Accepts what people actually type. "example.com/x" becomes
 * "https://example.com/x"; anything that still isn't a URL returns null.
 */
export function normalizeUrl(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const url = new URL(withScheme);
    // Reject things like "https://hello" that parse but aren't reachable hosts.
    return url.hostname.includes(".") ? url.toString() : null;
  } catch {
    return null;
  }
}

/** Short, unambiguous code for /l/:code — no 0/O or 1/l/I to misread aloud. */
export function newLinkCode(): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(7));
  return [...bytes].map((b) => alphabet[b % alphabet.length]).join("");
}

/* ---------------------------------------------------------------- accounts */

export async function upsertAccount(
  db: D1Database,
  key: string,
  account: { igUserId: string; username: string; accessToken: string; expiresIn?: number },
): Promise<void> {
  const encrypted = await encrypt(account.accessToken, key);
  const now = Date.now();
  const expiresAt = account.expiresIn ? now + account.expiresIn * 1000 : null;

  await db
    .prepare(
      `INSERT INTO accounts
         (ig_user_id, username, token_encrypted, token_expires_at, connected_at, last_refreshed_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (ig_user_id) DO UPDATE SET
         username = excluded.username,
         token_encrypted = excluded.token_encrypted,
         token_expires_at = excluded.token_expires_at,
         last_refreshed_at = excluded.last_refreshed_at,
         needs_reconnect = 0,
         reconnect_reason = NULL,
         -- A fresh grant carries a fresh subscription (the callback subscribes
         -- it), so the previous check describes a token that no longer exists.
         webhook_subscribed = NULL,
         webhook_checked_at = NULL,
         webhook_check_error = NULL`,
    )
    .bind(account.igUserId, account.username, encrypted, expiresAt, now, now)
    .run();
}

export interface RefreshCandidate {
  igUserId: string;
  username: string;
  tokenExpiresAt: number | null;
  /** When the stored token was issued or last renewed — its age, in effect. */
  lastRefreshedAt: number | null;
  connectedAt: number;
}

/** Long-lived tokens last ~60 days. Only used to schedule a refresh for a token
 *  whose stored expiry is unknown; the refresh itself then records a real one. */
const ASSUMED_TOKEN_LIFETIME_MS = 60 * 24 * 60 * 60 * 1000;

/**
 * Accounts whose token expires soon enough to act on.
 *
 * A NULL expiry — an OAuth response that omitted expires_in — would otherwise
 * never be refreshed and would die silently at ~60 days. Those are included once
 * the stored token is old enough that an assumed 60-day life lands inside the
 * same window, dated from its last refresh or, failing that, when it connected.
 *
 * Already-flagged accounts are excluded: the flag means a human has to
 * re-authorize, and calling Meta once a day until then only fills the log.
 */
export async function accountsDueForRefresh(
  db: D1Database,
  expiringBefore: number,
): Promise<RefreshCandidate[]> {
  const assumedIssueCutoff = expiringBefore - ASSUMED_TOKEN_LIFETIME_MS;
  const { results } = await db
    .prepare(
      `SELECT ig_user_id, username, token_expires_at, last_refreshed_at, connected_at
       FROM accounts
       WHERE needs_reconnect = 0
         AND (
           (token_expires_at IS NOT NULL AND token_expires_at < ?)
           OR (token_expires_at IS NULL
               AND COALESCE(last_refreshed_at, connected_at) < ?)
         )
       ORDER BY token_expires_at`,
    )
    .bind(expiringBefore, assumedIssueCutoff)
    .all<{
      ig_user_id: string;
      username: string;
      token_expires_at: number | null;
      last_refreshed_at: number | null;
      connected_at: number;
    }>();

  return results.map((r) => ({
    igUserId: r.ig_user_id,
    username: r.username,
    tokenExpiresAt: r.token_expires_at,
    lastRefreshedAt: r.last_refreshed_at,
    connectedAt: r.connected_at,
  }));
}

/** Writes a renewed token back, encrypted, and clears any reconnect flag. */
export async function updateAccountToken(
  db: D1Database,
  key: string,
  igUserId: string,
  accessToken: string,
  expiresIn: number,
): Promise<void> {
  const now = Date.now();
  await db
    .prepare(
      `UPDATE accounts
       SET token_encrypted = ?, token_expires_at = ?, last_refreshed_at = ?,
           needs_reconnect = 0, reconnect_reason = NULL
       WHERE ig_user_id = ?`,
    )
    .bind(await encrypt(accessToken, key), now + expiresIn * 1000, now, igUserId)
    .run();
}

/** Stops the cron retrying and hands the problem to the dashboard's banner. */
export async function markNeedsReconnect(
  db: D1Database,
  igUserId: string,
  reason: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE accounts SET needs_reconnect = 1, reconnect_reason = ? WHERE ig_user_id = ?`,
    )
    .bind(reason.slice(0, 300), igUserId)
    .run();
}

/** Accounts reconciliation should poll: connected, working, and worth polling. */
export async function accountsToReconcile(
  db: D1Database,
): Promise<Array<{ igUserId: string; username: string }>> {
  const { results } = await db
    .prepare(
      `SELECT a.ig_user_id, a.username
       FROM accounts a
       WHERE a.needs_reconnect = 0
         AND EXISTS (SELECT 1 FROM campaigns c
                      WHERE c.ig_user_id = a.ig_user_id AND c.active = 1)
       ORDER BY a.username`,
    )
    .all<{ ig_user_id: string; username: string }>();

  return results.map((r) => ({ igUserId: r.ig_user_id, username: r.username }));
}

/**
 * Comment IDs reconciliation should leave alone — either already settled, or
 * failed often enough that another attempt is just noise.
 *
 * A comment with only failures is deliberately still eligible: the usual cause
 * is an expired token, and once the account is reconnected the lead is still
 * inside its 7-day window and worth recovering.
 */
export async function settledCommentIds(
  db: D1Database,
  igUserId: string,
  since: number,
  maxFailures: number,
): Promise<Set<string>> {
  const { results } = await db
    .prepare(
      `SELECT comment_id,
              SUM(CASE WHEN status IN ('sent','recovered','duplicate') THEN 1 ELSE 0 END) AS settled,
              SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failures
       FROM sends
       WHERE ig_user_id = ? AND created_at > ?
       GROUP BY comment_id`,
    )
    .bind(igUserId, since)
    .all<{ comment_id: string; settled: number; failures: number }>();

  return new Set(
    results.filter((r) => r.settled > 0 || r.failures >= maxFailures).map((r) => r.comment_id),
  );
}

export async function getAccountToken(
  db: D1Database,
  key: string,
  igUserId: string,
): Promise<string | null> {
  const row = await db
    .prepare(`SELECT token_encrypted FROM accounts WHERE ig_user_id = ?`)
    .bind(igUserId)
    .first<{ token_encrypted: string }>();

  return row ? decrypt(row.token_encrypted, key) : null;
}

export async function listAccounts(db: D1Database): Promise<Account[]> {
  const { results } = await db
    .prepare(
      `SELECT ig_user_id, username, token_expires_at, connected_at,
              needs_reconnect, reconnect_reason,
              webhook_subscribed, webhook_checked_at, webhook_check_error
       FROM accounts ORDER BY username`,
    )
    .all<{
      ig_user_id: string;
      username: string;
      token_expires_at: number | null;
      connected_at: number;
      needs_reconnect: number;
      reconnect_reason: string | null;
      webhook_subscribed: number | null;
      webhook_checked_at: number | null;
      webhook_check_error: string | null;
    }>();

  return results.map((r) => ({
    igUserId: r.ig_user_id,
    username: r.username,
    tokenExpiresAt: r.token_expires_at,
    connectedAt: r.connected_at,
    needsReconnect: r.needs_reconnect === 1,
    reconnectReason: r.reconnect_reason,
    webhookSubscribed: r.webhook_subscribed === null ? null : r.webhook_subscribed === 1,
    webhookCheckedAt: r.webhook_checked_at,
    webhookError: r.webhook_check_error,
  }));
}

/**
 * What the daily check found, on the account row.
 *
 * `webhookSubscribed` is a tri-state on purpose: true and false are what Meta
 * answered, and null means the check itself could not be made. Reading null as
 * "unsubscribed" would send the operator to reconnect a working account over a
 * transient Graph failure.
 */
export async function recordAccountHealth(
  db: D1Database,
  igUserId: string,
  h: { webhookSubscribed: boolean | null; error: string | null; checkedAt: number },
): Promise<void> {
  // A failed check (null) keeps a confirmed "missing" (0): only a working check clears it.
  const subscribed =
    h.webhookSubscribed === null ? null : h.webhookSubscribed ? 1 : 0;
  await db
    .prepare(
      `UPDATE accounts
       SET webhook_subscribed = COALESCE(?, CASE WHEN webhook_subscribed = 0 THEN 0 END),
           webhook_checked_at = ?, webhook_check_error = ?
       WHERE ig_user_id = ?`,
    )
    .bind(subscribed, h.checkedAt, h.error === null ? null : h.error.slice(0, 300), igUserId)
    .run();
}

/** What `/api/prospects/export` reports about the sending account (S4). */
export interface AccountHealth {
  needsReconnect: boolean;
  reason: string | null;
  tokenExpiresAt: number | null;
  webhookSubscribed: boolean | null;
  checkedAt: number | null;
}

/** What the export says when Meta lists no comment subscription at all. */
const WEBHOOK_MISSING_REASON = "webhook subscription is missing";

/**
 * The health of the account the prospect pipeline sends from.
 *
 * That is the account whose conversation the CLI is working on — the one of the
 * newest thread — because it is the account a send would go out from. With no
 * thread yet it is the account a new thread would be registered to, the first by
 * name. Null means no account is connected, and the export reports nulls rather
 * than inventing a health.
 *
 * An account Meta no longer delivers for needs the same thing an expired token
 * needs — a reconnect — so both count as `needsReconnect` here. A check that
 * merely failed is not that: it carries its error as the reason and leaves the
 * decision to a human.
 */
export async function sendingAccountHealth(db: D1Database): Promise<AccountHealth | null> {
  const row = await db
    .prepare(
      `SELECT a.token_expires_at, a.needs_reconnect, a.reconnect_reason,
              a.webhook_subscribed, a.webhook_checked_at, a.webhook_check_error
       FROM accounts a
       LEFT JOIN (SELECT ig_user_id, MAX(COALESCE(last_outbound_at, last_inbound_at, created_at))
                           AS last_touch
                    FROM prospect_threads
                   GROUP BY ig_user_id) t
              ON t.ig_user_id = a.ig_user_id
       ORDER BY t.last_touch IS NULL, t.last_touch DESC, a.username ASC
       LIMIT 1`,
    )
    .first<{
      token_expires_at: number | null;
      needs_reconnect: number;
      reconnect_reason: string | null;
      webhook_subscribed: number | null;
      webhook_checked_at: number | null;
      webhook_check_error: string | null;
    }>();
  if (!row) return null;

  const unsubscribed = row.webhook_subscribed === 0;
  return {
    needsReconnect: row.needs_reconnect === 1 || unsubscribed,
    reason:
      row.reconnect_reason ??
      row.webhook_check_error ??
      (unsubscribed ? WEBHOOK_MISSING_REASON : null),
    tokenExpiresAt: row.token_expires_at,
    webhookSubscribed:
      row.webhook_subscribed === null ? null : row.webhook_subscribed === 1,
    checkedAt: row.webhook_checked_at,
  };
}

export async function deleteAccount(db: D1Database, igUserId: string): Promise<void> {
  await db.prepare(`DELETE FROM accounts WHERE ig_user_id = ?`).bind(igUserId).run();
}

/* ---------------------------------------------------------------- settings */

/**
 * Remembers the hostname this instance answers on.
 *
 * The cron has no request to read it from, and a recovered DM has to carry the
 * same tracked-link host a webhook-driven one would.
 */
export async function rememberHost(db: D1Database, host: string): Promise<void> {
  if (!host) return;
  await db
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES ('public_host', ?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .bind(host, Date.now())
    .run();
}

export async function knownHost(db: D1Database): Promise<string | null> {
  const row = await db
    .prepare(`SELECT value FROM settings WHERE key = 'public_host'`)
    .first<{ value: string }>();
  return row?.value ?? null;
}

/**
 * Where the last reconcile run stopped in the account list.
 *
 * Reconciliation processes a bounded slice of accounts per run; without a cursor
 * it would always start from the same end of the username ordering and never
 * reach the tail. Read defensively — anything non-numeric restarts from zero.
 */
export async function getReconcileCursor(db: D1Database): Promise<number> {
  const row = await db
    .prepare(`SELECT value FROM settings WHERE key = 'reconcile_cursor'`)
    .first<{ value: string }>();
  const n = Number(row?.value);
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

export async function setReconcileCursor(db: D1Database, cursor: number): Promise<void> {
  await db
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES ('reconcile_cursor', ?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .bind(String(cursor), Date.now())
    .run();
}

/* ------------------------------------------------------- prospect threads */

export type ProspectState = "m1_pendiente" | "m1_sin_confirmar" | "enrolled" | "closed";

export interface ProspectThread {
  leadId: string;
  igUserId: string;
  igsid: string | null;
  handle: string;
  state: ProspectState;
  m1Sha: string | null;
  version: number;
}

interface ProspectThreadRow {
  lead_id: string;
  ig_user_id: string;
  igsid: string | null;
  handle: string;
  state: string;
  m1_sha: string | null;
  version: number;
}

const toProspectThread = (r: ProspectThreadRow): ProspectThread => ({
  leadId: r.lead_id,
  igUserId: r.ig_user_id,
  igsid: r.igsid,
  handle: r.handle,
  state: r.state as ProspectState,
  m1Sha: r.m1_sha,
  version: r.version,
});

/**
 * Pending threads whose expected M1 has exactly this normalized hash.
 *
 * The caller must require exactly one. More than one means the same text was
 * copied for two leads, and choosing either would be a guess about identity.
 */
export async function pendingM1Threads(
  db: D1Database,
  igUserId: string,
  m1Sha: string,
): Promise<ProspectThread[]> {
  const { results } = await db
    .prepare(
      `SELECT lead_id, ig_user_id, igsid, handle, state, m1_sha, version
       FROM prospect_threads
       WHERE ig_user_id = ? AND state = 'm1_pendiente'
         AND igsid IS NULL AND m1_sha = ?
       ORDER BY lead_id`,
    )
    .bind(igUserId, m1Sha)
    .all<ProspectThreadRow>();

  return results.map(toProspectThread);
}

/** A pending M1 plus what the tolerant fallback needs to compare it. */
export interface PendingM1Candidate extends ProspectThread {
  /** Null when the thread was armed before the copied text was stored. */
  m1CopiedText: string | null;
  /** The lead's name as `prospects` holds it; null when nobody recorded one. */
  name: string | null;
}

interface PendingM1CandidateRow extends ProspectThreadRow {
  m1_copied_text: string | null;
  name: string | null;
}

/**
 * Every armed pending M1 on the account, with the text it was copied from and
 * the lead's name.
 *
 * The exact matcher narrows by hash first; this is the fallback's read, so it
 * cannot filter by text. A thread copied before `m1_copied_text` existed is
 * returned with null rather than left out: the fallback has to know that thread
 * cannot be compared before it can refuse to guess past it. Its hash still
 * matches exactly, which is unaffected by this read.
 */
export async function pendingM1Candidates(
  db: D1Database,
  igUserId: string,
): Promise<PendingM1Candidate[]> {
  const { results } = await db
    .prepare(
      `SELECT lead_id, ig_user_id, igsid, handle, name, state, m1_sha, version,
              m1_copied_text
       FROM prospect_threads
       WHERE ig_user_id = ? AND state = 'm1_pendiente'
         AND igsid IS NULL AND m1_sha IS NOT NULL
       ORDER BY lead_id`,
    )
    .bind(igUserId)
    .all<PendingM1CandidateRow>();

  return results.map((r) => ({
    ...toProspectThread(r),
    name: r.name,
    m1CopiedText: r.m1_copied_text,
  }));
}

/** The enrolled thread a peer id belongs to on this account, if any. */
export async function enrolledThreadByIgsid(
  db: D1Database,
  igUserId: string,
  igsid: string,
): Promise<ProspectThread | null> {
  const row = await db
    .prepare(
      `SELECT lead_id, ig_user_id, igsid, handle, state, m1_sha, version
       FROM prospect_threads
       WHERE ig_user_id = ? AND igsid = ? AND state = 'enrolled'`,
    )
    .bind(igUserId, igsid)
    .first<ProspectThreadRow>();

  return row ? toProspectThread(row) : null;
}

/** Whether the account has any thread still open, so an inbound may need to enroll one. */
export async function hasOpenProspectThreads(
  db: D1Database,
  igUserId: string,
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS ok FROM prospect_threads
       WHERE ig_user_id = ? AND state != 'closed'
       LIMIT 1`,
    )
    .bind(igUserId)
    .first<{ ok: number }>();

  return row !== null;
}

/**
 * The un-enrolled M1 threads on this account whose handle matches, case-insensitively.
 *
 * The inbound handler enrolls only when exactly one comes back: two leads with
 * the same handle are not evidence of which one wrote.
 */
export async function pendingProspectThreadsByHandle(
  db: D1Database,
  igUserId: string,
  handle: string,
): Promise<ProspectThread[]> {
  const { results } = await db
    .prepare(
      `SELECT lead_id, ig_user_id, igsid, handle, state, m1_sha, version
       FROM prospect_threads
       WHERE ig_user_id = ? AND LOWER(handle) = ?
         AND state IN ('m1_pendiente', 'm1_sin_confirmar')
         AND igsid IS NULL
       ORDER BY lead_id`,
    )
    .bind(igUserId, handle)
    .all<ProspectThreadRow>();

  return results.map(toProspectThread);
}

/**
 * Enrolls a pending or unconfirmed thread from a reply whose sender username
 * matched its handle, without inventing the M1 that prompted the reply.
 *
 * The update is conditioned on the state and version read before it, and on
 * no other thread on the account already holding this IGSID (the unique index
 * `(ig_user_id, igsid)` is the backstop). `enrolled_at` is the inbound's own
 * timestamp — the earliest fact this path has. The message itself is stored by
 * `recordProspectInbound`, the same path an already-enrolled reply takes.
 */
export async function enrollProspectThreadFromInbound(
  db: D1Database,
  t: {
    leadId: string;
    igUserId: string;
    igsid: string;
    expectedVersion: number;
    enrolledAt: number;
  },
): Promise<boolean> {
  const now = Date.now();
  const result = await db
    .prepare(
      `UPDATE prospect_threads
       SET igsid = ?, state = 'enrolled', version = version + 1,
           enrolled_at = ?, updated_at = ?
       WHERE lead_id = ? AND ig_user_id = ? AND version = ?
         AND state IN ('m1_pendiente', 'm1_sin_confirmar')
         AND igsid IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM prospect_threads x
           WHERE x.ig_user_id = ? AND x.igsid = ?
         )`,
    )
    .bind(
      t.igsid,
      t.enrolledAt,
      now,
      t.leadId,
      t.igUserId,
      t.expectedVersion,
      t.igUserId,
      t.igsid,
    )
    .run();

  return (result.meta.changes ?? 0) > 0;
}

/**
 * Enrolls the matched pending thread and stores the M1 echo as one step.
 *
 * The update is conditioned on the state and version read before it, so a
 * duplicate delivery cannot enroll twice or bump the conversation version twice.
 * Everything after it is guarded on that update having won the race, and the
 * message insert dedupes a redelivery even then. The M1 draft is closed here
 * because nobody else would: a copied M1 is sent by hand, so no API send ever
 * records it and the CLI kept counting it as work still pending (S3).
 */
export async function enrollProspectThread(
  db: D1Database,
  t: {
    leadId: string;
    igUserId: string;
    igsid: string;
    mid: string;
    text: string;
    sentAt: number;
    expectedVersion: number;
  },
): Promise<boolean> {
  const now = Date.now();
  const nextVersion = t.expectedVersion + 1;
  const results = await db.batch([
    db
      .prepare(
        `UPDATE prospect_threads
         SET igsid = ?, state = 'enrolled', version = version + 1,
             last_outbound_at = ?, enrolled_at = ?, updated_at = ?
         WHERE lead_id = ? AND ig_user_id = ? AND state = 'm1_pendiente'
           AND igsid IS NULL AND version = ?`,
      )
      // `enrolled_at` is the echo's own timestamp, which is when the operator
      // sent the M1 — the moment the follow-up days count from (T19).
      .bind(t.igsid, t.sentAt, t.sentAt, now, t.leadId, t.igUserId, t.expectedVersion),
    // `decided_at` is the echo's own timestamp: when the operator sent it.
    db
      .prepare(
        `UPDATE prospect_drafts SET status = 'sent', decided_at = ?
         WHERE lead_id = ? AND kind = 'm1' AND status = 'waiting'
           AND EXISTS (
             SELECT 1 FROM prospect_threads
             WHERE lead_id = ? AND ig_user_id = ? AND state = 'enrolled'
               AND igsid = ? AND version = ?
           )`,
      )
      .bind(t.sentAt, t.leadId, t.leadId, t.igUserId, t.igsid, nextVersion),
    db
      .prepare(
        `INSERT OR IGNORE INTO prospect_messages
           (mid, lead_id, direction, origin, text, sent_at, created_at)
         SELECT ?, ?, 'out', 'echo_m1', ?, ?, ?
         WHERE EXISTS (
           SELECT 1 FROM prospect_threads
           WHERE lead_id = ? AND ig_user_id = ? AND state = 'enrolled'
             AND igsid = ? AND version = ?
         )`,
      )
      .bind(
        t.mid,
        t.leadId,
        t.text,
        t.sentAt,
        now,
        t.leadId,
        t.igUserId,
        t.igsid,
        nextVersion,
      ),
  ]);

  return (results[0]?.meta.changes ?? 0) > 0;
}

/**
 * Stores one inbound message and advances the thread version, once per `mid`.
 *
 * The NOT EXISTS clause keeps the version from moving on a redelivery even
 * before the insert reaches its own unique key.
 */
export async function recordProspectInbound(
  db: D1Database,
  t: {
    leadId: string;
    igUserId: string;
    igsid: string;
    mid: string;
    text: string;
    sentAt: number;
  },
): Promise<boolean> {
  const now = Date.now();
  const results = await db.batch([
    db
      .prepare(
        `UPDATE prospect_threads
         SET version = version + 1, last_inbound_at = ?, updated_at = ?
         WHERE lead_id = ? AND ig_user_id = ? AND state = 'enrolled' AND igsid = ?
           AND NOT EXISTS (SELECT 1 FROM prospect_messages WHERE mid = ?)`,
      )
      .bind(t.sentAt, now, t.leadId, t.igUserId, t.igsid, t.mid),
    db
      .prepare(
        `INSERT OR IGNORE INTO prospect_messages
           (mid, lead_id, direction, origin, text, sent_at, created_at)
         SELECT ?, ?, 'in', 'webhook', ?, ?, ?
         WHERE EXISTS (
           SELECT 1 FROM prospect_threads
           WHERE lead_id = ? AND ig_user_id = ? AND state = 'enrolled' AND igsid = ?
         )`,
      )
      .bind(t.mid, t.leadId, t.text, t.sentAt, now, t.leadId, t.igUserId, t.igsid),
  ]);

  return (results[0]?.meta.changes ?? 0) > 0;
}

/**
 * How a hand-sent message finds its thread: the webhook has the peer id the echo
 * arrived from, the page only has the draft it is answering.
 *
 * The draft form also requires the decision that won, fenced by the timestamp it
 * wrote: a «Salió» that raced another answer — or that arrives from a page stale
 * enough for another path to have sent the draft — must not bump the version or
 * store a message for a send nobody confirmed with this button.
 */
type HandSentScope =
  | { by: "peer"; igUserId: string; igsid: string }
  | { by: "draft"; draftId: string; decidedAt: number };

/**
 * The echo of a reply «Salió» already recorded.
 *
 * The page stores the message the operator sent by hand the moment he confirms
 * it, because no API send and no other row will ever say it went out, and gives
 * it a mid of its own (`manual:<draft_id>`). Meta's copy arrives later with a
 * mid nothing here has seen, so by mid alone it is a second message: two
 * outbound rows and two version bumps for a DM the lead saw once. The one thing
 * that says it is the same DM is that the manual row is still the thread's last
 * message — anything recorded after it means the operator may have written the
 * same words again, and then it is stored as its own message.
 *
 * Two binds: the lead, and the text that has to match.
 */
const NOT_THE_ECHO_OF_A_HAND_SENT_REPLY = `NOT EXISTS (
           SELECT 1 FROM prospect_messages m
           WHERE m.mid = (SELECT x.mid FROM prospect_messages x
                          WHERE x.lead_id = ?
                          ORDER BY x.sent_at DESC, x.mid DESC LIMIT 1)
             AND m.direction = 'out' AND m.mid LIKE 'manual:%' AND m.text = ?
         )`;

/**
 * The two statements that record a message the account sent outside the API.
 *
 * Both are idempotent on the `mid`: the version moves only if no row with that
 * mid exists yet, and the insert is `INSERT OR IGNORE` on the primary key. The
 * version moves for the same reason an inbound one does — every draft written
 * before this message answered a conversation that no longer ends where it did.
 *
 * The echo form also refuses the copy of a message the page already recorded:
 * see `NOT_THE_ECHO_OF_A_HAND_SENT_REPLY`.
 */
function handSentStatements(
  db: D1Database,
  t: { leadId: string; mid: string; text: string; sentAt: number; now: number },
  scope: HandSentScope,
): { thread: D1PreparedStatement; message: D1PreparedStatement } {
  const where =
    scope.by === "peer"
      ? {
          sql:
            "ig_user_id = ? AND state = 'enrolled' AND igsid = ? AND " +
            NOT_THE_ECHO_OF_A_HAND_SENT_REPLY,
          binds: [scope.igUserId, scope.igsid, t.leadId, t.text],
        }
      : {
          sql:
            "state = 'enrolled' AND EXISTS (SELECT 1 FROM prospect_drafts " +
            "WHERE draft_id = ? AND status = 'sent' AND decided_at = ?)",
          binds: [scope.draftId, scope.decidedAt],
        };

  return {
    thread: db
      .prepare(
        `UPDATE prospect_threads
         SET version = version + 1, last_outbound_at = ?, updated_at = ?
         WHERE lead_id = ? AND ${where.sql}
           AND NOT EXISTS (SELECT 1 FROM prospect_messages WHERE mid = ?)`,
      )
      .bind(t.sentAt, t.now, t.leadId, ...where.binds, t.mid),
    message: db
      .prepare(
        `INSERT OR IGNORE INTO prospect_messages
           (mid, lead_id, direction, origin, text, sent_at, created_at)
         SELECT ?, ?, 'out', 'owner', ?, ?, ?
         WHERE EXISTS (
           SELECT 1 FROM prospect_threads
           WHERE lead_id = ? AND ${where.sql}
         )`,
      )
      .bind(t.mid, t.leadId, t.text, t.sentAt, t.now, t.leadId, ...where.binds),
  };
}

/**
 * Stores a message the operator typed on his phone and freezes the conversation
 * around it.
 *
 * An echo on an enrolled thread whose `mid` is not one of our recorded sends is
 * the account talking to a lead we already know — the only way a message written
 * by hand is visible to the Worker at all. Advancing the version is what tells
 * every draft it was written against a conversation that has moved on, and the
 * drafts are retired in the same transaction: a reply written before this
 * message must be redrafted, not sent as if it answered it.
 *
 * The `NOT EXISTS` guard is by `mid`, so a redelivery writes nothing at all. It
 * is checked before the insert below rather than after, because statements in a
 * batch run in order. The second guard is the other way the same DM arrives
 * twice: «Salió» stored it under a mid of the page's own, and the echo carries
 * Meta's. That statement writes no row and no version — see
 * `NOT_THE_ECHO_OF_A_HAND_SENT_REPLY`.
 */
export async function recordProspectOwnerMessage(
  db: D1Database,
  t: {
    leadId: string;
    igUserId: string;
    igsid: string;
    mid: string;
    text: string;
    sentAt: number;
  },
): Promise<boolean> {
  const now = Date.now();
  const sent = handSentStatements(
    db,
    { leadId: t.leadId, mid: t.mid, text: t.text, sentAt: t.sentAt, now },
    { by: "peer", igUserId: t.igUserId, igsid: t.igsid },
  );
  const results = await db.batch([
    sent.thread,
    // Guarded like the two above: an echo that writes nothing must retire
    // nothing either, or a draft written after the manual row is dropped over a
    // message the thread already held.
    db
      .prepare(
        `UPDATE prospect_drafts SET status = 'invalidated'
         WHERE lead_id = ? AND status IN ('waiting', 'approved')
           AND NOT EXISTS (SELECT 1 FROM prospect_messages WHERE mid = ?)
           AND ${NOT_THE_ECHO_OF_A_HAND_SENT_REPLY}`,
      )
      .bind(t.leadId, t.mid, t.leadId, t.text),
    sent.message,
  ]);

  return (results[0]?.meta.changes ?? 0) > 0;
}

/* ------------------------------------------------------- prospect API rows */

/**
 * A thread as the JSON API reports it. `igsid` is deliberately absent: it is
 * how the webhook recognises a lead, not something a client has any use for.
 */
export interface ProspectThreadDetail {
  leadId: string;
  igUserId: string;
  igsid: string | null;
  handle: string;
  name: string | null;
  nicho: string | null;
  state: ProspectState;
  m1Sha: string | null;
  m1RegisteredAt: number | null;
  /** «Ya le escribí» (S5): when the M1 was marked as written by hand, or null.
   *  It leaves every M1 queue without closing the thread. */
  m1SentByHandAt: number | null;
  version: number;
  lastInboundAt: number | null;
  lastOutboundAt: number | null;
  /** The M1 echo's timestamp — when the thread enrolled, and what the
   *  follow-up days count from. Null until that echo arrives. */
  enrolledAt: number | null;
  /** "Hecho" on the follow-up queue's touch step (T19). */
  touchDoneAt: number | null;
  /** "Enviado" on the follow-up queue's DM step (T19). */
  followupSentAt: number | null;
  /** `no_reply` when the scheduled job closed it; null for every other close. */
  closeReason: string | null;
  /** The closed list's fine category for why it closed; null when nobody said. */
  closeCategory: string | null;
  /** The lead's own short phrase; null when they did not say why. */
  closePhrase: string | null;
  /** JSON text of the profile read (T14). Never an id Meta gave us (L12). */
  profileSummary: string | null;
  /** When that profile was read; the gate's `profile_read` evidence. */
  profileReadAt: number | null;
  createdAt: number;
  updatedAt: number;
}

interface ProspectThreadDetailRow {
  lead_id: string;
  ig_user_id: string;
  igsid: string | null;
  handle: string;
  name: string | null;
  nicho: string | null;
  state: string;
  m1_sha: string | null;
  m1_registered_at: number | null;
  m1_sent_by_hand_at: number | null;
  version: number;
  last_inbound_at: number | null;
  last_outbound_at: number | null;
  enrolled_at: number | null;
  touch_done_at: number | null;
  followup_sent_at: number | null;
  close_reason: string | null;
  close_category: string | null;
  close_phrase: string | null;
  profile_summary: string | null;
  profile_read_at: number | null;
  created_at: number;
  updated_at: number;
}

const PROSPECT_THREAD_COLUMNS = `lead_id, ig_user_id, igsid, handle, name, nicho, state, m1_sha,
         m1_registered_at, m1_sent_by_hand_at, version, last_inbound_at, last_outbound_at, enrolled_at,
         touch_done_at, followup_sent_at, close_reason, close_category, close_phrase,
         profile_summary, profile_read_at, created_at, updated_at`;

const toProspectThreadDetail = (r: ProspectThreadDetailRow): ProspectThreadDetail => ({
  leadId: r.lead_id,
  igUserId: r.ig_user_id,
  igsid: r.igsid,
  handle: r.handle,
  name: r.name,
  nicho: r.nicho,
  state: r.state as ProspectState,
  m1Sha: r.m1_sha,
  m1RegisteredAt: r.m1_registered_at,
  m1SentByHandAt: r.m1_sent_by_hand_at,
  version: r.version,
  lastInboundAt: r.last_inbound_at,
  lastOutboundAt: r.last_outbound_at,
  enrolledAt: r.enrolled_at,
  touchDoneAt: r.touch_done_at,
  followupSentAt: r.followup_sent_at,
  closeReason: r.close_reason,
  closeCategory: r.close_category,
  closePhrase: r.close_phrase,
  profileSummary: r.profile_summary,
  profileReadAt: r.profile_read_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export type ProspectDraftKind = "m1" | "reply";
export type ProspectDraftStatus =
  | "waiting"
  | "approved"
  | "invalidated"
  | "skipped"
  | "sent"
  | "expired"
  | "send_state_unknown";

export interface ProspectDraft {
  draftId: string;
  leadId: string;
  kind: ProspectDraftKind;
  stage: string | null;
  text: string;
  baseVersion: number;
  /** The M1 variant this draft was written under (L25); replies have none. */
  variantId: string | null;
  /** Rejection detail for approving a rejection reply draft; null otherwise. */
  closeCategory: ProspectCloseCategory | null;
  closePhrase: string | null;
  status: ProspectDraftStatus;
  decidedAt: number | null;
  decidedText: string | null;
  createdAt: number;
}

interface ProspectDraftRow {
  draft_id: string;
  lead_id: string;
  kind: string;
  stage: string | null;
  text: string;
  base_version: number;
  variant_id?: string | null;
  close_category?: string | null;
  close_phrase?: string | null;
  status: string;
  decided_at: number | null;
  decided_text: string | null;
  created_at: number;
}

/** One list, used by every read: a dropped column would read as `undefined`, not as an error. */
const PROSPECT_DRAFT_COLUMNS = `draft_id, lead_id, kind, stage, text, base_version, variant_id, status,
         decided_at, decided_text, created_at, close_category, close_phrase`;

const toProspectDraft = (r: ProspectDraftRow): ProspectDraft => ({
  draftId: r.draft_id,
  leadId: r.lead_id,
  kind: r.kind as ProspectDraftKind,
  stage: r.stage,
  text: r.text,
  baseVersion: r.base_version,
  variantId: r.variant_id ?? null,
  closeCategory: (r.close_category as ProspectCloseCategory | null) ?? null,
  closePhrase: r.close_phrase ?? null,
  status: r.status as ProspectDraftStatus,
  decidedAt: r.decided_at,
  decidedText: r.decided_text,
  createdAt: r.created_at,
});

export interface ProspectMessage {
  mid: string;
  leadId: string;
  direction: "in" | "out";
  origin: string;
  text: string;
  sentAt: number;
  draftedAt: number | null;
  answeredAt: number | null;
}

interface ProspectMessageRow {
  mid: string;
  lead_id: string;
  direction: string;
  origin: string;
  text: string;
  sent_at: number;
  drafted_at: number | null;
  answered_at: number | null;
}

const toProspectMessage = (r: ProspectMessageRow): ProspectMessage => ({
  mid: r.mid,
  leadId: r.lead_id,
  direction: r.direction === "in" ? "in" : "out",
  origin: r.origin,
  text: r.text,
  sentAt: r.sent_at,
  draftedAt: r.drafted_at,
  answeredAt: r.answered_at,
});

export async function getProspectThread(
  db: D1Database,
  leadId: string,
): Promise<ProspectThreadDetail | null> {
  const row = await db
    .prepare(`SELECT ${PROSPECT_THREAD_COLUMNS} FROM prospect_threads WHERE lead_id = ?`)
    .bind(leadId)
    .first<ProspectThreadDetailRow>();

  return row ? toProspectThreadDetail(row) : null;
}

/**
 * Creates or refreshes a thread from the Sheet's columns.
 *
 * The conflict branch only touches what the Sheet owns. Enrollment, the M1 hash
 * and the conversation version belong to the webhook, and a Sheet resync must
 * never roll them back.
 */
export async function upsertProspectThread(
  db: D1Database,
  t: {
    leadId: string;
    igUserId: string;
    handle: string;
    name: string | null;
    nicho: string | null;
    /** Profile evidence to record with this refresh; the stored one is kept otherwise. */
    profile?: { summary: string; readAt: number } | null;
  },
): Promise<ProspectThreadDetail> {
  const now = Date.now();
  const profileSummary = t.profile?.summary ?? null;
  const profileReadAt = t.profile?.readAt ?? null;
  await db
    .prepare(
      `INSERT INTO prospect_threads
         (lead_id, ig_user_id, igsid, handle, name, nicho, state, m1_sha, m1_registered_at,
          version, last_inbound_at, last_outbound_at, profile_summary, profile_read_at,
          created_at, updated_at)
       VALUES (?, ?, NULL, ?, ?, ?, 'm1_pendiente', NULL, NULL, 0, NULL, NULL, ?, ?, ?, ?)
       ON CONFLICT (lead_id) DO UPDATE SET
         handle = excluded.handle,
         name = excluded.name,
         nicho = excluded.nicho,
         -- Evidence a reply depends on is only ever added: a Sheet resync that
         -- says nothing about the profile must not erase a read that happened.
         profile_summary = COALESCE(excluded.profile_summary, profile_summary),
         profile_read_at = COALESCE(excluded.profile_read_at, profile_read_at),
         updated_at = excluded.updated_at`,
    )
    .bind(
      t.leadId,
      t.igUserId,
      t.handle,
      t.name,
      t.nicho,
      profileSummary,
      profileReadAt,
      now,
      now,
    )
    .run();

  const thread = await getProspectThread(db, t.leadId);
  if (!thread) throw new Error(`prospect thread ${t.leadId} vanished after upsert`);
  return thread;
}

/**
 * Records the text whose echo enrolls the thread.
 *
 * Any earlier pending text is replaced, which is what the "M1 sin confirmar"
 * retry does. The text itself is kept beside its hash: the page that the copy
 * answers with has to render it and hand it back to the clipboard, and the
 * draft it was edited from is not the same text. A thread that already has an
 * igsid is enrolled and cannot be re-armed; the caller reports that as
 * `already_enrolled`.
 */
export async function registerProspectM1(
  db: D1Database,
  t: { leadId: string; m1Sha: string; text: string },
): Promise<boolean> {
  const now = Date.now();
  const result = await db
    .prepare(
      `UPDATE prospect_threads
       SET m1_sha = ?, m1_copied_text = ?, m1_registered_at = ?,
           state = 'm1_pendiente', updated_at = ?
       WHERE lead_id = ? AND igsid IS NULL AND state != 'closed'`,
    )
    .bind(t.m1Sha, t.text, now, now, t.leadId)
    .run();

  return (result.meta.changes ?? 0) > 0;
}

/**
 * What "Copiar" registered for this thread: the notice the copy re-renders.
 *
 * Read by the page only, from the lead id the redirect names. A thread that was
 * never copied has nothing to show, so a hand-written `?copied=` renders no
 * notice rather than an empty one.
 */
export async function prospectCopiedM1(
  db: D1Database,
  leadId: string,
): Promise<{ leadId: string; handle: string; name: string | null; text: string } | null> {
  if (leadId === "") return null;

  const row = await db
    .prepare(
      `SELECT lead_id, handle, name, m1_copied_text FROM prospect_threads
       WHERE lead_id = ? AND m1_copied_text IS NOT NULL`,
    )
    .bind(leadId)
    .first<{ lead_id: string; handle: string; name: string | null; m1_copied_text: string }>();

  return row
    ? { leadId: row.lead_id, handle: row.handle, name: row.name, text: row.m1_copied_text }
    : null;
}

export async function getProspectDraft(
  db: D1Database,
  draftId: string,
): Promise<ProspectDraft | null> {
  const row = await db
    .prepare(`SELECT * FROM prospect_drafts WHERE draft_id = ?`)
    .bind(draftId)
    .first<ProspectDraftRow>();

  return row ? toProspectDraft(row) : null;
}

/** One row per `draft_id`; false means it was already there. */
export async function insertProspectDraft(
  db: D1Database,
  d: ProspectDraft,
): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT OR IGNORE INTO prospect_drafts
         (draft_id, lead_id, kind, stage, text, base_version, variant_id, close_category,
          close_phrase, status, decided_at, decided_text, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      d.draftId,
      d.leadId,
      d.kind,
      d.stage,
      d.text,
      d.baseVersion,
      d.variantId,
      d.closeCategory,
      d.closePhrase,
      d.status,
      d.decidedAt,
      d.decidedText,
      d.createdAt,
    )
    .run();

  return (result.meta.changes ?? 0) > 0;
}

/* ------------------------------------------------------- prospect sending */

/**
 * The thread's last message in either direction — whose turn it is.
 *
 * An API reply only makes sense while the lead has the last word: answering our
 * own last message is not a reply, and Meta refuses it anyway.
 */
export async function latestProspectMessage(
  db: D1Database,
  leadId: string,
): Promise<ProspectMessage | null> {
  const row = await db
    .prepare(
      `SELECT mid, lead_id, direction, origin, text, sent_at, drafted_at, answered_at
       FROM prospect_messages WHERE lead_id = ?
       ORDER BY sent_at DESC, mid DESC LIMIT 1`,
    )
    .bind(leadId)
    .first<ProspectMessageRow>();

  return row ? toProspectMessage(row) : null;
}

/**
 * Whether this idempotency key is already spent on this thread.
 *
 * `idem` is our own key for an API send — the draft id — and the unique index on
 * `(lead_id, idem)` makes it binding even if two writers race.
 */
export async function prospectMessageByIdem(
  db: D1Database,
  leadId: string,
  idem: string,
): Promise<boolean> {
  const row = await db
    .prepare(`SELECT 1 AS found FROM prospect_messages WHERE lead_id = ? AND idem = ?`)
    .bind(leadId, idem)
    .first<{ found: number }>();

  return row !== null;
}

/** Whether Meta's id for this message is already stored. */
export async function prospectMessageExists(db: D1Database, mid: string): Promise<boolean> {
  const row = await db
    .prepare(`SELECT 1 AS found FROM prospect_messages WHERE mid = ?`)
    .bind(mid)
    .first<{ found: number }>();

  return row !== null;
}

/**
 * Stores a confirmed API reply and settles the conversation around it.
 *
 * The writes belong together: the message itself, the version it moves, the
 * inbound it answers, and the draft it came from. The message keeps the `mid`
 * Meta returned, which is what tells T8's echo handler that the copy arriving on
 * the webhook is our own send and not a message the operator typed on his phone.
 */
export async function recordProspectSent(
  db: D1Database,
  s: {
    mid: string;
    leadId: string;
    igUserId: string;
    igsid: string;
    draftId: string;
    text: string;
    sentAt: number;
    /** The lead's message this reply answers, if the checks found one. */
    inboundMid: string | null;
  },
): Promise<void> {
  const draft = await getProspectDraft(db, s.draftId);
  const statements = [
    db
      .prepare(
        `UPDATE prospect_threads
         SET version = version + 1, last_outbound_at = ?, updated_at = ?
         WHERE lead_id = ? AND ig_user_id = ? AND state = 'enrolled' AND igsid = ?`,
      )
      .bind(s.sentAt, s.sentAt, s.leadId, s.igUserId, s.igsid),
    db
      .prepare(
        `INSERT OR IGNORE INTO prospect_messages
           (mid, lead_id, direction, origin, text, sent_at, idem, created_at)
         VALUES (?, ?, 'out', 'api', ?, ?, ?, ?)`,
      )
      .bind(s.mid, s.leadId, s.text, s.sentAt, s.draftId, s.sentAt),
    db
      .prepare(
        `UPDATE prospect_drafts SET status = 'sent'
         WHERE draft_id = ? AND status IN ('approved', 'waiting')`,
      )
      .bind(s.draftId),
  ];
  if (s.inboundMid !== null) {
    statements.push(
      db
        .prepare(
          `UPDATE prospect_messages SET answered_at = ?
           WHERE mid = ? AND lead_id = ? AND direction = 'in'`,
        )
        .bind(s.sentAt, s.inboundMid, s.leadId),
    );
  }
  if (draft) {
    const detail = draftCloseDetailStatement(db, draft, s.sentAt);
    if (detail) statements.push(detail);
  }

  await db.batch(statements);
}

/* ------------------------------------------------- goals for the mobile page */

/**
 * A registered M1 with no echo after this long is shown as unconfirmed.
 *
 * Copying and sending are seconds apart on a phone, and the echo lands right
 * after the send, so half an hour is already generous. The state is derived, not
 * written: rendering the page never touches D1.
 */
export const M1_UNCONFIRMED_AFTER_MS = 30 * 60 * 1000;

/** Meta stops letting the API answer a lead 24 h after their last message. */
export const MESSAGE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** From here the page flags the draft, so a slow session still has time left. */
export const WINDOW_WARNING_MS = 20 * 60 * 60 * 1000;

/** A thread waiting for its first DM, with the CLI's draft as the starting text. */
export interface ProspectM1Item {
  thread: ProspectThreadDetail;
  /** The latest `m1` draft, or null when the CLI has not drafted one yet. */
  text: string | null;
}

/**
 * The latest M1 draft of a thread: the one its editable box shows and the one
 * whose push order decides where the thread sits in the send queue.
 *
 * Oldest batch first. A thread the CLI drafted twice belongs to the later push,
 * because that is the text a person would copy now.
 */
const M1_DRAFT_ORDER = `(
  SELECT d.created_at FROM prospect_drafts d
   WHERE d.lead_id = prospect_threads.lead_id AND d.kind = 'm1'
   ORDER BY d.created_at DESC, d.draft_id DESC LIMIT 1)`;

const M1_DRAFT_ID = `(
  SELECT d.draft_id FROM prospect_drafts d
   WHERE d.lead_id = prospect_threads.lead_id AND d.kind = 'm1'
   ORDER BY d.created_at DESC, d.draft_id DESC LIMIT 1)`;

/**
 * The M1 queues: what is still uncopied, what was copied and is waiting for its
 * echo, and what was copied so long ago that the echo is not coming.
 *
 * "M1 por enviar" only holds threads never copied (`m1_registered_at IS NULL`),
 * in the order their latest M1 draft was pushed. A copied thread used to stay on
 * top for thirty minutes, which put the same person in front of the operator
 * again and again; it now moves out of the queue immediately and into the
 * collapsed "Copiados, esperando confirmación" section. After
 * `M1_UNCONFIRMED_AFTER_MS` it joins "M1 sin confirmar", where the only way
 * forward is copying it again.
 *
 * A thread marked «Ya le escribí» (`m1_sent_by_hand_at`, S5) is in none of the
 * three: the M1 went out from the phone without being copied, so asking for it
 * again is the bug the mark fixes. It keeps its state, so the echo or an inbound
 * can still enroll it, and `undo` puts it back in the queue its registration
 * belongs to.
 */
export async function prospectM1Queue(
  db: D1Database,
  now = Date.now(),
): Promise<{
  pending: ProspectM1Item[];
  copied: ProspectM1Item[];
  unconfirmed: ProspectM1Item[];
  sentByHand: ProspectThreadDetail[];
}> {
  const cutoff = now - M1_UNCONFIRMED_AFTER_MS;
  const [pendingRows, copiedRows, unconfirmedRows, sentByHandRows] = await Promise.all([
    db
      .prepare(
        `SELECT ${PROSPECT_THREAD_COLUMNS} FROM prospect_threads
         WHERE state = 'm1_pendiente' AND m1_registered_at IS NULL
           AND m1_sent_by_hand_at IS NULL
         ORDER BY ${M1_DRAFT_ORDER} IS NULL ASC,
                  ${M1_DRAFT_ORDER} ASC,
                  ${M1_DRAFT_ID} ASC,
                  created_at ASC, lead_id ASC`,
      )
      .all<ProspectThreadDetailRow>(),
    // Copied, but the echo is still allowed to be in flight. This is the section
    // that used to be the top of the send queue.
    db
      .prepare(
        `SELECT ${PROSPECT_THREAD_COLUMNS} FROM prospect_threads
         WHERE state = 'm1_pendiente' AND m1_registered_at IS NOT NULL
           AND m1_registered_at > ?
           AND m1_sent_by_hand_at IS NULL
         ORDER BY m1_registered_at ASC, lead_id ASC`,
      )
      .bind(cutoff)
      .all<ProspectThreadDetailRow>(),
    // `m1_sin_confirmar` is written when the same text was pending on two leads;
    // the time branch is the copy whose echo never came back.
    db
      .prepare(
        `SELECT ${PROSPECT_THREAD_COLUMNS} FROM prospect_threads
         WHERE m1_sent_by_hand_at IS NULL
           AND (state = 'm1_sin_confirmar'
                OR (state = 'm1_pendiente' AND m1_registered_at IS NOT NULL
                    AND m1_registered_at <= ?))
         ORDER BY COALESCE(m1_registered_at, created_at) ASC, lead_id ASC`,
      )
      .bind(cutoff)
      .all<ProspectThreadDetailRow>(),
    // Marked as written by hand: open, out of every M1 queue, and listed so the
    // mark can be undone.
    db
      .prepare(
        `SELECT ${PROSPECT_THREAD_COLUMNS} FROM prospect_threads
         WHERE m1_sent_by_hand_at IS NOT NULL AND state = 'm1_pendiente'
           AND igsid IS NULL
         ORDER BY m1_sent_by_hand_at DESC, lead_id ASC`,
      )
      .all<ProspectThreadDetailRow>(),
  ]);

  const pending = pendingRows.results.map(toProspectThreadDetail);
  const copied = copiedRows.results.map(toProspectThreadDetail);
  const unconfirmed = unconfirmedRows.results.map(toProspectThreadDetail);
  const sentByHand = sentByHandRows.results.map(toProspectThreadDetail);
  const texts = await latestM1Texts(
    db,
    [...pending, ...copied, ...unconfirmed].map((t) => t.leadId),
  );
  const withText = (t: ProspectThreadDetail): ProspectM1Item => ({
    thread: t,
    text: texts.get(t.leadId) ?? null,
  });

  return {
    pending: pending.map(withText),
    copied: copied.map(withText),
    unconfirmed: unconfirmed.map(withText),
    sentByHand,
  };
}

/** The CLI's latest M1 draft per lead — the starting point of the editable box. */
async function latestM1Texts(
  db: D1Database,
  leadIds: readonly string[],
): Promise<Map<string, string>> {
  const texts = new Map<string, string>();
  for (const ids of chunk(leadIds)) {
    const { results } = await db
      .prepare(
        `SELECT ${PROSPECT_DRAFT_COLUMNS}
         FROM prospect_drafts
         WHERE kind = 'm1' AND lead_id IN (${ids.map(() => "?").join(", ")})
         ORDER BY created_at ASC, draft_id ASC`,
      )
      .bind(...ids)
      .all<ProspectDraftRow>();
    // Oldest first, so the last write for a lead is the draft it should show.
    for (const row of results) texts.set(row.lead_id, row.text);
  }
  return texts;
}

/** A reply draft with the thread it belongs to and the lead's latest message. */
export interface ProspectQueueItem {
  thread: ProspectThreadDetail;
  draft: ProspectDraft;
  inbound: ProspectMessage | null;
}

/**
 * Reply drafts waiting for the operator's OK, oldest wait first.
 *
 * Only threads still inside the 24 h window: a draft past it cannot be answered
 * by the API, so it belongs in the manual queue rather than here.
 */
export async function prospectDraftQueue(
  db: D1Database,
  now = Date.now(),
): Promise<ProspectQueueItem[]> {
  const cutoff = now - MESSAGE_WINDOW_MS;
  const items = await replyDraftItems(db, ["waiting"]);

  return items
    .filter(
      (i) =>
        i.thread.state === "enrolled" &&
        i.thread.lastInboundAt !== null &&
        i.thread.lastInboundAt > cutoff,
    )
    .sort((a, b) => (a.thread.lastInboundAt ?? 0) - (b.thread.lastInboundAt ?? 0));
}

/**
 * What a person has to do by hand: the window is closed, or a send was cut off
 * with no way to know whether it arrived.
 *
 * `send_state_unknown` is never retried automatically — retrying would risk two
 * messages — so a person looks at the thread and says which happened.
 */
export interface ProspectManualItem extends ProspectQueueItem {
  reason: "window_closed" | "send_state_unknown";
}

export async function prospectManualQueue(
  db: D1Database,
  now = Date.now(),
): Promise<ProspectManualItem[]> {
  const cutoff = now - MESSAGE_WINDOW_MS;
  const items = await replyDraftItems(db, ["waiting", "send_state_unknown"]);
  const manual: ProspectManualItem[] = [];

  for (const item of items) {
    // A closed thread is never sent to again, so it has no manual work either.
    if (item.thread.state === "closed") continue;
    if (item.draft.status === "send_state_unknown") {
      manual.push({ ...item, reason: "send_state_unknown" });
      continue;
    }
    const { thread } = item;
    const open =
      thread.state === "enrolled" &&
      thread.lastInboundAt !== null &&
      thread.lastInboundAt > cutoff;
    if (!open) manual.push({ ...item, reason: "window_closed" });
  }

  return manual.sort(
    (a, b) =>
      (a.thread.lastInboundAt ?? a.draft.createdAt) -
      (b.thread.lastInboundAt ?? b.draft.createdAt),
  );
}

/** Reply drafts in the given statuses, with their thread and latest inbound. */
async function replyDraftItems(
  db: D1Database,
  statuses: readonly ProspectDraftStatus[],
): Promise<ProspectQueueItem[]> {
  const { results } = await db
    .prepare(
      `SELECT ${PROSPECT_DRAFT_COLUMNS}
       FROM prospect_drafts
       WHERE kind = 'reply' AND status IN (${statuses.map(() => "?").join(", ")})
       ORDER BY created_at ASC, draft_id ASC`,
    )
    .bind(...statuses)
    .all<ProspectDraftRow>();

  const drafts = results.map(toProspectDraft);
  if (drafts.length === 0) return [];

  const leadIds = [...new Set(drafts.map((d) => d.leadId))];
  const threads = new Map((await prospectThreadsByIds(db, leadIds)).map((t) => [t.leadId, t]));
  const inbound = await latestInboundMessages(db, leadIds);

  return drafts.flatMap((draft) => {
    const thread = threads.get(draft.leadId);
    // A draft whose thread is gone has nothing to show; the foreign key already
    // means it cannot happen, and a page is the wrong place to find out.
    if (!thread) return [];
    return [{ thread, draft, inbound: inbound.get(draft.leadId) ?? null }];
  });
}

async function prospectThreadsByIds(
  db: D1Database,
  leadIds: readonly string[],
): Promise<ProspectThreadDetail[]> {
  const threads: ProspectThreadDetail[] = [];
  for (const ids of chunk(leadIds)) {
    const { results } = await db
      .prepare(
        `SELECT ${PROSPECT_THREAD_COLUMNS} FROM prospect_threads
         WHERE lead_id IN (${ids.map(() => "?").join(", ")})`,
      )
      .bind(...ids)
      .all<ProspectThreadDetailRow>();
    threads.push(...results.map(toProspectThreadDetail));
  }
  return threads;
}

/** Each thread's latest inbound message — what the reply is answering. */
async function latestInboundMessages(
  db: D1Database,
  leadIds: readonly string[],
): Promise<Map<string, ProspectMessage>> {
  const latest = new Map<string, ProspectMessage>();
  for (const ids of chunk(leadIds)) {
    const { results } = await db
      .prepare(
        `SELECT mid, lead_id, direction, origin, text, sent_at, drafted_at, answered_at
         FROM prospect_messages
         WHERE direction = 'in' AND lead_id IN (${ids.map(() => "?").join(", ")})
         ORDER BY sent_at ASC, mid ASC`,
      )
      .bind(...ids)
      .all<ProspectMessageRow>();
    for (const row of results) latest.set(row.lead_id, toProspectMessage(row));
  }
  return latest;
}

/**
 * The ambiguous echo of T4's design: the same copied text was pending on two
 * leads, so which one received it is unknowable. Neither enrolls; both come back
 * to the operator with a retry.
 */
export async function markAmbiguousM1Threads(
  db: D1Database,
  igUserId: string,
  m1Sha: string,
  now = Date.now(),
): Promise<number> {
  const result = await db
    .prepare(
      `UPDATE prospect_threads SET state = 'm1_sin_confirmar', updated_at = ?
       WHERE ig_user_id = ? AND state = 'm1_pendiente' AND igsid IS NULL AND m1_sha = ?`,
    )
    .bind(now, igUserId, m1Sha)
    .run();

  return result.meta.changes ?? 0;
}

/**
 * "Reintentar" on an unconfirmed M1: back to the send queue with nothing
 * registered, because the hash it had points at a text nobody sent.
 */
export async function retryProspectM1(
  db: D1Database,
  leadId: string,
  now = Date.now(),
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE prospect_threads
       SET state = 'm1_pendiente', m1_sha = NULL, m1_copied_text = NULL,
           m1_registered_at = NULL, updated_at = ?
       WHERE lead_id = ? AND igsid IS NULL
         AND state IN ('m1_pendiente', 'm1_sin_confirmar')`,
    )
    .bind(now, leadId)
    .run();

  return (result.meta.changes ?? 0) > 0;
}

/**
 * «Ya le escribí» (S5): the M1 went out from the phone without being copied, so
 * the thread leaves every M1 queue without closing.
 *
 * The state stays `m1_pendiente` — a later echo or inbound can still enroll the
 * thread — and `m1_sin_confirmar` becomes `m1_pendiente` with the mark, because
 * whatever was copied before is not what the lead received. Closed and enrolled
 * threads are refused untouched. A second press is the same mark, not a new
 * write, so neither the timestamp nor `updated_at` moves.
 */
export async function markProspectM1SentByHand(
  db: D1Database,
  leadId: string,
  now = Date.now(),
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE prospect_threads
       SET state = 'm1_pendiente', m1_sent_by_hand_at = ?, updated_at = ?
       WHERE lead_id = ? AND igsid IS NULL
         AND state IN ('m1_pendiente', 'm1_sin_confirmar')
         AND m1_sent_by_hand_at IS NULL`,
    )
    .bind(now, now, leadId)
    .run();
  if ((result.meta.changes ?? 0) > 0) return true;

  const already = await db
    .prepare(
      `SELECT 1 AS ok FROM prospect_threads
       WHERE lead_id = ? AND igsid IS NULL AND m1_sent_by_hand_at IS NOT NULL
         AND state IN ('m1_pendiente', 'm1_sin_confirmar')`,
    )
    .bind(leadId)
    .first<{ ok: number }>();
  return already !== null;
}

/** «Deshacer» on «Escritos a mano»: the thread returns to the M1 queues. */
export async function clearProspectM1SentByHand(
  db: D1Database,
  leadId: string,
  now = Date.now(),
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE prospect_threads SET m1_sent_by_hand_at = NULL, updated_at = ?
       WHERE lead_id = ? AND igsid IS NULL AND state = 'm1_pendiente'
         AND m1_sent_by_hand_at IS NOT NULL`,
    )
    .bind(now, leadId)
    .run();

  return (result.meta.changes ?? 0) > 0;
}

/** Why a person closed a thread. `no_reply` is the one the cron also writes. */
export const PROSPECT_CLOSE_REASONS = [
  "no_interesa",
  "fuera_de_nicho",
  "no_reply",
  "otro",
] as const;

export type ProspectCloseReason = (typeof PROSPECT_CLOSE_REASONS)[number];

export function isProspectCloseReason(value: string): value is ProspectCloseReason {
  return (PROSPECT_CLOSE_REASONS as readonly string[]).includes(value);
}

/**
 * The fine reasons a closed thread may carry — the closed list the Sheet and
 * agency-os share (T11). It is the agent's judgment, so this side only checks
 * membership and never fills one in: a close without a category stays null.
 */
export const PROSPECT_CLOSE_CATEGORIES = [
  "no_le_interesa_ahora",
  "dinero",
  "tiempo",
  "desconfianza",
  "fuera_de_nicho",
  "ya_tiene_agencia",
  "sin_respuesta",
  "otro",
] as const;

export type ProspectCloseCategory = (typeof PROSPECT_CLOSE_CATEGORIES)[number];

export function isProspectCloseCategory(value: string): value is ProspectCloseCategory {
  return (PROSPECT_CLOSE_CATEGORIES as readonly string[]).includes(value);
}

/** The reply stages whose draft is a rejection and documents why on send. */
export const PROSPECT_REJECTION_STAGES = [
  "No interesa",
  "Cierre fuera de nicho",
  "Tras el no",
] as const;

export function isProspectRejectionStage(stage: string | null): boolean {
  return stage !== null && (PROSPECT_REJECTION_STAGES as readonly string[]).includes(stage);
}

/**
 * Copies a rejection reply draft's category/phrase onto its thread when it is
 * sent. `COALESCE` leaves the first detail standing, so a later close without
 * one keeps what the draft recorded, and the thread is never closed here.
 */
function draftCloseDetailStatement(
  db: D1Database,
  draft: ProspectDraft,
  now: number,
  guard?: { sql: string; binds: unknown[] },
): D1PreparedStatement | null {
  if (draft.kind !== "reply" || !isProspectRejectionStage(draft.stage)) return null;
  if (draft.closeCategory === null && draft.closePhrase === null) return null;
  return db
    .prepare(
      `UPDATE prospect_threads
       SET close_category = COALESCE(close_category, ?),
           close_phrase = COALESCE(close_phrase, ?),
           updated_at = ?
       WHERE lead_id = ?${guard ? ` AND ${guard.sql}` : ""}`,
    )
    .bind(
      draft.closeCategory,
      draft.closePhrase,
      now,
      draft.leadId,
      ...(guard?.binds ?? []),
    );
}

export type ProspectCloseOutcome =
  | { ok: true; closed: boolean; thread: ProspectThreadDetail }
  | { ok: false; error: "not_found" | "thread_closed" };

/**
 * Closes a thread by hand and retires every draft that was still sendable.
 *
 * Valid for any open state: `m1_pendiente` (copied or not), `m1_sin_confirmar`
 * and `enrolled`. The close is permanent — the thread can never be re-armed — so
 * a repeated request with the same reason answers `closed: false` and writes
 * nothing, while a different reason is a conflict rather than a silent rewrite
 * of why somebody is not to be contacted. Pending drafts are invalidated in the
 * same batch: a message written before the close must not be sendable after it.
 */
export async function closeProspectThread(
  db: D1Database,
  c: {
    leadId: string;
    reason: ProspectCloseReason;
    closeCategory?: ProspectCloseCategory | null;
    closePhrase?: string | null;
    now?: number;
  },
): Promise<ProspectCloseOutcome> {
  const existing = await getProspectThread(db, c.leadId);
  if (!existing) return { ok: false, error: "not_found" };

  if (existing.state === "closed") {
    if (existing.closeReason !== c.reason) return { ok: false, error: "thread_closed" };
    // A close that raced an earlier one may have left a draft behind; the
    // invariant "a closed thread has nothing sendable" is restored here.
    await invalidateProspectDrafts(db, c.leadId);
    return { ok: true, closed: false, thread: existing };
  }

  const now = c.now ?? Date.now();
  const category = c.closeCategory ?? null;
  if (category !== null && !isProspectCloseCategory(category)) {
    throw new Error(`unknown close_category: ${category}`);
  }
  const results = await db.batch([
    db
      .prepare(
        `UPDATE prospect_threads SET state = 'closed', close_reason = ?,
                close_category = COALESCE(close_category, ?),
                close_phrase = COALESCE(close_phrase, ?), updated_at = ?
         WHERE lead_id = ? AND state != 'closed'`,
      )
      .bind(c.reason, category, c.closePhrase ?? null, now, c.leadId),
    db
      .prepare(
        `UPDATE prospect_drafts SET status = 'invalidated'
         WHERE lead_id = ? AND status IN ('waiting', 'approved')`,
      )
      .bind(c.leadId),
  ]);

  if ((results[0]?.meta.changes ?? 0) === 0) {
    const raced = await getProspectThread(db, c.leadId);
    if (!raced) return { ok: false, error: "not_found" };
    if (raced.state === "closed" && raced.closeReason === c.reason) {
      return { ok: true, closed: false, thread: raced };
    }
    return { ok: false, error: "thread_closed" };
  }

  const thread = await getProspectThread(db, c.leadId);
  if (!thread) return { ok: false, error: "not_found" };
  return { ok: true, closed: true, thread };
}

/** The drafts of a thread that could still have been sent before it closed. */
async function invalidateProspectDrafts(db: D1Database, leadId: string): Promise<void> {
  await db
    .prepare(
      `UPDATE prospect_drafts SET status = 'invalidated'
       WHERE lead_id = ? AND status IN ('waiting', 'approved')`,
    )
    .bind(leadId)
    .run();
}

/**
 * The drafts of a thread that could still be sent, read before they are retired.
 *
 * An owner message invalidates every pending draft in the same transaction, so
 * the ids have to be collected first — they are what tells the account's outbox
 * to drop any retry queued behind them.
 */
export async function pendingProspectDraftIds(
  db: D1Database,
  leadId: string,
): Promise<string[]> {
  const { results } = await db
    .prepare(
      `SELECT draft_id FROM prospect_drafts
       WHERE lead_id = ? AND status IN ('waiting', 'approved')
       ORDER BY draft_id`,
    )
    .bind(leadId)
    .all<{ draft_id: string }>();

  return results.map((r) => r.draft_id);
}

/**
 * One draft decision, as the page records it.
 *
 * `from` is the status the caller believes the draft is in: an approval that
 * races a decision already made changes nothing and says so, rather than
 * overwriting an answer somebody gave a moment earlier.
 */
export async function decideProspectDraft(
  db: D1Database,
  d: {
    draftId: string;
    from: readonly ProspectDraftStatus[];
    status: ProspectDraftStatus;
    decidedText: string | null;
    decidedAt: number | null;
  },
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE prospect_drafts SET status = ?, decided_text = ?, decided_at = ?
       WHERE draft_id = ? AND status IN (${d.from.map(() => "?").join(", ")})`,
    )
    .bind(d.status, d.decidedText, d.decidedAt, d.draftId, ...d.from)
    .run();

  return (result.meta.changes ?? 0) > 0;
}

/**
 * «Salió»: marks the draft sent and records the message it was sent from.
 *
 * A reply the operator sends by hand leaves no other trace. No API send records
 * it, and its echo cannot be told from any other message in the conversation, so
 * without this the Sheet keeps the thread as "respondió / contestar" and the
 * 24 h warning never goes out (S8). The `mid` is derived from the draft, which
 * is what makes a repeat — including one whose decision wins again after an
 * unknown send — store nothing; the thread moves in the same batch so a draft
 * written before it is stale exactly as after an echoed owner message.
 *
 * The text is the one the attempt carried: an approval that ended unknown sent
 * `decided_text`, not the draft's original wording, so that is what the lead may
 * have received — and the draft is the only copy of it. `decided_text` is left
 * as it is for the same reason.
 *
 * The answer is whether the draft decision won, not whether a message was
 * written: a decision that lost the race writes neither.
 */
export async function decideProspectDraftSent(
  db: D1Database,
  d: { draftId: string; from: readonly ProspectDraftStatus[]; decidedAt: number },
): Promise<boolean> {
  const draft = await getProspectDraft(db, d.draftId);
  if (draft === null) return false;

  const sent = handSentStatements(
    db,
    {
      leadId: draft.leadId,
      mid: `manual:${d.draftId}`,
      text: draft.decidedText ?? draft.text,
      sentAt: d.decidedAt,
      now: d.decidedAt,
    },
    { by: "draft", draftId: d.draftId, decidedAt: d.decidedAt },
  );

  const detail = draftCloseDetailStatement(db, draft, d.decidedAt, {
    sql:
      "EXISTS (SELECT 1 FROM prospect_drafts " +
      "WHERE draft_id = ? AND status = 'sent' AND decided_at = ?)",
    binds: [d.draftId, d.decidedAt],
  });

  const results = await db.batch([
    db
      .prepare(
        `UPDATE prospect_drafts SET status = 'sent', decided_at = ?
         WHERE draft_id = ? AND status IN (${d.from.map(() => "?").join(", ")})`,
      )
      .bind(d.decidedAt, d.draftId, ...d.from),
    sent.thread,
    sent.message,
    ...(detail ? [detail] : []),
  ]);

  return (results[0]?.meta.changes ?? 0) > 0;
}

/** The lead's latest message, per thread — the one a reply has to answer. */
const LATEST_MESSAGE =
  `(SELECT x.mid FROM prospect_messages x
    WHERE x.lead_id = t.lead_id
    ORDER BY x.sent_at DESC, x.mid DESC LIMIT 1)`;

export interface ProspectWorkItem {
  thread: ProspectThreadDetail;
  /** The unanswered inbound that started the current wait. */
  inbound: ProspectMessage;
  /** The whole conversation, oldest first, so the draft can answer it. */
  messages: ProspectMessage[];
}

/**
 * Enrolled threads whose latest message is the lead's and that still need a
 * reply, oldest wait first.
 *
 * "Needs a reply" means no draft for the current conversation version. A draft
 * written before the last message is stale, and the thread comes back.
 * `invalidated` is the one status that does not count: that draft was retired
 * precisely because the conversation moved on.
 */
export async function prospectWork(
  db: D1Database,
  limit: number,
): Promise<ProspectWorkItem[]> {
  const { results } = await db
    .prepare(
      `SELECT t.lead_id, t.ig_user_id, t.igsid, t.handle, t.name, t.nicho, t.state, t.m1_sha,
              t.m1_registered_at, t.m1_sent_by_hand_at, t.version, t.last_inbound_at, t.last_outbound_at,
              t.enrolled_at, t.touch_done_at, t.followup_sent_at, t.close_reason,
              t.close_category, t.close_phrase,
              t.profile_summary, t.profile_read_at, t.created_at, t.updated_at,
              m.mid AS inbound_mid, m.text AS inbound_text, m.sent_at AS inbound_sent_at,
              m.origin AS inbound_origin, m.drafted_at AS inbound_drafted_at,
              m.answered_at AS inbound_answered_at
       FROM prospect_threads t
       JOIN prospect_messages m ON m.mid = ${LATEST_MESSAGE}
       WHERE t.state = 'enrolled'
         AND m.direction = 'in'
         AND NOT EXISTS (
           SELECT 1 FROM prospect_drafts d
           WHERE d.lead_id = t.lead_id AND d.base_version = t.version
             AND d.status != 'invalidated'
         )
       ORDER BY m.sent_at ASC, t.lead_id ASC
       LIMIT ?`,
    )
    .bind(limit)
    .all<ProspectThreadDetailRow & {
      inbound_mid: string;
      inbound_text: string;
      inbound_sent_at: number;
      inbound_origin: string;
      inbound_drafted_at: number | null;
      inbound_answered_at: number | null;
    }>();

  const items = results.map((r) => ({
    thread: toProspectThreadDetail(r),
    inbound: toProspectMessage({
      mid: r.inbound_mid,
      lead_id: r.lead_id,
      direction: "in",
      origin: r.inbound_origin,
      text: r.inbound_text,
      sent_at: r.inbound_sent_at,
      drafted_at: r.inbound_drafted_at,
      answered_at: r.inbound_answered_at,
    }),
    messages: [] as ProspectMessage[],
  }));

  const byLead = new Map(items.map((i) => [i.thread.leadId, i]));
  for (const message of await prospectMessagesFor(db, [...byLead.keys()])) {
    byLead.get(message.leadId)?.messages.push(message);
  }

  return items;
}

/* ------------------------------------------------- prospect follow-ups (T19) */

const DAY_MS = 86_400_000;

/** From this long after the M1 echo, the no-DM touch is the step due. */
export const FOLLOWUP_TOUCH_AFTER_MS = 3 * DAY_MS;

/** From here the single hand-sent follow-up DM is due, beside an unmarked touch. */
export const FOLLOWUP_DM_AFTER_MS = 7 * DAY_MS;

/** A thread nobody has said anything in for this long is closed `no_reply`. */
export const FOLLOWUP_CLOSE_AFTER_MS = 14 * DAY_MS;

export type ProspectFollowupStep = "toque" | "dm";

export interface ProspectFollowupItem {
  thread: ProspectThreadDetail;
  /** Which of the two manual steps is due right now. */
  step: ProspectFollowupStep;
  /** Whole days since the M1 echo — what the card shows. */
  days: number;
}

/**
 * The "Seguimientos" queue: enrolled threads the lead never answered, with the
 * steps that are due now.
 *
 * "Never answered" is the absence of any inbound message, not a null column: a
 * thread the lead wrote back to leaves the queue the moment that message lands,
 * and the steps themselves are never shown again.
 *
 * One item per step that is due, so a thread can be in the queue twice: from day
 * 7 the DM is due whether or not the touch was done, because dropping an
 * unmarked touch at day 7 hid a step somebody still owed. Each step stops being
 * due when its own mark is set, and a thread past the closing line is left out
 * until the scheduled job closes it, so nothing invites a follow-up to a thread
 * that is about to be retired.
 */
export async function prospectFollowupQueue(
  db: D1Database,
  now = Date.now(),
): Promise<ProspectFollowupItem[]> {
  const touchCutoff = now - FOLLOWUP_TOUCH_AFTER_MS;
  const dmCutoff = now - FOLLOWUP_DM_AFTER_MS;
  const closeCutoff = now - FOLLOWUP_CLOSE_AFTER_MS;

  const { results } = await db
    .prepare(
      `SELECT ${PROSPECT_THREAD_COLUMNS} FROM prospect_threads
       WHERE state = 'enrolled' AND igsid IS NOT NULL
         AND enrolled_at IS NOT NULL AND enrolled_at > ?
         AND NOT EXISTS (
           SELECT 1 FROM prospect_messages m
           WHERE m.lead_id = prospect_threads.lead_id AND m.direction = 'in')
         AND (
           (enrolled_at <= ? AND touch_done_at IS NULL)
           OR (enrolled_at <= ? AND followup_sent_at IS NULL)
         )
       ORDER BY enrolled_at ASC, lead_id ASC`,
    )
    .bind(closeCutoff, touchCutoff, dmCutoff)
    .all<ProspectThreadDetailRow>();

  return results.flatMap((row) => {
    const thread = toProspectThreadDetail(row);
    const enrolledAt = thread.enrolledAt ?? now;
    const days = Math.floor(Math.max(0, now - enrolledAt) / DAY_MS);
    const steps: ProspectFollowupStep[] = [];
    if (enrolledAt <= touchCutoff && thread.touchDoneAt === null) steps.push("toque");
    if (enrolledAt <= dmCutoff && thread.followupSentAt === null) steps.push("dm");
    return steps.map((step) => ({ thread, step, days }));
  });
}

/**
 * "Hecho" on the touch step: a comment on a post or a reply to a story, never a
 * new DM.
 *
 * Marks the step once, for a thread that is still in the queue and old enough
 * for the step to be due — one the lead has answered, one that already has the
 * mark and one that is still inside its first three days are all refused rather
 * than overwritten. It stays markable after the DM step was sent: the touch is a
 * separate step, and dropping it there is how it used to go missing.
 */
export async function markProspectTouchDone(
  db: D1Database,
  leadId: string,
  now = Date.now(),
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE prospect_threads SET touch_done_at = ?, updated_at = ?
       WHERE lead_id = ? AND state = 'enrolled' AND igsid IS NOT NULL
         AND enrolled_at IS NOT NULL AND enrolled_at <= ?
         AND touch_done_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM prospect_messages m
           WHERE m.lead_id = prospect_threads.lead_id AND m.direction = 'in')`,
    )
    .bind(now, now, leadId, now - FOLLOWUP_TOUCH_AFTER_MS)
    .run();

  return (result.meta.changes ?? 0) > 0;
}

/**
 * "Enviado" on the DM step: the operator sent the follow-up from his phone.
 *
 * Nothing is stored from what he wrote — the page copies it and he pastes it —
 * and nothing is sent: this records that the one manual DM happened, which is
 * what keeps the queue from asking for it twice. The day-7 gate is part of the
 * write: a DM marked on day 2 would tell the queue the single follow-up is spent
 * when nothing had been sent yet.
 */
export async function markProspectFollowupSent(
  db: D1Database,
  leadId: string,
  now = Date.now(),
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE prospect_threads SET followup_sent_at = ?, updated_at = ?
       WHERE lead_id = ? AND state = 'enrolled' AND igsid IS NOT NULL
         AND enrolled_at IS NOT NULL AND enrolled_at <= ?
         AND followup_sent_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM prospect_messages m
           WHERE m.lead_id = prospect_threads.lead_id AND m.direction = 'in')`,
    )
    .bind(now, now, leadId, now - FOLLOWUP_DM_AFTER_MS)
    .run();

  return (result.meta.changes ?? 0) > 0;
}

/** A thread the scheduled pass closed, with what the caller has to retire. */
export interface ProspectClosedFollowup {
  leadId: string;
  /** The account whose outbox may still hold a retry for this thread. */
  igUserId: string;
  /** Drafts that could still have been sent; their outbox retries are dropped. */
  draftIds: string[];
}

/**
 * Closes the threads that have been silent for fourteen days.
 *
 * Two ways to be silent, one reason: the thread the lead never answered since
 * its M1 echo, and the thread the lead answered and then left. The second is
 * counted from their last inbound message and only while nothing newer sits on
 * the thread — a reply of ours from yesterday is a live conversation, not a
 * silent one, so the wait is measured from whatever was said last.
 *
 * Closing is the same act as the page's close, minus the person: working drafts
 * are invalidated in the same batch, and the ids of what could still have been
 * sent come back so the caller can drop their queued retries. The `state =
 * 'enrolled'` condition is what makes it idempotent: a closed row no longer
 * matches, so a second run in the same hour writes nothing and leaves
 * `updated_at` alone. The reason is stored rather than derived, because "closed"
 * alone cannot tell a thread the Worker retired from one a person did.
 */
export async function closeUnansweredProspectThreads(
  db: D1Database,
  now = Date.now(),
): Promise<ProspectClosedFollowup[]> {
  const cutoff = now - FOLLOWUP_CLOSE_AFTER_MS;

  const { results } = await db
    .prepare(
      `SELECT lead_id, ig_user_id FROM prospect_threads
       WHERE state = 'enrolled'
         AND (
           (enrolled_at IS NOT NULL AND enrolled_at <= ?
            AND NOT EXISTS (
              SELECT 1 FROM prospect_messages m
              WHERE m.lead_id = prospect_threads.lead_id AND m.direction = 'in'))
           OR (last_inbound_at IS NOT NULL AND last_inbound_at <= ?
               AND (last_outbound_at IS NULL OR last_outbound_at <= ?))
         )
       ORDER BY lead_id ASC`,
    )
    .bind(cutoff, cutoff, cutoff)
    .all<{ lead_id: string; ig_user_id: string }>();

  const closed: ProspectClosedFollowup[] = [];
  for (const row of results) {
    const draftIds = await pendingProspectDraftIds(db, row.lead_id);
    const [threads] = await db.batch([
      db
        .prepare(
          `UPDATE prospect_threads SET state = 'closed', close_reason = 'no_reply',
                  close_category = COALESCE(close_category, 'sin_respuesta'), updated_at = ?
           WHERE lead_id = ? AND state = 'enrolled'`,
        )
        .bind(now, row.lead_id),
      // Only for a thread that is closed, so a row that lost the race with an
      // inbound keeps its drafts: that conversation moved, it did not end.
      db
        .prepare(
          `UPDATE prospect_drafts SET status = 'invalidated'
           WHERE lead_id = ? AND status IN ('waiting', 'approved')
             AND EXISTS (SELECT 1 FROM prospect_threads t
                          WHERE t.lead_id = ? AND t.state = 'closed')`,
        )
        .bind(row.lead_id, row.lead_id),
    ]);

    if ((threads.meta.changes ?? 0) === 0) continue;
    closed.push({ leadId: row.lead_id, igUserId: row.ig_user_id, draftIds });
  }

  return closed;
}

/** D1 caps the bound parameters in one statement, so id lists go in chunks. */
function chunk<T>(items: readonly T[], size = 90): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

/** Messages for a set of threads, oldest first. */
async function prospectMessagesFor(
  db: D1Database,
  leadIds: readonly string[],
): Promise<ProspectMessage[]> {
  const messages: ProspectMessage[] = [];

  for (const ids of chunk(leadIds)) {
    const { results } = await db
      .prepare(
        `SELECT mid, lead_id, direction, origin, text, sent_at, drafted_at, answered_at
         FROM prospect_messages
         WHERE lead_id IN (${ids.map(() => "?").join(", ")})
         ORDER BY sent_at ASC, mid ASC`,
      )
      .bind(...ids)
      .all<ProspectMessageRow>();
    messages.push(...results.map(toProspectMessage));
  }

  return messages;
}

/**
 * Everything the Sheet and the session summary read, for threads touched since
 * `since` (epoch ms; 0 means all).
 *
 * Each returned thread comes with its full message history as metadata, because
 * an incremental poll still has to warn about a 20 h wait that started earlier.
 * Message text is not part of the export: the board shows activity, not what
 * anyone said.
 */
export async function prospectExport(
  db: D1Database,
  since: number,
): Promise<{
  threads: ProspectThreadDetail[];
  messages: ProspectMessage[];
  drafts: ProspectDraft[];
}> {
  const { results } = await db
    .prepare(
      `SELECT ${PROSPECT_THREAD_COLUMNS} FROM prospect_threads
       WHERE updated_at >= ? ORDER BY updated_at ASC, lead_id ASC`,
    )
    .bind(since)
    .all<ProspectThreadDetailRow>();

  const threads = results.map(toProspectThreadDetail);
  if (threads.length === 0) return { threads, messages: [], drafts: [] };

  const messages = await prospectMessagesFor(db, threads.map((t) => t.leadId));
  const drafts: ProspectDraft[] = [];
  for (const ids of chunk(threads.map((t) => t.leadId))) {
    const { results: rows } = await db
      .prepare(
        `SELECT ${PROSPECT_DRAFT_COLUMNS}
         FROM prospect_drafts
         WHERE lead_id IN (${ids.map(() => "?").join(", ")})
         ORDER BY created_at ASC, draft_id ASC`,
      )
      .bind(...ids)
      .all<ProspectDraftRow>();
    drafts.push(...rows.map(toProspectDraft));
  }

  return { threads, messages, drafts };
}

/* --------------------------------------------------------------- campaigns */

interface CampaignRow {
  id: string;
  ig_user_id: string;
  name: string;
  media_id: string | null;
  keyword: string;
  keywords: string | null;
  match_mode: string;
  dedupe_scope: string;
  story_replies: number;
  ice_breaker: string | null;
  dm_message: string;
  public_reply: string | null;
  link_id: string | null;
  active: number;
  created_at: number;
}

/**
 * Splits what someone typed into the form's keyword field. Commas and newlines
 * both separate, because both are what people reach for in a one-line input.
 *
 * Case-insensitive duplicates are dropped: matching ignores case, so "Link" next
 * to "link" is one keyword listed twice and reads as a mistake in the dashboard.
 */
export function splitKeywords(input: string): string[] {
  const seen = new Set<string>();
  const keywords: string[] = [];
  for (const raw of input.split(/[,\n]/)) {
    const keyword = raw.trim();
    if (!keyword || seen.has(keyword.toLowerCase())) continue;
    seen.add(keyword.toLowerCase());
    keywords.push(keyword);
  }
  return keywords;
}

/**
 * Reads the stored list, falling back to the single-keyword column behind it.
 *
 * That fallback is what a row written by pre-list code looks like: the column
 * defaults to an empty array, and a campaign matching nothing at all is a worse
 * answer than a campaign matching the one keyword it was created with.
 */
function toKeywords(r: CampaignRow): string[] {
  try {
    const parsed = JSON.parse(r.keywords ?? "[]");
    if (Array.isArray(parsed)) {
      const keywords = parsed.filter((k): k is string => typeof k === "string" && k.trim() !== "");
      if (keywords.length > 0) return keywords;
    }
  } catch {
    // Not JSON — same story as an empty list, handled below.
  }
  return splitKeywords(r.keyword ?? "");
}

const toCampaign = (r: CampaignRow): Campaign => ({
  id: r.id,
  igUserId: r.ig_user_id,
  name: r.name,
  mediaId: r.media_id,
  keywords: toKeywords(r),
  matchMode: r.match_mode === "whole_word" ? "whole_word" : "contains",
  dedupeScope: r.dedupe_scope === "campaign" ? "campaign" : "per_post",
  storyReplies: r.story_replies === 1,
  iceBreaker: r.ice_breaker,
  dmMessage: r.dm_message,
  publicReply: r.public_reply,
  linkId: r.link_id,
  active: r.active === 1,
  createdAt: r.created_at,
});

/** Active campaigns for an account, narrowest first — a post-specific campaign
 *  should win over an account-wide one for the same keyword. */
export async function activeCampaignsFor(
  db: D1Database,
  igUserId: string,
): Promise<Campaign[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM campaigns
       WHERE ig_user_id = ? AND active = 1
       ORDER BY (media_id IS NULL), created_at DESC`,
    )
    .bind(igUserId)
    .all<CampaignRow>();

  return results.map(toCampaign);
}

export async function listCampaigns(db: D1Database): Promise<Campaign[]> {
  const { results } = await db
    .prepare(`SELECT * FROM campaigns ORDER BY created_at DESC`)
    .all<CampaignRow>();
  return results.map(toCampaign);
}

export async function getCampaign(db: D1Database, id: string): Promise<Campaign | null> {
  const row = await db.prepare(`SELECT * FROM campaigns WHERE id = ?`).bind(id).first<CampaignRow>();
  return row ? toCampaign(row) : null;
}

export async function saveCampaign(
  db: D1Database,
  c: Omit<Campaign, "createdAt"> & { createdAt?: number },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO campaigns
         (id, ig_user_id, name, media_id, keyword, keywords, match_mode, dedupe_scope,
          story_replies, ice_breaker, dm_message, public_reply, link_id, active, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         ig_user_id = excluded.ig_user_id,
         name = excluded.name,
         media_id = excluded.media_id,
         keyword = excluded.keyword,
         keywords = excluded.keywords,
         match_mode = excluded.match_mode,
         dedupe_scope = excluded.dedupe_scope,
         story_replies = excluded.story_replies,
         ice_breaker = excluded.ice_breaker,
         dm_message = excluded.dm_message,
         public_reply = excluded.public_reply,
         link_id = excluded.link_id,
         active = excluded.active`,
    )
    .bind(
      c.id,
      c.igUserId,
      c.name,
      c.mediaId,
      // The pre-list column is NOT NULL and still written, so a rollback finds a
      // keyword rather than an empty string — see migration 0006.
      c.keywords[0] ?? "",
      JSON.stringify(c.keywords),
      c.matchMode,
      c.dedupeScope,
      c.storyReplies ? 1 : 0,
      c.iceBreaker,
      c.dmMessage,
      c.publicReply,
      c.linkId,
      c.active ? 1 : 0,
      c.createdAt ?? Date.now(),
    )
    .run();
}

export async function deleteCampaign(db: D1Database, id: string): Promise<void> {
  await db.prepare(`DELETE FROM campaigns WHERE id = ?`).bind(id).run();
}

/* ------------------------------------------------------------------- links */

export async function saveLink(
  db: D1Database,
  link: { id: string; code: string; targetUrl: string; tracked?: boolean },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO links (id, code, target_url, clicks, tracked, created_at)
       VALUES (?, ?, ?, 0, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         target_url = excluded.target_url, tracked = excluded.tracked`,
    )
    .bind(link.id, link.code, link.targetUrl, link.tracked === false ? 0 : 1, Date.now())
    .run();
}

interface LinkRow {
  id: string;
  code: string;
  targetUrl: string;
  clicks: number;
  tracked: number;
  campaignName?: string | null;
  dmsSent?: number;
}

/**
 * D1 hands SQLite's 0/1 back as a number, and every caller of `tracked` compares
 * it against a boolean — `0 === false` is false, so an untracked link read as
 * tracked everywhere it mattered.
 */
const toLink = (r: LinkRow): Link => ({ ...r, tracked: r.tracked === 1 });

export async function getLink(db: D1Database, id: string): Promise<Link | null> {
  const row = await db
    .prepare(
      `SELECT id, code, target_url AS targetUrl, clicks, tracked FROM links WHERE id = ?`,
    )
    .bind(id)
    .first<LinkRow>();

  return row ? toLink(row) : null;
}

/** Resolves a short code, counting the click only when it's a real visitor. */
export async function resolveLink(
  db: D1Database,
  code: string,
  countIt: boolean,
): Promise<string | null> {
  const row = await db
    .prepare(`SELECT target_url FROM links WHERE code = ?`)
    .bind(code)
    .first<{ target_url: string }>();

  if (!row) return null;
  if (countIt) {
    await db.prepare(`UPDATE links SET clicks = clicks + 1 WHERE code = ?`).bind(code).run();
  }
  return row.target_url;
}

export async function listLinks(db: D1Database): Promise<Link[]> {
  const { results } = await db
    .prepare(
      `SELECT l.id, l.code, l.target_url AS targetUrl, l.clicks, l.tracked,
              c.name AS campaignName,
              (SELECT COUNT(*) FROM sends s
                WHERE s.campaign_id = c.id
                  AND s.status IN ('sent','recovered')) AS dmsSent
       FROM links l
       LEFT JOIN campaigns c ON c.link_id = l.id
       ORDER BY l.created_at DESC`,
    )
    .all<LinkRow>();
  return results.map(toLink);
}

/** Removes links no campaign points at — orphans from deleted or edited campaigns. */
export async function deleteOrphanLinks(db: D1Database): Promise<number> {
  const result = await db
    .prepare(
      `DELETE FROM links
       WHERE id NOT IN (SELECT link_id FROM campaigns WHERE link_id IS NOT NULL)`,
    )
    .run();
  return result.meta.changes ?? 0;
}

/* -------------------------------------------------------------- post stats */

export interface PostPerformance {
  mediaId: string;
  igUserId: string;
  sent: number;
  reach: number | null;
  likes: number | null;
  comments: number | null;
  permalink: string | null;
  caption: string | null;
  thumbnailUrl: string | null;
  mediaType: string | null;
  fetchedAt: number | null;
}

/** How long anything read from the Graph API is trusted before re-reading it. */
const CACHE_TTL_MS = 15 * 60 * 1000;

/** Posts that actually produced DMs, newest first, with cached insights. */
export async function postPerformance(
  db: D1Database,
  limit = 5,
): Promise<PostPerformance[]> {
  const { results } = await db
    .prepare(
      `SELECT s.media_id AS mediaId, s.ig_user_id AS igUserId,
              SUM(CASE WHEN s.status IN ('sent','recovered') THEN 1 ELSE 0 END) AS sent,
              MAX(s.created_at) AS lastSend,
              p.reach, p.likes, p.comments, p.permalink, p.caption,
              p.thumbnail_url AS thumbnailUrl, p.media_type AS mediaType,
              p.fetched_at AS fetchedAt
       FROM sends s
       LEFT JOIN post_stats p ON p.media_id = s.media_id
       WHERE s.media_id IS NOT NULL
       GROUP BY s.media_id
       ORDER BY lastSend DESC
       LIMIT ?`,
    )
    .bind(limit)
    .all<PostPerformance & { lastSend: number }>();
  return results;
}

export function cacheIsStale(fetchedAt: number | null): boolean {
  return fetchedAt === null || Date.now() - fetchedAt > CACHE_TTL_MS;
}

export async function savePostStats(
  db: D1Database,
  mediaId: string,
  s: {
    reach: number | null;
    likes: number | null;
    comments: number | null;
    saved: number | null;
    shares: number | null;
    permalink: string | null;
    caption: string | null;
    thumbnailUrl: string | null;
    mediaType: string | null;
  },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO post_stats
         (media_id, reach, likes, comments, saved, shares, permalink,
          caption, thumbnail_url, media_type, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (media_id) DO UPDATE SET
         reach = excluded.reach, likes = excluded.likes, comments = excluded.comments,
         saved = excluded.saved, shares = excluded.shares,
         permalink = excluded.permalink, caption = excluded.caption,
         thumbnail_url = excluded.thumbnail_url, media_type = excluded.media_type,
         fetched_at = excluded.fetched_at`,
    )
    .bind(
      mediaId, s.reach, s.likes, s.comments, s.saved, s.shares, s.permalink,
      s.caption, s.thumbnailUrl, s.mediaType, Date.now(),
    )
    .run();
}

/* ----------------------------------------------------------- account media */

export interface MediaItem {
  mediaId: string;
  igUserId: string;
  caption: string | null;
  thumbnailUrl: string | null;
  permalink: string | null;
  mediaType: string | null;
  /** Epoch ms the post was published, or null when Meta omitted it. */
  postedAt: number | null;
}

const mediaCheckKey = (igUserId: string) => `media_checked:${igUserId}`;

/**
 * When this account's media list was last read from Meta.
 *
 * Kept beside the rows rather than derived from them because an account with no
 * posts leaves no rows, and "no rows" would otherwise mean "ask Meta again" —
 * an API call every time the campaign form is opened, which is the one thing
 * this cache exists to prevent.
 */
export async function mediaCheckedAt(
  db: D1Database,
  igUserId: string,
): Promise<number | null> {
  const row = await db
    .prepare(`SELECT value FROM settings WHERE key = ?`)
    .bind(mediaCheckKey(igUserId))
    .first<{ value: string }>();

  const at = Number(row?.value);
  return Number.isFinite(at) ? at : null;
}

export async function listAccountMedia(
  db: D1Database,
  igUserId: string,
  limit = 24,
): Promise<MediaItem[]> {
  const { results } = await db
    .prepare(
      `SELECT media_id AS mediaId, ig_user_id AS igUserId, caption,
              thumbnail_url AS thumbnailUrl, permalink, media_type AS mediaType,
              posted_at AS postedAt
       FROM account_media
       WHERE ig_user_id = ?
       ORDER BY posted_at DESC
       LIMIT ?`,
    )
    .bind(igUserId, limit)
    .all<MediaItem>();
  return results;
}

/**
 * Replaces the cached list for one account.
 *
 * A clear-then-insert rather than an upsert, so a post deleted on Instagram — or
 * one that has scrolled out of the recent window — doesn't linger in a list
 * offering current posts. D1 runs a batch as one transaction, so the picker is
 * never read against the empty half of that.
 */
export async function saveAccountMedia(
  db: D1Database,
  igUserId: string,
  items: Array<Omit<MediaItem, "igUserId">>,
): Promise<void> {
  const now = Date.now();

  const statements = [
    db.prepare(`DELETE FROM account_media WHERE ig_user_id = ?`).bind(igUserId),
  ];

  for (const m of items) {
    statements.push(
      db
        .prepare(
          `INSERT INTO account_media
             (media_id, ig_user_id, caption, thumbnail_url, permalink,
              media_type, posted_at, fetched_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (media_id) DO UPDATE SET
             ig_user_id = excluded.ig_user_id, caption = excluded.caption,
             thumbnail_url = excluded.thumbnail_url, permalink = excluded.permalink,
             media_type = excluded.media_type, posted_at = excluded.posted_at,
             fetched_at = excluded.fetched_at`,
        )
        .bind(
          m.mediaId, igUserId, m.caption, m.thumbnailUrl, m.permalink,
          m.mediaType, m.postedAt, now,
        ),
    );
  }

  statements.push(
    db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .bind(mediaCheckKey(igUserId), String(now), now),
  );

  await db.batch(statements);
}

/* ------------------------------------------------------------------- sends */

export async function recordSend(
  db: D1Database,
  s: {
    campaignId: string;
    igUserId: string;
    commentId: string;
    commenterId: string;
    commenterUsername?: string;
    mediaId?: string;
    status: string;
    error?: string;
  },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO sends
         (id, campaign_id, ig_user_id, comment_id, commenter_id,
          commenter_username, media_id, status, error, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      newId(),
      s.campaignId,
      s.igUserId,
      s.commentId,
      s.commenterId,
      s.commenterUsername ?? null,
      s.mediaId ?? null,
      s.status,
      s.error ?? null,
      Date.now(),
    )
    .run();
}

export async function recentSends(
  db: D1Database,
  opts: { status?: string; campaignId?: string; limit?: number } = {},
): Promise<Send[]> {
  const where: string[] = [];
  const binds: unknown[] = [];
  if (opts.status === "sent") {
    // A recovered send is a sent one that arrived by the slower route; filtering
    // "sent" and getting a shorter list than the counter promised reads as a bug.
    where.push("status IN ('sent','recovered')");
  } else if (opts.status) {
    where.push("status = ?");
    binds.push(opts.status);
  }
  if (opts.campaignId) {
    where.push("campaign_id = ?");
    binds.push(opts.campaignId);
  }
  binds.push(opts.limit ?? 50);

  const { results } = await db
    .prepare(
      `SELECT id, campaign_id AS campaignId, commenter_username AS commenterUsername,
              status, error, created_at AS createdAt
       FROM sends
       ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY created_at DESC LIMIT ?`,
    )
    .bind(...binds)
    .all<Send>();
  return results;
}

/**
 * Deletes a link only if no campaign uses it.
 *
 * Detaching instead would leave the campaign sending a DM that promises a link
 * and doesn't include one — a silent break in live copy. Delete the campaign, or
 * point it elsewhere, first.
 */
export async function deleteLink(
  db: D1Database,
  id: string,
): Promise<{ ok: true } | { ok: false; usedBy: string }> {
  const inUse = await db
    .prepare(`SELECT name FROM campaigns WHERE link_id = ? LIMIT 1`)
    .bind(id)
    .first<{ name: string }>();

  if (inUse) return { ok: false, usedBy: inUse.name };

  await db.prepare(`DELETE FROM links WHERE id = ?`).bind(id).run();
  return { ok: true };
}

/** Clears send history. Dedupe lives in the Durable Object, so this is safe —
 *  clearing the log does NOT let already-messaged people be messaged again. */
export async function clearSends(db: D1Database, campaignId?: string): Promise<number> {
  const result = campaignId
    ? await db.prepare(`DELETE FROM sends WHERE campaign_id = ?`).bind(campaignId).run()
    : await db.prepare(`DELETE FROM sends`).run();
  return result.meta.changes ?? 0;
}

/**
 * `sent` counts every delivered DM, recovered ones included — the headline
 * number should be how many people got the message, not how they got it.
 * `recovered` is broken out separately because it measures something else: how
 * often Meta's webhook didn't arrive.
 */
export async function sendStats(
  db: D1Database,
): Promise<{ sent: number; failed: number; duplicate: number; recovered: number }> {
  const { results } = await db
    .prepare(`SELECT status, COUNT(*) AS n FROM sends GROUP BY status`)
    .all<{ status: string; n: number }>();

  const stats = { sent: 0, failed: 0, duplicate: 0, recovered: 0 };
  for (const r of results) {
    if (r.status in stats) stats[r.status as keyof typeof stats] = r.n;
  }
  stats.sent += stats.recovered;
  return stats;
}

/** Send counts per campaign, with the same `sent` semantics as sendStats. */
export async function campaignSendStats(
  db: D1Database,
): Promise<Map<string, { sent: number; failed: number; duplicate: number; recovered: number }>> {
  const { results } = await db
    .prepare(`SELECT campaign_id, status, COUNT(*) AS n FROM sends GROUP BY campaign_id, status`)
    .all<{ campaign_id: string; status: string; n: number }>();

  const byCampaign = new Map<string, { sent: number; failed: number; duplicate: number; recovered: number }>();
  for (const r of results) {
    const stats = byCampaign.get(r.campaign_id) ?? { sent: 0, failed: 0, duplicate: 0, recovered: 0 };
    if (r.status in stats) stats[r.status as keyof typeof stats] = r.n;
    byCampaign.set(r.campaign_id, stats);
  }
  for (const stats of byCampaign.values()) stats.sent += stats.recovered;
  return byCampaign;
}
