# Freeply

Someone comments **LINK** on your Instagram post. A few seconds later they have a DM
with your link in it, and you were asleep.

Self-hosted, open source, and it runs on Cloudflare's free tier — no monthly bill, no
card on file, and no vendor in the loop beyond the Cloudflare account you deploy it to.
A few thousand lines of TypeScript with no runtime dependencies, which matters here: your
Instagram access tokens sit encrypted in your own Cloudflare D1, touched only by code you
can read end to end.

**What it does**

- Keyword in a comment → private-reply DM. Per post, or across the whole account.
- Several keywords per campaign; any one of them fires it, and each person still gets
  exactly one message.
- Whole-word or contains matching, so `link` doesn't fire on `linking`.
- An account-wide campaign answers a repeat commenter again on a different post, or
  once for the whole account — your choice, per campaign.
- Pick the post from a list with thumbnails, rather than hunting for its ID.
- An optional public reply under the comment — posted only after the DM actually sent.
- Tracked links with click counts that exclude Meta's link-preview crawlers, so the
  number means something. On Android, links hand off to the real browser instead of
  opening in Instagram's webview.
- Per-post results: DMs sent measured against the reach of the post that produced them.
- **Story replies**, off by default per campaign. A reply to your story arrives as an
  ordinary inbound DM, so the 24-hour window is already open — no private reply spent,
  no one-shot limit, no 7-day deadline. Account-wide campaigns only. The campaign's link
  goes on a button under the message rather than in its text.
- **Ice Breakers**: the tappable questions Instagram shows someone opening a DM with
  you for the first time. One per campaign, published to Meta from the dashboard; a tap
  routes straight to that campaign.
- A dashboard at `/` for campaigns, links, the send log, and connecting accounts.

**What it costs**

Nothing, on Cloudflare's published free tier. Checked 24 July 2026: Workers Free is
100,000 requests/day; D1 Free is 5 GB with 5 million rows read and 100,000 rows written
per day; Durable Objects are on the free plan when they use the SQLite backend, which is
what this uses. One operator's volume isn't close to any of those. Cloudflare's pricing
is Cloudflare's to change — but there is no bill today and nothing here needs the paid
plan.

**What it isn't**

It runs Instagram accounts *you own*. That's the design, and it's what keeps you out of
Meta App Review, business verification, and content-policy review entirely. There's no
multi-tenant mode, no billing, and no DM inbox.

---

## Before you start

Exactly one thing on the Instagram side: **the account must be a professional account**
(Business or Creator — either works). Switch it in the Instagram app under
Settings → Account type and tools → Switch to professional account. It's free.

What you do **not** need, despite what half the internet says:

| | |
|---|---|
| A Facebook Page | Not required. Pages are required for *Instagram API with Facebook Login*; this project uses *Instagram API with Instagram Login*, which explicitly doesn't need one. |
| A Meta business portfolio | Not required for running your own accounts. Skip it at app creation; attach one later if you ever need to. |
| Business verification | Not required — that's an App Review prerequisite, and you're not submitting. |
| A domain | Not required. Freeply runs on the free `*.workers.dev` hostname. Point it at your own domain later if you'd rather tracked links carry your name. |
| App Review | Not required while the accounts are yours. Add them as testers on your own app and Standard Access covers it. |
| A personal Instagram account | Won't work. This is the one thing you must change. |

### The constraint that shapes everything

Comment-to-DM on Instagram is a **private reply**, not a cold DM. It's a different
mechanism with its own rules, and they decide what you can build:

- **Exactly one message per commenter.** There is no follow-up unless they write back,
  and then only within 24 hours. Your first message has to carry everything.
- **7 days** from the comment to send it. After that the comment is unreachable.
- It runs on the *comments* permission, not the messaging one — although Meta refuses
  the token without the messaging scope anyway. That contradiction is real; see
  [Things Meta doesn't tell you](#things-meta-doesnt-tell-you).

Anyone selling you an Instagram drip sequence is selling you something Instagram
doesn't have.

---

## Setup

The Cloudflare half is a few commands. The Meta half is a dashboard slog, so there's a
browser-agent prompt below that does most of it.

### The short way: hand it to Claude

This repo ships a [`CLAUDE.md`](./CLAUDE.md) written for exactly this. Clone it, open
[Claude Code](https://claude.com/claude-code) in the folder, and say:

```
Set up Freeply for me.
```

Claude reads the runbook and drives the whole thing — checks your Cloudflare login,
creates the database, generates the secrets you shouldn't have to invent, deploys, and
hands you the two browser prompts for the Meta dashboard at the moment you need them.
You do three things it can't: paste two credentials off Meta's screen, flip the app to
Live, and comment on your own post to prove it works.

It won't read your secrets, won't deploy without asking, and won't tell you it's working
until a DM has actually landed.

The rest of this section is the same setup done by hand. Follow it if you'd rather see
every step, or if something in the short way went sideways.

### 1. Cloudflare

Nothing to edit. Freeply deploys to the free `*.workers.dev` hostname Cloudflare gives
every Worker, and that hostname works as the Meta webhook callback, the OAuth redirect,
and the tracked-link host. Your D1 database is created for you on first setup, and its
id is written into `wrangler.jsonc` locally — that edit is yours and shouldn't be
committed.

```bash
node -v                 # 22 or newer; wrangler requires it
npm install
npx wrangler login      # skip if wrangler whoami already prints an account
```

Two account-level things worth settling now, because otherwise they surface as a failed
deploy in step 3:

- **A workers.dev subdomain.** New Cloudflare accounts don't have one, and the free
  hostname needs it. Register it once at dash.cloudflare.com → Compute (Workers & Pages).
- **More than one Cloudflare account?** `wrangler whoami` will list them. Put the one you
  want in `.dev.vars` as `CLOUDFLARE_ACCOUNT_ID` — it's on the right-hand side of the
  dashboard overview — or wrangler won't know which to deploy to.

`npm run setup` in step 3 prints the hostname it deployed to — you'll paste that into
Meta in step 4.

**Using your own domain instead.** Uncomment the `routes` block in `wrangler.jsonc` and
point it at a hostname on a Cloudflare zone you control. Worth doing eventually: tracked
links are sent in DMs, and a `workers.dev` URL reads like a link shortener to the person
receiving it. It isn't needed to get running.

### 2. Meta app — with Claude in Chrome

Paste this into [Claude in Chrome](https://claude.ai/chrome). It'll drive the Meta
dashboard for you. Do this part *before* deploying.

```
Help me set up a Meta developer app for Freeply, a self-hosted Instagram
comment-to-DM tool. Navigate developers.facebook.com and do the following. If any
screen doesn't match what I've described, stop and show me what you see instead of
guessing — Meta changes this dashboard often.

1. Go to https://developers.facebook.com/apps and start creating a new app.

2. The first screen is "App details". It asks for an App name (30 char limit) and
   pre-fills an App contact email. Ask me for the name before typing it, and show me
   the pre-filled email so I can confirm or change it. Note that Meta rejects app
   names containing "Instagram", "Insta", "Gram", "Face", "Book", or "Meta".

3. The next screen is "Use cases", with about 20 options. Choose "Manage messaging &
   content on Instagram" — described as "Publish posts, share stories, respond to
   comments, answer direct messages and more with the Instagram API." Match on the
   meaning, not the exact characters; Meta's wording drifts between "&" and "and".
   It's the only Instagram messaging/content option, so if you find exactly one, that's
   it. Do NOT pick "Create & manage ads with Marketing API" or "Authenticate and
   request data from users with Facebook Login" — both produce a different OAuth flow
   this project cannot use. This use case advertises publishing too; that's fine, we
   just won't use that half.

4. You may hit a screen asking "Which business portfolio do you want to connect to
   this app?" Choose "I don't want to connect a business portfolio yet." Connecting
   one is only required for Tech Providers serving other businesses, or for apps
   accessing data the developer doesn't own — neither applies here, and it can be
   attached later if that ever changes.

5. After it's created, open the Instagram product from the sidebar and find the
   "API setup with Instagram login" section. Make sure it's the Instagram login
   section, not Facebook login. Ignore any banner suggesting you switch to
   Facebook login for hashtags and insights — we don't need either.

6. IMPORTANT — this panel has its OWN app ID and app secret, auto-generated and
   DIFFERENT from the ones in App settings → Basic. Meta also auto-names this
   nested identity (e.g. "Freeply-IG"). This is not a second app; it's a second
   credential pair inside the same app. Tell me the "Instagram app ID" shown here,
   and confirm you can see an "Instagram app secret" field, but do NOT reveal it.

7. The panel lists the permissions it needs — typically instagram_business_basic,
   instagram_business_manage_comments, and instagram_business_manage_messages.
   Leave whatever it adds by default, and make sure
   instagram_business_manage_insights is among them — Freeply's authorize URL asks
   for it unconditionally, so an app that doesn't declare it hands back a token
   missing a scope the code expects. Tell me if the panel won't let you add it. Do
   NOT add instagram_business_content_publish — Freeply doesn't post.

8. Go to the Roles tab and add my Instagram account as an Instagram Tester. Ask me
   for the username. This must happen BEFORE generating any access token.

9. Go to App settings → Basic and tell me the Meta App ID. Do not click "Show" on
   the App Secret and do not read it back to me — just confirm you're on the page.

10. You'll see a step saying app review is required before accessing live data.
    Ignore it. That's for serving accounts you don't own. Accounts added as
    testers work under Standard Access with no review.

Then stop and report both app IDs. I'll handle the two secrets myself and deploy,
then come back with a second set of instructions for the webhook.
```

Then, on each Instagram account, accept the tester invite:
**Instagram → Settings → Website permissions → Tester invites.**

Keep the Instagram pair somewhere for a minute — they go into `.dev.vars`, which
step 3 creates. You copy them yourself, so they never pass through a model's context:

| `.dev.vars` key | Where it comes from | |
|---|---|---|
| `INSTAGRAM_APP_ID` / `INSTAGRAM_APP_SECRET` | Instagram product → API setup with Instagram login | **required** |
| `META_APP_ID` / `META_APP_SECRET` | App settings → Basic | optional |

The Meta pair is optional because nothing in `src/` reads it — Instagram Business Login
runs entirely on the Instagram pair, and the app secret Meta signs webhooks with is the
Instagram one. Grab them if you like; setup won't wait for them.

### 3. Secrets and deploy

```bash
npm run init
```

Creates `.dev.vars` and generates the four values you shouldn't have to invent —
`META_VERIFY_TOKEN`, `ENCRYPTION_KEY`, `DASHBOARD_PASSWORD`, `API_TOKEN` — writing them straight into
the file. They're never printed, so nothing lands in your scrollback or an agent's
transcript. Re-running it never overwrites a value that's already set, so it can't
orphan tokens already encrypted under your current key.

Then open `.dev.vars` and fill in the five it can't know: the two ID/secret pairs from
step 2, and `OPERATOR_EMAIL` — your contact address, shown on the `/privacy` and
`/data-deletion` pages Meta requires. Run `npm run init` again to see what's outstanding.

`.dev.vars` is gitignored and is the single source of truth. One command creates the
database, applies migrations, deploys, and pushes every secret:

```bash
npm run setup
```

It prints only names and lengths, never values, so it's safe to run in a shared terminal
or with an agent watching. It refuses to touch Cloudflare if anything is still the
example's value — the dashboard holds live Instagram tokens, and a default password is
the same as no password. Safe to re-run; every step checks the current state first.

### 4. Webhook — second Chrome prompt

Now that there's a live URL, paste this one:

```
Back to the Meta app dashboard for Freeply. Now configure the webhook.

1. Open the Instagram product → Webhooks (or Products → Webhooks).

2. Set the callback URL to: https://YOUR-HOSTNAME/webhook
   Set the verify token to the string I'll give you when you ask.

3. Save. Meta will immediately call that URL to verify it. If it fails, tell me the
   exact error — it's almost always a verify-token mismatch.

4. Subscribe to the "comments" field. Also subscribe to "messages" and
   "messaging_postbacks" — those carry story replies and Ice Breaker taps. Comments
   alone is enough if you only want comment-to-DM.

5. Now open Instagram product → API setup with Instagram login → "Business login
   settings", and fill in all three URLs. Instagram refuses any OAuth attempt whose
   redirect isn't listed here, so skipping this makes "Connect an account" fail with
   an error that looks nothing like its cause:

   - OAuth redirect URI: https://YOUR-HOSTNAME/auth/callback
   - Deauthorize callback URL: https://YOUR-HOSTNAME/data-deletion
   - Data deletion request URL: https://YOUR-HOSTNAME/data-deletion

   Save, and read the redirect URI back to me so I can check it character for
   character — a trailing slash is enough to break it.

6. Now switch the app from Development to Live using the toggle at the top of the
   dashboard. This is critical: in Development mode, real comments never reach the
   webhook and only the dashboard's Test button does anything. Skipping this makes a
   working integration look completely broken.

7. Confirm the app shows Live and the comments subscription is active.
```

Replace `YOUR-HOSTNAME` with your deployed hostname first.

### 5. Connect an account

Sign in to the dashboard and use **Connect an Instagram account**. The OAuth flow
exchanges the code for a long-lived token, subscribes the account to comment webhooks,
and stores the token encrypted in D1 — no copy-pasting tokens, no env var per account.

If Instagram blocks web login for an account — common on new ones — open the dashboard
on a phone where the session already works. Same flow, and it goes through.

If you'd rather generate a token by hand in the Meta dashboard first, that path still
exists; use this third prompt:

```
Back to the Meta app dashboard for Freeply. I need to generate an Instagram
access token.

1. Go to the Roles tab and confirm my Instagram account is listed as an
   "Instagram Tester" — not a regular Tester, the Instagram-specific role. If it
   isn't there, ask me for the username and add it.

2. Tell me to accept the invite on the Instagram side before continuing. It's in
   the Instagram app under Settings → Apps and websites → Tester invites (older
   versions call it "Website permissions"). Wait for me to confirm I've accepted.
   Token generation fails with an unhelpful error if the invite is still pending.

3. Go to Instagram → API setup with Instagram login → section 2, "Generate access
   tokens", and start adding the account. An Instagram login popup will open.

4. Stop when the popup appears. I'll log in and authorize myself — don't enter
   credentials on my behalf.

5. Once the token is displayed, do NOT read it back to me or copy it anywhere.
   Just tell me it's ready and I'll copy it myself.
```

### 6. Confirm it's alive

```bash
npm run tail
```

Create a campaign first — a keyword, a message, and either a specific post or
account-wide — then comment that keyword on the post **from a different Instagram
account**. Freeply ignores comments made by the connected account itself, so testing
from the account you just connected produces `skip: comment is from the connected
account` and nothing else, which reads exactly like a broken setup.

You should see the parsed comment in the log stream, the campaign it matched, and the
send. Then check the DM actually arrived — "sent" in the log and a message in an inbox
are two different claims, and only the second one counts.

---

## JSON API

For tooling that manages campaigns without the dashboard. Set `API_TOKEN` (`npm run init`
generates it; `npm run setup` uploads it). Unset or empty, every `/api/*` route answers 404.
Send `Authorization: Bearer <API_TOKEN>`; a wrong or missing token gets 401. No cookies, no
CORS. Responses are JSON; errors are `{"error": "...", "detail"?: "..."}`.

| Route | Does |
|---|---|
| `GET /api/accounts` | Connected accounts and whether each needs reconnecting |
| `GET /api/media?ig_user_id=&limit=` | Recent posts (limit 1–500, default 100), following Graph paging |
| `GET /api/comments?ig_user_id=&media_id=&limit=` | Top-level comments (limit 1–5000, default 1000) |
| `GET /api/campaigns` | All campaigns with per-campaign `stats` and link `clicks` |
| `POST /api/campaigns` | Create (`name`, `ig_user_id`, `keywords`, `match_mode`, `dm_message` required; optional `media_id`, `dedupe_scope`, `public_reply`, `link_url`, `track_link`, `active`) |
| `PATCH /api/campaigns/:id` | Update any of those; `"link_url": null` removes the link |
| `DELETE /api/campaigns/:id` | Delete |

Campaigns are saved through the same code as the dashboard form, including short-link
minting. Invalid input is a 400 `invalid_field` naming the field.

### Prospect API

The same token and the same guard, over the coproducción flow: D1 is the only store, and
a stateless client asks for work, leaves drafts, and reads an export.
Nothing here searches conversations — every read is keyed by the `lead_id` the operator
registered, so a thread nobody registered has no address through which it could be
reached. `igsid` (the id Meta gives the recipient) never appears in a response: it is how
the webhook recognises a lead, not something a client needs.

A thread is inert until its M1 echo comes back on the webhook, or until the lead writes
back from an IGSID whose Instagram username matches the thread's handle. The echo still
enrolls only on the copied M1 text (exact, or tolerantly retouched); the inbound path is
the sender's side (S6). For an account with open prospect threads, an inbound from an
IGSID that is not enrolled looks up `GET /<IGSID>?fields=username` once through Meta's
User Profile API, normalizes the username like a handle, and enrolls the one
`m1_pendiente`/`m1_sin_confirmar` thread on that account with that handle and no IGSID
(hand-marked or not). Meta only answers that lookup after the person has messaged the
account (consent); any error, consent refusal, timeout, missing username, zero or
multiple handle matches, or an IGSID already on another thread discards the event with
no write, and failures log only a content-free line. An echo cannot use this path — the
person has not written yet when our own M1 comes back — and neither can a story reply or
an already-enrolled peer. The inbound message is stored on the ordinary enrolled path,
with no invented outbound M1 row.

| Route | Does |
|---|---|
| `POST /api/prospects/threads` | Create or refresh a thread from the Sheet row (`lead_id`, `handle` required; optional `name`, `nicho`, `ig_user_id`, `m1_text`, `profile_summary`, `profile_read_at`). Answers `{thread, created}` — 201 and `created: true` for a new row, 200 and `false` for a refresh |
| `POST /api/prospects/expected-m1` | Register the final text of the M1 (`lead_id`, `text`): stores its normalized sha256 and makes the thread wait for that exact echo. 409 `already_enrolled` once the echo arrived |
| `POST /api/prospects/threads/close` | Close any open thread by hand (`lead_id`, `reason` = `no_interesa`/`fuera_de_nicho`/`no_reply`/`otro`; optional `category` one of `no_le_interesa_ahora`/`dinero`/`tiempo`/`desconfianza`/`fuera_de_nicho`/`ya_tiene_agencia`/`sin_respuesta`/`otro` and `phrase`, a short quote in the lead's words of at most 200 bytes). Sets `state: closed`, `close_reason`, `close_category` and `close_phrase` and invalidates its `waiting`/`approved` drafts. A `category` outside the list is a 400, never defaulted; both detail fields are null when absent. Answers 200 `{closed: true, thread}`; the same reason again is 200 `{closed: false}`, a different one is 409 `thread_closed`, and an unknown lead is 404 |
| `POST /api/prospects/drafts` | Leave a draft for the mobile page (`draft_id`, `lead_id`, `kind` = `m1`/`reply`, `text`, `base_version`; optional `stage`, `variant_id`, and for rejection replies `category` one of the close categories above plus `phrase`, at most 200 bytes). Idempotent by `draft_id`: the same payload answers 200 `created: false`, a changed one (including `category`/`phrase`) is 409 `draft_conflict`; an unknown or non-string `category` is a 400, never defaulted |
| `GET /api/prospects/work?limit=` | Enrolled threads whose latest message is the lead's, oldest wait first (limit 1–100, default 50), each with `expiring` from 20 h and `expired` past 24 h |
| `GET /api/prospects/export?since=` | Threads (including `enrolled_at`, `touch_done_at`, `followup_sent_at`, `close_reason`, `close_category`, `close_phrase` and `m1_sent_by_hand_at`), message metadata, drafts (including any `close_category`/`close_phrase`) and `account_health` (`since` is epoch ms; 0 means all) |

**`account_health` is the sending account's health, once per export.**
`{"needs_reconnect", "reason", "token_expires_at", "webhook_subscribed", "checked_at"}`.
`webhook_subscribed` is what the daily `GET /me/subscribed_apps` found — `true`, `false`
when Meta does not list both `comments` and `messages`, or `null` when the check itself could
not be made (a failed check keeps an earlier confirmed `false`) — and `checked_at` is when. `needs_reconnect` is true when the token lapsed or Meta
no longer delivers for the account, and `reason` says which. The sending account is the
account of the newest prospect thread, so a single-instance always reports the one it has.

**Message text is not in the export.** The board and the session summary need activity,
not what anyone said, so messages carry `mid`, direction, origin and timestamps only.
Drafts do carry their `text`, because a draft is what the CLI wrote and may have to
reconcile; threads carry no message text at all.

**`variant_id`** is the M1 variant (A/B/C) the draft was written under, so each variant's
rate can be counted against its own denominator. It is upper-cased and must be 1–8
letters A–Z; blank or absent means no variant, which is every reply. A different
`variant_id` on an already stored `draft_id` is a `draft_conflict`.

**A rejection draft documents why without closing the thread.** A reply draft with
`stage` `No interesa`, `Cierre fuera de nicho` or `Tras el no` may carry the same
`category`/`phrase` as the close route. When it is approved and sent from the page
(or marked as sent from the manual queue), the Worker copies that detail onto the
thread's `close_category`/`close_phrase` without changing whether or when the thread
closes. The first detail stands: a later close through the close route or the
day-14 job that carries no category keeps the draft's. Old drafts without either
field keep working, with both exported as `null`.

**`profile_summary`** is the profile evidence a reply quotes, from the read the client did
before drafting: a JSON object (bio, followers, recent posts…) of at most 8 192 bytes,
stored as text and returned as the object that was pushed. It is only ever added — a
refresh that does not mention it keeps the stored one. The Worker refuses a payload that
carries an account id (a key like `id`/`igsid`/`user_id`, or a bare 10–25 digit string),
because a profile read is a way to personalise a message, never a way to address one.
`profile_read_at` is when the profile was read; omit it and the moment the evidence
reached D1 is used. Both are in the export.

**An approval is the only permission.** A reply leaves only when a person approved that
exact draft, with the text he left in the box; every attempt — the first one and each
retry — re-runs the checks against D1, so an approved draft the conversation has moved
past is refused rather than sent. Nothing sends a draft on its own.

**The follow-up of an M1 nobody answered is two manual steps and a close.** An enrolled
thread with no inbound message is in the page's `Seguimientos` queue, and the days are
counted from `enrolled_at` — the M1 echo's own timestamp (or the reply's timestamp when
that enrolled the thread), written when the thread enrolls (the migration backfills it
for the threads that enrolled earlier). From day 3
the queue offers a touch without a DM (comment on a post or reply to a story); from day 7
one short follow-up DM, written and sent by hand from the phone and only copied by the
page, is added **beside** the touch and not instead of it: an unmarked touch stays in the
queue until it is marked or the thread closes, so a step somebody still owes is never
taken away by the next one. Each step stops being due when its own mark is set, and each
mark is refused before its own day — `Hecho` before day 3, `Enviado` before day 7 — so a
mark cannot record a step that could not have happened yet. `touch_done_at` and
`followup_sent_at` are those marks, and both are in the export.

At fourteen days of silence the scheduled job closes the thread (`state: closed`,
`close_reason: no_reply`, `close_category: sin_respuesta`, `close_phrase: null`). Two ways to be silent, one reason: no inbound since the M1
echo, and a lead who answered at least once and then left — that one is counted from the
last message in the thread, so a reply of ours from yesterday keeps it open and a thread
nobody has said anything in for fourteen days closes. Closing this way is the same act as
the page's, minus the person: working `waiting`/`approved` drafts are invalidated in the
same batch and their queued retries are dropped, so a closed thread has nothing sendable
behind it. Nothing on this path sends by API: a second unprompted DM is what gets an
account restricted. An inbound from the lead at any moment takes the thread out
of the queue, and a mark that arrives after that is refused rather than overwriting it.

`/prospects` is the companion page: the seven queues over the same threads, behind the
dashboard session, for the sessions on a phone.

**The M1 send queue only holds threads that were never copied.** It is ordered by when
each thread's latest M1 draft was pushed (oldest batch first), not by the lead id or the
thread's creation time. Copying a text registers it and takes the thread out of the queue
immediately: it waits in the collapsed `Copiados, esperando confirmación` section until
the echo arrives, and after 30 minutes without an echo it moves to `M1 sin confirmar`.
Coming back from Instagram (or reloading) shows the next uncopied lead at the top; the
page reloads on `visibilitychange`/`focus` unless a box is being edited, and on a
back-forward-cache restore. M1 text keeps its line breaks in the editable box, in the
clipboard and in any preview (`white-space: pre-wrap`); registration still compares the
normalized text, so an echo with the same line breaks or with them collapsed to spaces
enrolls the same thread.

**«Ya le escribí» takes a thread out of every M1 queue without closing it.** When the first
message went out from the phone without pressing `Copiar`, no text was registered and the
thread stayed in `M1 por enviar` asking for the same M1 again. The button (`POST
/prospects/m1/sent-by-hand`) is on the `M1 por enviar`, `Copiados` and `M1 sin confirmar`
cards: it writes `m1_sent_by_hand_at` and leaves the state at `m1_pendiente` — a later echo
or inbound can still enroll it — with `m1_sin_confirmar` moving back to `m1_pendiente`.
Marked threads are listed in `Escritos a mano` with a `Deshacer` that clears the mark and
returns the thread to the queue its registration belongs to; a repeated press is the same
mark and writes nothing. Closed and enrolled threads are refused untouched. Registering an
M1 on a marked thread still works (`expected-m1` keeps its rules) and leaves the mark in
place until it is undone. `m1_sent_by_hand_at` is in the export.

**No form on `/prospects` is ever re-posted by that reload.** Every queue `POST` answers
`303` to a `GET`: `Copiar` lands on `/prospects?copied=<lead_id>` (the notice and the exact
registered text, read from `m1_copied_text`), and the other buttons land on
`/prospects?status=…` or `?error=…`. Coming back from Instagram therefore re-reads the
same page instead of re-registering a copy, re-closing a thread or re-approving a draft.

**The clipboard is claimed only when it actually received the text.** `Copiar` on an M1
writes to the clipboard inside the tap, before submitting: a copy after the redirect has
no user gesture behind it, which iOS refuses, and that refusal used to be swallowed while
the page still said «En el portapapeles». Now the outcome travels with the tap and the
notice shows «En el portapapeles» only after `navigator.clipboard.writeText` resolved;
otherwise it says «Mantén pulsado el texto para copiarlo» and brings the readonly box on
screen, selected, for the long press. The follow-up DM's `Copiar` does the same under its
own box. Reloading the notice re-attempts the copy once and only claims it if it resolves.

**Any thread card can be closed by hand.** `No le interesa` posts `reason: no_interesa`
behind a browser confirm and the dashboard session, the same route the JSON API exposes;
it is valid for a thread the webhook never enrolled, which is the case the first real "no
me interesa" exposed. Closing is permanent: it invalidates the thread's pending drafts,
drops their queued retries, and refuses to arm the M1 again (`thread_closed`). The
scheduled fourteen-day close keeps the same invariant from the other side: a send refused
on a closed thread retires its draft instead of putting it back in `waiting`.

**How proven it is.** The echo enrollment was observed against live Meta (a DM sent from
the phone came back with the recipient's IGSID). The inbound handle enrollment (S6) is
implemented and covered by the test suite but has not been exercised against live Meta
yet — the User Profile API lookup needs a deployed account and a real reply to confirm
consent and the endpoint. The rest of this flow — the API, the page, the follow-up queue
and the approval-and-send path — is implemented and covered by the test suite but has not
yet carried a real conversation end to end.

## Things Meta doesn't tell you

Every line here cost at least an hour to find.

**Your app has two app secrets, and webhooks are signed with the second one.** Adding
the Instagram product auto-provisions a *nested* Instagram identity with its own app ID
and secret, separate from App settings → Basic. Meta's docs only ever say "your app's
App Secret." Sign with the wrong one and every webhook 403s. The Instagram app ID is
also the OAuth `client_id` for Business Login; the Meta one is not.

**The signature covers the raw request bytes.** Parse the body to JSON, re-serialize it,
and the digest changes — every webhook fails with nothing in the logs to explain it.

**Webhooks only fire when the app is in Live mode.** In Development mode, only the
dashboard's Test button delivers anything. This is indistinguishable from a broken
integration.

**Authorizing an account does not subscribe it to webhooks.** That's a separate POST to
`/me/subscribed_apps`. The dashboard's token generator does it silently, so a hand-built
OAuth flow looks connected and receives nothing forever. Check with
`GET /{ig-user-id}/subscribed_apps` — *not* `/{app-id}/subscriptions`, which returns an
empty array even when everything is correct.

**An account has two IDs.** `/me` returns an app-scoped `id` and an Instagram Business
`user_id` (the `17841…` form). Webhooks and the messages endpoint both use `user_id`.
Match on the other one and nothing routes, quietly.

**Private replies need the messaging scope, despite the documentation.** Meta's
private-reply docs list only `instagram_business_basic` and
`instagram_business_manage_comments`. A token with exactly those two is refused with
`IGApiException 10: Application does not have permission for this action`.

**Adding a scope later does nothing without `force_reauth`.** Instagram short-circuits
an account that already authorized and hands back a code carrying the *old* grant. The
reconnect appears to succeed and changes nothing.

**Meta redelivers webhooks.** We watched two extra deliveries of the same comment arrive
within four seconds. Since a private reply is one-shot per commenter, a duplicate spends
something you can't get back. Freeply claims each commenter in a Durable Object before
sending and releases the claim if the send fails, so redeliveries are dropped and genuine
retries still work.

---

## Troubleshooting

Setup, before anything is running:

| Symptom | Cause |
|---|---|
| `npm run setup` fails at the deploy, mentioning a subdomain | The Cloudflare account has no workers.dev subdomain. Register it at dash.cloudflare.com → Compute (Workers & Pages), then re-run |
| Deploy fails with "more than one account" | Your login sees several Cloudflare accounts. Set `CLOUDFLARE_ACCOUNT_ID` in `.dev.vars` and re-run |
| `npm run setup` says a value is "still the example value" | It's unedited in `.dev.vars`. `npm run init` fills the four generated ones; the Instagram pair and `OPERATOR_EMAIL` are yours |
| Connect an account → Instagram shows "Invalid redirect_uri" | `https://YOUR-HOSTNAME/auth/callback` isn't registered under Instagram → API setup with Instagram login → Business login settings. Step 4, item 5 |
| Connect an account → "Invalid platform app" | Same panel: the app's Business login settings are incomplete |
| `npm run dev` exits immediately | Node older than 22, or a non-function export added to `src/index.ts` — workerd refuses to mount one |

Running:

| Symptom | Cause |
|---|---|
| Webhook never fires on real comments | App still in Development mode — it must be published/Live |
| Verification fails when saving callback URL | `META_VERIFY_TOKEN` doesn't match the dashboard |
| Every webhook returns 403 | Signature computed over re-serialized JSON, not raw bytes |
| Webhooks 403 despite a correct secret | Meta signs with the **Instagram** app secret, not the Meta one. Check `INSTAGRAM_APP_SECRET` in `.dev.vars`. |
| OAuth flow rejects scopes | Wrong use case chosen at app creation |
| OAuth `client_id` rejected | You used the Meta app ID; Business Login wants the **Instagram** app ID |
| Can't generate an access token | Instagram Tester role not assigned, or the invite not yet accepted in the Instagram app |
| Can't add Instagram account | Account is personal, not Business or Creator |
| Account authorized but no webhooks arrive | OAuth doesn't subscribe. Check `GET /{ig-user-id}/subscribed_apps`; `/auth/callback` now does this automatically |
| `IGApiException 10: Application does not have permission` | Token lacks `instagram_business_manage_messages`. Required for private replies despite the docs |
| Nothing routes to the right account | Match on `user_id` (`17841…`), not the app-scoped `id`. Both come back from `/me` |
| Campaign never fires and nothing is wrong with it | Another active campaign shadows it — same account, keyword, and scope. The dashboard flags this |
| 1101 right after a deploy adding a DO method | The warm Durable Object is still on old code. Retry once it cycles |
| Story replies get no DM and leave no row in the send log | The campaign's "Also answer replies to your stories" box is off, or the webhook isn't subscribed to `messages`. A reply nothing matches is skipped before D1, so only `npm run tail` shows it, and only live |
| Need logs from before you started `npm run tail` | The `wrangler login` token is refused (`Forbidden`) by the Workers Observability API. Read them in the Cloudflare dashboard instead |

---

## How it's built

One Cloudflare Worker. D1 for campaigns, links, the send log, and cached post metrics.
One Durable Object per connected Instagram account. Two cron triggers. No framework, no
build step beyond `wrangler`, no runtime dependencies.

```
Meta → POST /webhook
  ├─ verify X-Hub-Signature-256 against the raw bytes
  ├─ return 200 immediately — Meta retries anything slow
  └─ per comment, in the background:
       ├─ find the first active campaign matching the post and any of its keywords
       ├─ claim the commenter in that account's Durable Object → already
       │    claimed means this is a redelivery; log it and stop
       └─ hand the finished message to the Durable Object, which sends it,
            posts the public reply if the DM landed, and writes the log

cron, every 15 min  → poll for comments whose webhook never arrived, and
                      replay them through the same path
cron, daily         → renew any access token inside a week of expiring, and
                      record whether Meta still delivers each account's webhook
```

The Durable Object exists for one reason: dedupe has to be correct under a burst. D1 is
eventually consistent across regions and would let a duplicate through when the same
person comments twice in three seconds. A Durable Object is single-threaded per account,
which is the serialization this needs. It's also why sends are per-account rather than
global.

It owns the retries too. A failed send goes into an outbox inside the same object and
comes back on a backoff — 30s, 2m, 10m, 30m, an hour — because a claim, its release, and
the retry between them are one piece of state, and splitting them across a queue and a
Durable Object makes two systems that can disagree. What's worth retrying is decided by
Meta's *error code*, not the HTTP status: Meta returns most rate limits as HTTP 400, so
reading the status alone treats a throttle as a permanent mistake and throws the lead
away.

`/l/:code` handles tracked links. A click only counts when the request looks like a real
navigation — Instagram fetches every URL in a DM to build a preview, and counting those
turns click totals into noise. Instagram's in-app *browser* sends a user-agent containing
"instagram" too, so the filter can't just match the name; it checks `Sec-Fetch-Mode`.

### What's proven, and what's only written

The comment → DM → public reply loop has been running in production and the dedupe is
proven against real Meta redelivery: two extra deliveries of the same comment arrived
within four seconds and neither produced a second DM.

**The reliability layer around it is deployed but unproven.** Token refresh,
missed-webhook reconciliation, and send retries are implemented, covered by the test
suite, and their cron triggers have been running since 25 July 2026 — but not one of the
failure paths they exist for has actually occurred. Read them as written and tested, not
as proven. In particular:

- **Token refresh has never actually renewed a token.** Until you deploy and a cron runs,
  an account still stops working ~60 days after you connect it. The dashboard shows the
  countdown either way.
- **Reconciliation has never recovered a real dropped webhook.** The polling, the 7-day
  cutoff and the dedupe on replay are all there and tested; the case they exist for has
  only ever been simulated.
- **No retry has run against a real Graph API failure.** The backoff and the permanent-vs-
  transient split are written against Meta's documented error codes.
- **The post picker calls `GET /me/media`, which hasn't been exercised live either.** If it
  returns nothing the form falls back to the raw post ID field, so this one fails softly.
- **Ice Breakers have never run against live Meta at all.** They need the
  `messaging_postbacks` webhook field subscribed.
- **Story replies have answered live, link button included.** Whether Meta delivers a
  story reply with the story id attached — which per-story dedupe depends on — has only
  been assumed, not observed.
- **Whether Meta's one-shot rule is per comment or per commenter is an assumption.** An
  account-wide campaign answering the same person on a second post depends on it being
  per comment. The evidence is a thread observed on someone else's account, not a test on
  ours — see the note on `dedupeKey` in `src/db.ts`. If the stricter reading is right,
  Meta refuses the second send and it lands as `failed` in the log rather than vanishing.

Genuine gaps, still:

- **No DM inbox.** Instagram opens a 24-hour window when someone replies to your DM, the
  default copy asks for a reply, and nothing listens for one.
- **Single-tenant only.** Accounts you have a role on. Anything else means App Review.
- **No pacing.** Nothing spaces sends out to stay under Meta's throughput limits; the
  retry backoff reacts to a throttle after it happens.

---

## Local development

```bash
npm run init    # creates .dev.vars; locally the values only need to match each other
npm run dev     # applies migrations to the local D1 first, then serves on :8787
```

Run the tests one file at a time, each under a time limit (validated 2026-11-23):

```bash
timeout 180 npx vitest run test/integration/prospects-page.test.ts
```

- A multi-file `vitest run` of the prospect suites can hang for minutes instead of failing.
- `json-api > answers 404 for every route when API_TOKEN is unset` fails wherever `.dev.vars` defines
  `API_TOKEN`: vitest loads it, so the route answers 401. Environment, not a regression.

The local database is a separate SQLite file under `.wrangler/`, untouched by anything
remote. `npm run dev` applies migrations to it on every start — without that the Worker
comes up against a database with no tables and 500s on its own dashboard.

Exercise the webhook without involving Meta. Note the secret: the Worker verifies against
`INSTAGRAM_APP_SECRET`, because that's the one Meta signs with.

```bash
BODY='{"object":"instagram","entry":[{"id":"178414","changes":[{"field":"comments","value":{"id":"18000","text":"LINK please","media":{"id":"17900"},"from":{"id":"78000","username":"someuser"}}}]}]}'
SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$(grep INSTAGRAM_APP_SECRET .dev.vars | cut -d'"' -f2)" | sed 's/^.*= //')
curl -s -X POST http://127.0.0.1:8787/webhook \
  -H "content-type: application/json" \
  -H "x-hub-signature-256: sha256=$SIG" -d "$BODY"
```

To retest with a commenter who has already been messaged, clear that account's dedupe
state: dashboard → **Settings** → *Reset dedupe for @account*. It forgets who has been
messaged; it does not resend anything.

```bash
npm test        # 161 tests against workerd, with a real D1 and Durable Object
npm run typecheck
```

## Notes for contributors

The signature is computed over the **raw request bytes**. `receiveEvent` reads
`arrayBuffer()` before any parsing for exactly this reason — parse to JSON, re-serialize,
and the digest changes, so every webhook 403s with no obvious cause.

Dedupe state lives in the Durable Object, not in D1. Clearing the send log does *not*
let already-messaged people be messaged again, which is the correct behaviour and the
opposite of what most people expect.

A send that's mid-retry has no row in `sends` yet — its outcome isn't known. That's why
reconciliation asks the Durable Object what's still pending instead of trusting the log;
without it, a message on its way would be counted as missed and replayed.

`npm run setup` writes two local edits into `wrangler.jsonc`: your D1 `database_id` and
your `OPERATOR_EMAIL`. Both are correct for you and wrong for everyone else — keep them
out of commits and pull requests. `git diff wrangler.jsonc` before staging.

[`CLAUDE.md`](./CLAUDE.md) is the runbook Claude follows for setup and for changes here.
If you change the setup flow, the Meta prompts, or one of the four traps in "Things Meta
doesn't tell you", update it in the same pull request — it drifts silently otherwise, and
a stale runbook is worse than none.

---

## License

MIT. See [LICENSE](./LICENSE).

It runs your own Instagram accounts, and what you send through it is yours to answer for.
Meta's Platform Terms still apply to anything built on their API.
