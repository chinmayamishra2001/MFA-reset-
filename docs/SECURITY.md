# Security

## 1. Controls in the code

| Control | Implementation |
|---|---|
| Transport | HTTPS only (`https.createServer` with a PFX certificate) |
| Caller authentication | `x-api-key` compared with Credential Manager `API_KEY` |
| Access token | JWT HS256, 10 minutes, issuer `whatsapp-api`, audience `freshservice`, algorithm fixed on verify |
| Input validation | express-validator rules for every field (see [API_DOCUMENTATION.md](API_DOCUMENTATION.md)) |
| Abuse limits | 30 requests per minute (global) and 100 per 24 hours (send-confirmation), per IP |
| Body size | JSON limited to 10 kB |
| Headers | helmet (CSP turned off: API only); `x-powered-by` removed |
| CORS | browser origins only from `CORS_ORIGINS` |
| Phone safety | a number without a country code is never guessed, so a stranger cannot approve a reset |
| Expiry | a confirmation is valid for 5 minutes |
| Duplicate safety | a write that may already have been processed is never retried |
| Log hygiene | signed URLs (`sig=`), query strings and bearer tokens are removed from log output; phone numbers are masked in most lines; failed-validation logs record field names, not values |
| Error detail | with `NODE_ENV=production`, callers get no internal error messages |

## 2. Secrets

| Secret | Stored in | Used for |
|---|---|---|
| `API_KEY` | Credential Manager | caller authentication |
| `JWT_SECRET` | Credential Manager | token signing |
| `DATAVERSE_SYNC_URL` | Credential Manager | Dataverse flow (signed URL) |
| `DAILY_REPORT_FLOW_URL`, `DAILY_REPORT_SHARED_KEY` | Credential Manager (preferred) or `.env` | daily report flow |
| `POWER_AUTOMATE_URL` | `.env` | MFA reset flow (signed URL) |
| `SSL_PFX_PASSWORD` | `.env` | certificate password |
| `SMTP_PASS` | `.env` | SMTP login |

**Rules**

- Never commit `.env`, `certs/`, or any key, password or signed URL. The [.gitignore](../.gitignore) blocks the known files.
- Store Credential Manager secrets with `node src/setup-secrets.js <NAME>`. Never write values into source files.
- A Power Automate HTTP trigger URL includes its signature (`sig=`). Anyone with the URL can run the flow. Treat it as a password.
- If a secret has been pasted into chat, email, a ticket or a file, **rotate it**:
  - `API_KEY` / `JWT_SECRET`: store a new value, then update Freshservice.
  - Flow URLs: regenerate the trigger URL in Power Automate (or recreate the trigger), then store the new URL.
  - PFX password: re-export the certificate with a new password, then update `.env`.

## 3. Sensitive data on the server (never commit)

| Path | Why it is sensitive |
|---|---|
| `.wwebjs_auth/` | the linked WhatsApp session: whoever has it can send messages as that account |
| `.wwebjs_cache/`, `src/qr/` | WhatsApp Web cache and login QR images |
| `logs/` | names, phone numbers, email addresses, ticket IDs |
| `data/` | queued payloads and open requests with personal data |
| `certs/` | TLS private keys |

Restrict access to the application folder to the service account and administrators.

## 4. Known risks

| Risk | Note / mitigation |
|---|---|
| Unofficial WhatsApp client | whatsapp-web.js automates WhatsApp Web; account restrictions or breaking changes are possible. Planned: official WhatsApp Business API. |
| Static API key | rotate it regularly; restrict port 8443 to the Freshservice source addresses in the firewall |
| In-memory rate limits | reset on restart; a flood of invalid requests can use up the daily limit for valid ones |
| Error detail outside production | set `NODE_ENV=production` on the server |
| Puppeteer launched with `--no-sandbox` | run under a dedicated low-privilege Windows account |

## 5. Reporting a problem

Report security issues privately to the maintainer, Chinmaya Mishra <chinmayam030@gmail.com>. Do not open a public issue.
