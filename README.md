# WhatsApp MFA Confirmation API

A Node.js HTTPS service that asks users to confirm a multi-factor authentication (MFA) reset over WhatsApp before the reset is carried out.

When a helpdesk ticket requests an MFA reset, Freshservice calls this API. The API sends the user a WhatsApp message, and the user replies **1** (confirm) or **2** (cancel). The reply is written to Dataverse, and on approval a Power Automate flow performs the reset.

**Author:** Chinmaya Mishra · **Licence:** proprietary (see [LICENSE](LICENSE))

---

## Business objectives

- **Verify the requester.** An MFA reset is a high-risk action. Only the owner of the registered mobile number can approve it.
- **Remove a manual step.** Helpdesk agents no longer need to call the user to confirm their identity.
- **Keep an audit trail.** Every request, reply and status change is recorded in Dataverse and in daily log files.
- **Stay reliable on an unstable network.** Status updates are queued and delivered when the network is available again, so Freshservice is never kept waiting.

## Key features

| Feature | Description |
|---|---|
| WhatsApp confirmation | Sends a confirmation message and handles **1 / confirm** and **2 / cancel** replies. Requests expire after 5 minutes. |
| Secure API | API key plus a short-lived JWT (10 minutes), validated request fields, rate limits, helmet headers, HTTPS only. |
| Safe phone handling | Normalises numbers to international format. A number without a country code is never guessed (see [docs/API_DOCUMENTATION.md](docs/API_DOCUMENTATION.md)). |
| Duplicate protection | A repeated call for the same ticket and phone within 2 minutes sends nothing new. |
| Outbox queue | Dataverse and Power Automate calls are saved to disk and delivered in the background, with retries that cannot cause duplicate requests. |
| Local reply matching | Replies are matched to their ticket from a local store, so users can still reply during a Dataverse outage. |
| Startup recovery | On start, open tickets are reloaded and expired ones are closed. |
| Monitoring and daily report | Every API request is recorded. A daily HTML/CSV report is sent through a Power Automate flow (optional). |
| Network diagnostics | `npm run network:diagnostics` checks DNS, TCP, TLS and HTTPS to Power Platform. |

## Technology stack

| Area | Technology |
|---|---|
| Runtime | Node.js 24 (CommonJS) |
| Web | Express 5, HTTPS with a PFX certificate |
| WhatsApp | whatsapp-web.js (drives WhatsApp Web through Puppeteer / Chromium) |
| Security | helmet, cors, express-rate-limit, express-validator, jsonwebtoken |
| Secrets | keytar (Windows Credential Manager) |
| Integrations | Microsoft Power Automate HTTP triggers, Dataverse, Freshservice, Outlook SMTP |
| Scheduling | node-cron |
| Process manager | pm2 |
| Tests | Node.js built-in test runner (`node:test`) |

## Architecture

```mermaid
flowchart LR
  FS[Freshservice workflow] -->|POST /api/auth/token<br/>POST /api/send-confirmation| API
  subgraph API[WhatsApp MFA Confirmation API - HTTPS :8443]
    R[Routes, auth, validation, rate limits] --> S[WhatsApp service]
    S --> Q[Outbox queue + pending store]
    M[Monitoring + daily report]
  end
  S <-->|whatsapp-web.js| WA[WhatsApp user]
  Q -->|status writes| PA1[Power Automate: Dataverse sync] --> DV[(Dataverse)]
  Q -->|approve / reject| PA2[Power Automate: MFA reset flow]
  M -->|daily report| PA3[Power Automate: report flow] --> Mail[Outlook email]
```

More detail: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Project structure

```
whatsapp-api-latest/
├── src/
│   ├── server.js               HTTPS server start-up
│   ├── app.js                  Express app: security, rate limits, routes
│   ├── setup-secrets.js        Stores a secret in Windows Credential Manager
│   ├── ecosystem.config.js     pm2 configuration
│   ├── routes/                 auth.routes.js, whatsapp.routes.js
│   ├── middleware/             auth.js (API key + JWT), validateConfirmation.js
│   ├── whatsapp/               client.js, handlers.js, service.js
│   ├── utils/                  dataverseSync, resilientHttp, outbox, pendingStore,
│   │                           phone, logger, mailer, secrets
│   ├── monitoring/             request recorder, report builder, renderers, scheduler
│   └── jobs/                   dailyLogMailer.js
├── scripts/                    daily-report.js, network-diagnostics.js
├── test/                       automated tests (node:test)
├── docs/                       project documentation
├── .env.example                configuration template
└── package.json
```

Not in the repository (see [.gitignore](.gitignore)): `.env`, `certs/`, `.wwebjs_auth/`, `.wwebjs_cache/`, `logs/`, `data/` and `node_modules/`.

## Prerequisites

- Windows Server or Windows 10/11, with a logged-in desktop session (Chromium runs in a visible window).
- Node.js 24 or later, and npm.
- pm2 (`npm install -g pm2`).
- A TLS certificate in PFX format.
- A WhatsApp account on a phone, to link by QR code.
- Power Automate HTTP-trigger flows for Dataverse sync and MFA reset (optional: daily report).
- Outbound HTTPS from the server to `*.environment.api.powerplatform.com` and `web.whatsapp.com`.

## Installation

```powershell
git clone <repository-url>
cd whatsapp-api-latest
npm install
Copy-Item .env.example .env      # then edit .env
```

Full steps: [docs/INSTALLATION.md](docs/INSTALLATION.md).

## Configuration

1. **`.env`**: port, PFX password, approval flow URL, outbox and timeout settings. Every setting is listed in [.env.example](.env.example).
2. **Windows Credential Manager** (service `WhatsAppAPI`): store each secret with
   ```powershell
   node src/setup-secrets.js API_KEY
   node src/setup-secrets.js JWT_SECRET
   node src/setup-secrets.js DATAVERSE_SYNC_URL
   ```
3. **Certificate**: place the PFX file at `certs/server.pfx`.

## Running

```powershell
npm start                     # foreground
npm run dev                   # restart on file change
pm2 start src/server.js --name whatsapp-api --node-args="--use-system-ca"   # production
```

On first start, scan the QR code with WhatsApp (Linked devices). The session is kept in `.wwebjs_auth/`. Wait for `WhatsApp Client Ready` before sending requests.

## Testing

```powershell
npm test
```

The tests use a fake Power Automate server and need no WhatsApp or network access. Current result: **39 passed, 0 failed**.

## Deployment

The service runs under pm2 on a Windows server. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for deployment, updates, rollback and the daily report.

## Security

- Secrets are stored in Windows Credential Manager or `.env`, never in the code.
- Access needs an API key plus a JWT that expires after 10 minutes.
- The service uses HTTPS only, with input validation, rate limits and redaction of signed URLs in logs.
- `.wwebjs_auth/` gives full access to the linked WhatsApp account. Protect it like a password.
- Logs and `data/` contain personal data. Keep them on the server.

Full details: [docs/SECURITY.md](docs/SECURITY.md).

## Documentation

| Document | Content |
|---|---|
| [docs/PROJECT_OVERVIEW.md](docs/PROJECT_OVERVIEW.md) | Business and functional requirements |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Components, data, workflows, diagrams |
| [docs/INSTALLATION.md](docs/INSTALLATION.md) | Installation and configuration |
| [docs/API_DOCUMENTATION.md](docs/API_DOCUMENTATION.md) | Endpoints, requests and responses |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Production deployment and operations |
| [docs/SECURITY.md](docs/SECURITY.md) | Security controls and secret handling |
| [docs/DAILY_REPORT_POWER_AUTOMATE.md](docs/DAILY_REPORT_POWER_AUTOMATE.md) | Daily report flow set-up |
| [CONTRIBUTING.md](CONTRIBUTING.md) | How to make changes |

## Known limitations

- **Single instance only.** Rate limits and duplicate protection are in memory, and the queue is a local file.
- The daily rate limit (100 per 24 hours) resets when the service restarts, and rejected requests count toward it.
- whatsapp-web.js is an unofficial client for WhatsApp Web. WhatsApp changes can break it, and the session must be re-linked by QR code if it is logged out.
- Windows only (keytar, Credential Manager, a visible Chromium window).

## Future enhancements (planned, not implemented)

- Move to the official WhatsApp Business Cloud API.
- Make the rate limits configurable, and count only accepted requests toward the daily limit.
- Shared storage (for example Redis) for rate limits and the queue, to allow more than one instance.
- Remove unused code (`src/jobs/dailyLogMailer.js`, commented-out routes).
- Continuous integration that runs the tests on every push.
