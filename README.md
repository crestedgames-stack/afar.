# Afar

Afar is a small text chat with a stranger from anywhere. Each person picks their own country, and that country is shown to the stranger they match with. They can chat with people from anywhere, or choose the countries they are willing to meet. There is no camera, no voice, and no account.

The number of people online, when it is shown, is the number of open connections on this server.

## Run it locally

Node.js 22 or newer.

```bash
npm install
cp .env.example .env
npm test
npm run dev
```

Open http://localhost:8080. Put a long value in `ADMIN_PASSWORD` before using `/admin`.

`npm run dev` builds the browser bundle and the server, then restarts the server when `dist/server.js` changes. After editing TypeScript, run `npm run build` again.

## How matching works

- You choose your country. The stranger you match with sees it: "Connected with a stranger · Canada".
- **Chat with** defaults to Anywhere, an empty preference that matches any country. That is the largest pool.
- You can add one or more countries instead. Two people match only when each accepts the other's country. The first compatible person waiting is chosen.
- A person in Japan who left Chat with on Anywhere can still match a person in Canada.
- Skip asks you to confirm (`Sure?`, or Escape twice) so a good conversation is not dropped by accident. The other person sees “Stranger disconnected”, and you start looking again.
- After a chat ends, Next looks for another stranger with one click.
- Closing the tab or dropping the network ends the chat and tells the other person.

Messages are plain text, capped at 500 characters. Each connection can send 8 messages every 10 seconds. Reports are limited per IP as well.

## Translation

Each person picks a language, or Afar uses the language already set in the browser. When the two languages differ, incoming messages are translated and the original stays available under Show original. Icebreaker questions are translated when your language is not English.

With no DeepL key, that request runs in the visitor's browser through MyMemory, so each person uses their own connection. The browser sends `TRANSLATE_CONTACT_EMAIL` (or the built-in contact address) as MyMemory's `de` parameter. Letters pick the source language: Chinese, Japanese, Korean, Cyrillic, Arabic, and the other non-Latin scripts are recognized directly, and Latin text asks MyMemory to autodetect. The "Translated from" label uses that detected language. If MyMemory is over its limit, returns an error, or sends the text back unchanged, the browser asks this server to translate with Gemini (`GEMINI_API_KEY` or `GOOGLE_GENERATIVE_AI_API_KEY`, model `GEMINI_MODEL`, default `gemini-2.5-flash-lite`). That call only works for an open chat connection, at most 60 times a minute per IP and 1,000 characters. A missing key or a Gemini 429 leaves the original text. The original text shows immediately. If the request fails or takes more than a few seconds, it stays as written. Set `DEEPL_API_KEY` to translate on the server with DeepL Free instead. The browser does not call MyMemory in that case. A DeepL or Gemini failure is logged on the server and the original text is delivered.

The landing page and the start of each chat remind people not to share personal information.

## Reports

During a chat, and while the transcript is still on screen after the other person leaves, Report asks for a reason and an optional note. The report stores:

- time, the reporter's country, the stranger's country, reason, and note
- the transcript, labeled from the reporter’s side
- the reported connection’s IP (shown as the offender IP) and a salted hash of both IPs

The chat ends. The other person is told the stranger disconnected, not that they were reported. The reporter can click Next.

Reports and bans are written to `DATA_DIR/store.json` (default `./data`) unless `DATABASE_URL` is set. A random `ip-salt` file is created beside the file store unless `IP_HASH_SALT` is set. Render's free disk is wiped on restart, so set `DATABASE_URL` to a Neon Postgres URL when you need the reports to survive. If that database cannot be reached at startup, Afar logs the error and uses the file store instead. The process logs `Storage: postgres` or `Storage: file`.

If email settings are missing, the report is still saved and nothing is sent.

## Admin

`/admin` is the private review page.

- If `ADMIN_PASSWORD` is unset, the page says admin is turned off and does not show reports.
- With a password set, sign in sets an HttpOnly session cookie.
- Reports are listed newest first. Each one shows the offender IP and its hash. You can mark one resolved, delete it, ban that IP for 24 hours, or ban it permanently.
- A permanent ban is stored for 999 days and labeled Permanent. Older bans that have no type still count as 24-hour bans.
- Active bans list the type (24h or Permanent), the offender IP, its hash, and the until date. Lift ban removes that IP. A ban is checked when a connection opens. A banned visitor sees "You can't connect right now. Try again later." as soon as the socket connects.

## Email

Set either Resend or SMTP, plus both address variables. Resend wins when `RESEND_API_KEY` is present.

| Variable | Purpose |
| --- | --- |
| `RESEND_API_KEY` | Resend API key |
| `REPORT_FROM_EMAIL` | From address, for example `Afar <reports@example.com>` |
| `REPORT_TO_EMAIL` | Where reports are sent |
| `SMTP_HOST` | SMTP server, used only when Resend is unset |
| `SMTP_PORT` | Default `587`. Port `465` uses implicit TLS |
| `SMTP_USER` / `SMTP_PASS` | SMTP auth, when the server requires it |
| `SMTP_SECURE` | `1` for implicit TLS |

A failed send is logged and does not discard the saved report.

## Other environment variables

| Variable | Purpose |
| --- | --- |
| `PORT` | HTTP port, default `8080` |
| `DATA_DIR` | Reports, bans, and the IP salt |
| `ADMIN_PASSWORD` | Required to open `/admin` |
| `TRUST_PROXY` | Set to `1` behind Render, Fly, or another reverse proxy so bans use the visitor IP |
| `IP_HASH_SALT` | Optional stable salt for IP hashes |
| `DEEPL_API_KEY` | Optional. When set, the server translates with DeepL Free. When unset, each browser translates with MyMemory |
| `TRANSLATE_CONTACT_EMAIL` | Optional email sent with MyMemory requests. Defaults to the built-in contact address |
| `GEMINI_API_KEY` | Optional. Used when MyMemory cannot translate. `GOOGLE_GENERATIVE_AI_API_KEY` is accepted too |
| `GEMINI_MODEL` | Optional Gemini model. Defaults to `gemini-2.5-flash-lite` |
| `DATABASE_URL` | Optional Neon Postgres URL. When set, reports and bans are stored there. When unset or unreachable, Afar uses files in `DATA_DIR` |

`GET /health` returns `{ "ok": true, "connections": N }`. The process closes open sockets on SIGTERM and SIGINT.

## Deploy

Matching state lives in memory. Run one instance. A second copy has its own queue and its own report file, and a sleeping machine drops every chat.

### Docker

```bash
docker build -t afar .
docker run --rm -p 8080:8080 \
  -e ADMIN_PASSWORD='use-a-long-password' \
  -e TRUST_PROXY=1 \
  -e DATA_DIR=/data \
  -v afar-data:/data \
  afar
```

The container listens on `8080` and drops to an unprivileged user after fixing ownership of `DATA_DIR`.

### Render

`render.yaml` describes a Docker web service. In the Render dashboard, set `ADMIN_PASSWORD` and any email variables. `TRUST_PROXY` is already `1`.

Render’s free web service disk is ephemeral. Set `DATABASE_URL` to a Neon Postgres connection string so reports and bans survive sleep and restarts. A persistent disk is the alternative on a plan that allows it, mounted at `/var/data` (the `DATA_DIR` in the blueprint):

```yaml
disk:
  name: afar-data
  mountPath: /var/data
  sizeGB: 1
```

Custom domain: open the service, go to Settings → Custom Domains, add the domain, and create the CNAME record Render shows. HTTPS and WebSockets are handled by Render’s proxy.

### Fly.io

Create the volume before the first deploy, in the same region as `primary_region` in `fly.toml`:

```bash
fly apps create afar
fly volumes create afar_data --size 1 --region iad
fly secrets set ADMIN_PASSWORD='use-a-long-password' IP_HASH_SALT="$(openssl rand -hex 32)"
fly deploy
```

`fly.toml` keeps one machine running so chats are not cut off by an automatic stop. Add email secrets the same way when you want them.

Custom domain:

```bash
fly certs add chat.example.com
```

Add the A and AAAA records Fly prints, then check `fly certs show chat.example.com`. The service already redirects HTTP to HTTPS.

## Tests

```bash
npm test
npm run typecheck
npm run e2e
```

`npm test` covers cross-country matching, country preferences (Anywhere, several countries, and mutual acceptance), the country shown to each person, skip and next, disconnects, rate limits, report storage, the offender IP on reports and bans, admin sign-in, resolve, delete, the 24-hour IP ban, proxy client IPs, and email that does nothing until it is configured. The browser script needs Playwright’s Chromium (`npx playwright install chromium`) and checks two pages matching, typing, messaging, and Skip.
