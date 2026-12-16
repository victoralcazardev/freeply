import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createSession, sessionCookie } from "../../src/auth";
import * as db from "../../src/db";
import worker from "../../src/index";
import { FIXTURE_SECRETS, IG_USER_ID } from "../fixtures";

/**
 * «Ya le escribí» (S5 of agency-os `instagram-m1-v2`): Víctor wrote the first
 * message from his phone without pressing «Copiar», so nothing was registered
 * and the thread stayed in «M1 por enviar» asking for the same M1 again.
 *
 * The button takes the thread out of every M1 queue without closing it, and the
 * mark travels in the export so the Sheet can show it. Everything goes through
 * the public routes, the same way the phone and the CLI reach them.
 */

const TOKEN = "test-api-token";
const apiEnv = { ...env, API_TOKEN: TOKEN };

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const SENT_BY_HAND = "/prospects/m1/sent-by-hand";

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const request = new Request(`https://freeply.test${path}`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const ctx = createExecutionContext();
  const res = await worker.fetch(request, apiEnv, ctx);
  await waitOnExecutionContext(ctx);
  return { status: res.status, json: await res.json() };
}

async function sign(body: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `sha256=${hex}`;
}

async function deliver(payload: unknown): Promise<Response> {
  const body = JSON.stringify(payload);
  const request = new Request("https://freeply.test/webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-hub-signature-256": await sign(body, FIXTURE_SECRETS.INSTAGRAM_APP_SECRET),
    },
    body,
  });
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

function echo(over: { text: string; peerId: string; mid: string; at: number }) {
  return {
    object: "instagram",
    entry: [
      {
        id: IG_USER_ID,
        time: over.at,
        messaging: [
          {
            sender: { id: IG_USER_ID },
            recipient: { id: over.peerId },
            timestamp: over.at,
            message: { mid: over.mid, text: over.text, is_echo: true },
          },
        ],
      },
    ],
  };
}

const handleFor = (leadId: string) => leadId.replace(/[^a-z0-9._]/g, ".").slice(0, 30);

function sessionCookieHeader(value = FIXTURE_SECRETS.DASHBOARD_PASSWORD): Promise<string> {
  return createSession(value).then((session) => sessionCookie(session).split(";")[0]);
}

async function getPage(path = "/prospects"): Promise<{ status: number; html: string }> {
  const headers = { cookie: await sessionCookieHeader() };
  const request = new Request(`https://freeply.test${path}`, { headers });
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, env, ctx);
  await waitOnExecutionContext(ctx);
  return { status: response.status, html: await response.text() };
}

async function postPage(
  path: string,
  fields: Record<string, string>,
  opts: { cookie?: string | null } = {},
): Promise<{ status: number; html: string; location: string | null }> {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  const headers: Record<string, string> = {};
  const cookie = opts.cookie === undefined ? await sessionCookieHeader() : opts.cookie;
  if (cookie) headers.cookie = cookie;
  const request = new Request(`https://freeply.test${path}`, { method: "POST", headers, body });
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, env, ctx);
  await waitOnExecutionContext(ctx);
  return {
    status: response.status,
    html: await response.text(),
    location: response.headers.get("location"),
  };
}

/** One queue's slice of the page, so "not in this queue" is a real assertion. */
function section(html: string, id: string): string {
  const start = html.indexOf(`<section id="${id}"`);
  expect(start, `section ${id} missing`).toBeGreaterThan(-1);
  const end = html.indexOf("</section>", start);
  expect(end, `section ${id} not closed`).toBeGreaterThan(start);
  return html.slice(start, end);
}

/** A lead the team put in the Sheet with its M1 draft, never copied. */
async function pendingLead(leadId: string, m1: string): Promise<void> {
  const created = await call("POST", "/api/prospects/threads", {
    lead_id: leadId,
    handle: handleFor(leadId),
  });
  expect(created.status).toBe(201);
  const draft = await call("POST", "/api/prospects/drafts", {
    draft_id: `m1_${leadId}`,
    lead_id: leadId,
    kind: "m1",
    stage: "M1",
    text: m1,
    base_version: 0,
  });
  expect(draft.status).toBe(201);
}

/** Copied a moment ago: waiting for its echo in «Copiados, esperando confirmación». */
async function copiedLead(leadId: string, m1: string): Promise<void> {
  await pendingLead(leadId, m1);
  const registered = await call("POST", "/api/prospects/expected-m1", { lead_id: leadId, text: m1 });
  expect(registered.status).toBe(200);
}

/** Copied two hours ago with no echo: «M1 sin confirmar». */
async function unconfirmedLead(leadId: string, m1: string): Promise<void> {
  await copiedLead(leadId, m1);
  await env.DB.prepare(
    `UPDATE prospect_threads
     SET state = 'm1_sin_confirmar', m1_registered_at = ? WHERE lead_id = ?`,
  )
    .bind(Date.now() - 2 * HOUR, leadId)
    .run();
}

/** The full production path: Sheet row, M1 registered, echo arrives. */
async function enrolledLead(leadId: string, peerId: string, m1: string): Promise<void> {
  await pendingLead(leadId, m1);
  const registered = await call("POST", "/api/prospects/expected-m1", { lead_id: leadId, text: m1 });
  expect(registered.status).toBe(200);
  await deliver(
    echo({ text: m1, peerId, mid: `mid_echo_${leadId}`, at: Date.now() - 3 * HOUR }),
  );
}

async function threadRow(leadId: string) {
  const row = await env.DB.prepare(`SELECT * FROM prospect_threads WHERE lead_id = ?`)
    .bind(leadId)
    .first<{
      state: string;
      igsid: string | null;
      close_reason: string | null;
      m1_sha: string | null;
      m1_registered_at: number | null;
      m1_sent_by_hand_at: number | null;
      updated_at: number;
    }>();
  if (!row) throw new Error(`thread ${leadId} not found`);
  return row;
}

async function exportThread(leadId: string): Promise<any> {
  const exported = await call("GET", "/api/prospects/export");
  expect(exported.status).toBe(200);
  const thread = exported.json.threads.find((t: any) => t.lead_id === leadId);
  expect(thread, `thread ${leadId} missing from export`).toBeTruthy();
  return thread;
}

const send = (leadId: string, action = "sent") => postPage(SENT_BY_HAND, { lead_id: leadId, action });

beforeEach(async () => {
  await env.DB.prepare(`DELETE FROM prospect_authorizations`).run();
  await env.DB.prepare(`DELETE FROM prospect_drafts`).run();
  await env.DB.prepare(`DELETE FROM prospect_messages`).run();
  await env.DB.prepare(`DELETE FROM prospect_threads`).run();
  await env.DB.prepare(`DELETE FROM sends`).run();
  await env.DB.prepare(`DELETE FROM accounts`).run();
  await env.ACCOUNT.get(env.ACCOUNT.idFromName(IG_USER_ID)).clear();
  await db.upsertAccount(env.DB, env.ENCRYPTION_KEY, {
    igUserId: IG_USER_ID,
    username: "victoralcazar",
    accessToken: "IGAA-fixture-token",
    expiresIn: 60 * 24 * 60 * 60,
  });
});

describe("«Ya le escribí» (S5)", () => {
  it("saca el hilo de las tres colas de M1 sin cerrarlo y lo lista en «Escritos a mano»", async () => {
    await pendingLead("lead-por-enviar", "Hola, soy Víctor.");
    await copiedLead("lead-copiado", "Hola, soy Víctor. Copiado.");
    await unconfirmedLead("lead-sin-confirmar", "Hola, soy Víctor. Sin eco.");

    const before = await getPage();
    // Each card of the three queues carries the button.
    for (const id of ["m1-por-enviar", "m1-copiados", "m1-sin-confirmar"]) {
      const queue = section(before.html, id);
      expect(queue, id).toContain(`action="${SENT_BY_HAND}"`);
      expect(queue, id).toContain("Ya le escribí");
    }

    const pending = await send("lead-por-enviar");
    expect(pending.status).toBe(303);
    expect(pending.location).toMatch(/^\/prospects\?status=/);
    const copied = await send("lead-copiado");
    expect(copied.status).toBe(303);
    expect(copied.location).toMatch(/^\/prospects\?status=/);
    const unconfirmed = await send("lead-sin-confirmar");
    expect(unconfirmed.status).toBe(303);
    expect(unconfirmed.location).toMatch(/^\/prospects\?status=/);

    const after = await getPage();
    expect(after.status).toBe(200);
    for (const id of ["m1-por-enviar", "m1-copiados", "m1-sin-confirmar"]) {
      const queue = section(after.html, id);
      expect(queue, id).not.toContain("lead-por-enviar");
      expect(queue, id).not.toContain("lead-copiado");
      expect(queue, id).not.toContain("lead-sin-confirmar");
    }

    // Listed with a «Deshacer», and open: the mark never closes the thread.
    const marked = section(after.html, "escritos-a-mano");
    for (const leadId of ["lead-por-enviar", "lead-copiado", "lead-sin-confirmar"]) {
      expect(marked, leadId).toContain(`@${handleFor(leadId)}`);
    }
    expect(marked).toContain("Deshacer");
    expect(marked).toContain('name="action" value="undo"');

    for (const leadId of ["lead-por-enviar", "lead-copiado", "lead-sin-confirmar"]) {
      const row = await threadRow(leadId);
      expect(row.state, leadId).toBe("m1_pendiente");
      expect(row.close_reason, leadId).toBeNull();
      expect(row.igsid, leadId).toBeNull();
      expect(row.m1_sent_by_hand_at, leadId).not.toBeNull();
    }
  });

  it("un hilo sin marcar sigue en «M1 por enviar»", async () => {
    await pendingLead("lead-normal", "Hola, soy Víctor.");
    const { html } = await getPage();
    const queue = section(html, "m1-por-enviar");
    expect(queue).toContain(`@${handleFor("lead-normal")}`);
    expect(queue).toContain(`action="${SENT_BY_HAND}"`);
    expect((await threadRow("lead-normal")).m1_sent_by_hand_at).toBeNull();
  });

  it("rechaza hilos cerrados y enrolados sin cambiar nada", async () => {
    await pendingLead("lead-cerrado", "Hola, soy Víctor. Cerrado.");
    const closed = await call("POST", "/api/prospects/threads/close", {
      lead_id: "lead-cerrado",
      reason: "no_interesa",
    });
    expect(closed.status).toBe(200);
    await enrolledLead("lead-enrolado", "peer-enrolado", "Hola, soy Víctor. Enrolado.");

    const closedRow = await threadRow("lead-cerrado");
    const enrolledRow = await threadRow("lead-enrolado");

    for (const leadId of ["lead-cerrado", "lead-enrolado", "lead-que-no-existe"]) {
      const res = await send(leadId);
      expect(res.status, leadId).toBe(303);
      expect(res.location, leadId).toMatch(/^\/prospects\?error=/);
    }

    expect(await threadRow("lead-cerrado")).toEqual(closedRow);
    expect(await threadRow("lead-enrolado")).toEqual(enrolledRow);
    expect(await threadRow("lead-enrolado")).toMatchObject({
      state: "enrolled",
      m1_sent_by_hand_at: null,
    });
  });

  it("el segundo toque es el mismo apunte, no una escritura nueva", async () => {
    await pendingLead("lead-doble", "Hola, soy Víctor.");
    const first = await send("lead-doble");
    expect(first.status).toBe(303);
    expect(first.location).toMatch(/^\/prospects\?status=/);
    const afterFirst = await threadRow("lead-doble");

    const second = await send("lead-doble");
    expect(second.status).toBe(303);
    expect(second.location).toMatch(/^\/prospects\?status=/);
    const afterSecond = await threadRow("lead-doble");
    expect(afterSecond).toEqual(afterFirst);
    expect(afterSecond.m1_sent_by_hand_at).not.toBeNull();
  });

  it("«Deshacer» devuelve el hilo a su cola con el registro intacto", async () => {
    await pendingLead("lead-deshecho", "Hola, soy Víctor.");
    await copiedLead("lead-deshecho-copiado", "Hola, soy Víctor. Copiado.");
    expect((await send("lead-deshecho")).status).toBe(303);
    expect((await send("lead-deshecho-copiado")).status).toBe(303);

    const undone = await send("lead-deshecho", "undo");
    expect(undone.status).toBe(303);
    expect(undone.location).toMatch(/^\/prospects\?status=/);
    const undoneCopied = await send("lead-deshecho-copiado", "undo");
    expect(undoneCopied.status).toBe(303);
    expect(undoneCopied.location).toMatch(/^\/prospects\?status=/);

    const { html } = await getPage();
    expect(section(html, "m1-por-enviar")).toContain(`@${handleFor("lead-deshecho")}`);
    expect(section(html, "m1-copiados")).toContain(`@${handleFor("lead-deshecho-copiado")}`);
    expect(section(html, "escritos-a-mano")).not.toContain("lead-deshecho");

    expect((await threadRow("lead-deshecho")).m1_sent_by_hand_at).toBeNull();
    expect((await threadRow("lead-deshecho-copiado")).m1_sent_by_hand_at).toBeNull();
    // The copied one still holds its registration: undo restores the queue, nothing else.
    expect((await threadRow("lead-deshecho-copiado")).m1_registered_at).not.toBeNull();

    // Undoing a thread that is not marked writes nothing and says so.
    const before = await threadRow("lead-deshecho");
    const again = await send("lead-deshecho", "undo");
    expect(again.status).toBe(303);
    expect(again.location).toMatch(/^\/prospects\?error=/);
    expect(await threadRow("lead-deshecho")).toEqual(before);
  });

  it("el export lleva m1_sent_by_hand_at por hilo", async () => {
    await pendingLead("lead-marcado", "Hola, soy Víctor.");
    await pendingLead("lead-sin-marca", "Hola, soy Víctor. Otro.");
    expect((await send("lead-marcado")).status).toBe(303);

    const marked = await exportThread("lead-marcado");
    expect(typeof marked.m1_sent_by_hand_at).toBe("number");
    expect(marked.m1_sent_by_hand_at).toBe((await threadRow("lead-marcado")).m1_sent_by_hand_at);
    expect(marked.state).toBe("m1_pendiente");

    const unmarked = await exportThread("lead-sin-marca");
    expect(unmarked.m1_sent_by_hand_at).toBeNull();

    // Undo clears the exported field again.
    expect((await send("lead-marcado", "undo")).status).toBe(303);
    expect((await exportThread("lead-marcado")).m1_sent_by_hand_at).toBeNull();
  });

  it("registrar el M1 en un hilo marcado sigue funcionando y no lo devuelve a la cola", async () => {
    await pendingLead("lead-copiado-tarde", "Hola, soy Víctor.");
    expect((await send("lead-copiado-tarde")).status).toBe(303);

    const registered = await call("POST", "/api/prospects/expected-m1", {
      lead_id: "lead-copiado-tarde",
      text: "Hola, soy Víctor.",
    });
    expect(registered.status).toBe(200);
    expect(registered.json.thread.m1_registered_at).toBeGreaterThan(0);
    expect(registered.json.thread.m1_sent_by_hand_at).not.toBeNull();

    // Still out of every M1 queue, and the work API hands out nothing for it.
    const { html } = await getPage();
    expect(section(html, "m1-copiados")).not.toContain("lead-copiado-tarde");
    expect(section(html, "m1-por-enviar")).not.toContain("lead-copiado-tarde");
    const work = await call("GET", "/api/prospects/work");
    expect(work.status).toBe(200);
    expect(work.json.work).toEqual([]);

    // Undo brings it back in the queue its registration belongs to.
    expect((await send("lead-copiado-tarde", "undo")).status).toBe(303);
    expect(section((await getPage()).html, "m1-copiados")).toContain(
      `@${handleFor("lead-copiado-tarde")}`,
    );
  });

  it("sin sesión no marca nada", async () => {
    await pendingLead("lead-sin-sesion", "Hola, soy Víctor.");
    const res = await postPage(SENT_BY_HAND, { lead_id: "lead-sin-sesion", action: "sent" }, { cookie: null });
    expect(res.status).toBe(302);
    expect(res.location).toBe("/login");
    expect((await threadRow("lead-sin-sesion")).m1_sent_by_hand_at).toBeNull();
  });
});
