import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as db from "../../src/db";
import worker from "../../src/index";
import { IG_USER_ID } from "../fixtures";

/**
 * The daily subscription check and `account_health` in the export (S4, H1).
 *
 * A token that expired or a webhook Meta dropped used to reach `console.error`
 * and nothing else: the dashboard looked fine and the only symptom was comments
 * that never arrived. These cases pin the read that says so, the row it is
 * recorded in, and the shape the CLI consumes — including the failures that must
 * not be reported as a dead webhook.
 */

const TOKEN = "test-api-token";
const apiEnv = { ...env, API_TOKEN: TOKEN };

const DAILY = "7 4 * * *";
const EVERY_FIFTEEN = "*/15 * * * *";
const DAY = 86_400_000;

/** A second connected account, shaped like Meta's ids. */
const OTHER_ACCOUNT = "17841400000000002";

/* ------------------------------------------------------------ Meta's side */

let calls: string[] = [];

const graph = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** One answer per call, in order; the last one repeats. */
function stubMeta(...answers: Array<() => Response>) {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      calls.push(input instanceof URL ? input.toString() : String(input));
      return (answers[Math.min(calls.length - 1, answers.length - 1)] ?? (() => graph(200, {})))();
    }),
  );
}

const subscribed = (fields: string[] = ["comments", "messages", "messaging_postbacks"]) =>
  graph(200, { data: [{ subscribed_fields: fields }] });

/* --------------------------------------------------------------- traffic */

async function scheduled(cron: string): Promise<void> {
  await worker.scheduled(
    {
      cron,
      scheduledTime: Date.now(),
      noRetry: () => {},
    } as unknown as ScheduledController,
    apiEnv,
  );
}

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const request = new Request(`https://freeply.test${path}`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, apiEnv, ctx);
  await waitOnExecutionContext(ctx);
  return { status: response.status, json: await response.json() };
}

const exported = async () => (await call("GET", "/api/prospects/export")).json;

async function addAccount(igUserId: string, username: string): Promise<void> {
  await db.upsertAccount(env.DB, env.ENCRYPTION_KEY, {
    igUserId,
    username,
    accessToken: "IGAA-fixture-token",
    expiresIn: 60 * 24 * 60 * 60,
  });
}

beforeEach(async () => {
  await env.DB.prepare(`DELETE FROM prospect_authorizations`).run();
  await env.DB.prepare(`DELETE FROM prospect_drafts`).run();
  await env.DB.prepare(`DELETE FROM prospect_messages`).run();
  await env.DB.prepare(`DELETE FROM prospect_threads`).run();
  await env.DB.prepare(`DELETE FROM campaigns`).run();
  await env.DB.prepare(`DELETE FROM accounts`).run();
  // Sorts first, so "the first account by name" is this one unless a thread
  // says the pipeline is working somewhere else.
  await addAccount(IG_USER_ID, "a.victoralcazar");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/* ------------------------------------------------------------------ tests */

describe("the daily subscription check", () => {
  it("records what Meta reports and exports it, with the exact shape", async () => {
    stubMeta(() => subscribed());

    await scheduled(DAILY);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("/me/subscribed_apps");
    expect(calls[0]).toContain("access_token=IGAA-fixture-token");

    const health = (await exported()).account_health;
    expect(Object.keys(health).sort()).toEqual([
      "checked_at",
      "needs_reconnect",
      "reason",
      "token_expires_at",
      "webhook_subscribed",
    ]);
    expect(health).toMatchObject({
      needs_reconnect: false,
      reason: null,
      webhook_subscribed: true,
      checked_at: expect.any(Number),
    });
    expect(health.token_expires_at).toBeGreaterThan(Date.now() + 59 * DAY);
  });

  it("flags an account whose comment subscription is gone", async () => {
    stubMeta(() => graph(200, { data: [] }));

    await scheduled(DAILY);

    const health = (await exported()).account_health;
    expect(health).toMatchObject({
      needs_reconnect: true,
      reason: "webhook subscription is missing",
      webhook_subscribed: false,
      checked_at: expect.any(Number),
    });
  });

  it("treats a subscription without the comments field as not subscribed", async () => {
    stubMeta(() => subscribed(["messages"]));

    await scheduled(DAILY);

    expect((await exported()).account_health).toMatchObject({
      needs_reconnect: true,
      webhook_subscribed: false,
    });
  });

  it("treats a subscription without the messages field as not subscribed", async () => {
    // Prospect replies arrive only through `messages`: comments alone keep nothing alive.
    stubMeta(() => subscribed(["comments", "messaging_postbacks"]));

    await scheduled(DAILY);

    expect((await exported()).account_health).toMatchObject({
      needs_reconnect: true,
      webhook_subscribed: false,
    });
  });

  it("keeps a confirmed missing subscription through a later failed check", async () => {
    stubMeta(() => subscribed([]));
    await scheduled(DAILY);

    stubMeta(() => graph(500, { error: { code: 2, message: "Service temporarily unavailable" } }));
    await scheduled(DAILY);

    expect((await exported()).account_health).toMatchObject({
      needs_reconnect: true,
      webhook_subscribed: false,
    });
  });

  it("treats an answer without a data list as a failed check, not a missing subscription", async () => {
    stubMeta(() => graph(200, { unexpected: true }));

    await scheduled(DAILY);

    expect((await exported()).account_health).toMatchObject({
      needs_reconnect: false,
      webhook_subscribed: null,
    });
  });

  it("records a check Meta refused without claiming the webhook is down", async () => {
    // A token Meta rejects is not the same claim as "Meta delivers nothing": the
    // reconnect is a human's call, and a transient failure must not send them to
    // reconnect a working account.
    stubMeta(() =>
      graph(401, { error: { code: 190, message: "Invalid OAuth access token" } }),
    );

    await scheduled(DAILY);

    const refused = (await exported()).account_health;
    expect(refused).toMatchObject({
      needs_reconnect: false,
      webhook_subscribed: null,
      checked_at: expect.any(Number),
    });
    expect(refused.reason).toContain("401");

    // The next check that works replaces the failure rather than adding to it.
    stubMeta(() => subscribed());
    await scheduled(DAILY);

    expect((await exported()).account_health).toMatchObject({
      needs_reconnect: false,
      reason: null,
      webhook_subscribed: true,
    });
  });

  it("does not check on the every-fifteen-minutes trigger", async () => {
    stubMeta(() => subscribed());

    await scheduled(EVERY_FIFTEEN);

    expect(calls).toEqual([]);
  });

  it("reports the account the prospect threads belong to", async () => {
    await addAccount(OTHER_ACCOUNT, "z.alguien");
    // Flagged accounts are not asked again: the flag already says a human has
    // to reconnect, and asking every day only fills the log.
    await env.DB.prepare(
      `UPDATE accounts SET needs_reconnect = 1, reconnect_reason = 'token refused'
       WHERE ig_user_id = ?`,
    )
      .bind(OTHER_ACCOUNT)
      .run();
    expect(
      (
        await call("POST", "/api/prospects/threads", {
          lead_id: "lead-1",
          handle: "lead.one",
          ig_user_id: OTHER_ACCOUNT,
        })
      ).status,
    ).toBe(201);
    stubMeta(() => subscribed());

    await scheduled(DAILY);

    // Only the working account was asked, and it is not the one the CLI writes
    // to: the export describes the account a new thread would reach.
    expect(calls).toHaveLength(1);
    const other = await env.DB.prepare(
      `SELECT webhook_checked_at AS checkedAt FROM accounts WHERE ig_user_id = ?`,
    )
      .bind(OTHER_ACCOUNT)
      .first<{ checkedAt: number | null }>();
    expect(other?.checkedAt).toBeNull();

    expect((await exported()).account_health).toMatchObject({
      needs_reconnect: true,
      reason: "token refused",
      webhook_subscribed: null,
      checked_at: null,
    });
  });

  it("reports nulls when no account is connected", async () => {
    await env.DB.prepare(`DELETE FROM accounts`).run();

    expect((await exported()).account_health).toEqual({
      needs_reconnect: false,
      reason: null,
      token_expires_at: null,
      webhook_subscribed: null,
      checked_at: null,
    });
  });
});
