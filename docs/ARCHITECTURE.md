# Architecture

## 1. System context

```mermaid
flowchart LR
  User((End user<br/>WhatsApp))
  FS[Freshservice<br/>Workflow Automator]
  API[WhatsApp MFA<br/>Confirmation API]
  PA1[Power Automate<br/>Dataverse sync trigger]
  PA2[Power Automate<br/>MFA reset flow]
  PA3[Power Automate<br/>daily report flow]
  DV[(Dataverse)]
  Ops[IT operations<br/>Outlook]

  FS -- HTTPS + API key + JWT --> API
  API -- WhatsApp Web --> User
  User -- reply 1 / 2 --> API
  API -- status read/write --> PA1 --> DV
  API -- Approved / Rejected --> PA2
  API -- daily report --> PA3 --> Ops
```

## 2. Components

```mermaid
flowchart TB
  subgraph HTTP[HTTP layer - src/app.js]
    REC[monitoring/requestRecorder]
    SEC[cors + helmet + compression + morgan + 10 kb JSON limit]
    RL[rate limits: 30/min global, 100/24 h send-confirmation]
    AUTHR[routes/auth.routes - POST /api/auth/token]
    WAR[routes/whatsapp.routes - GET /api/health, POST /api/send-confirmation]
    MW[middleware/auth + validateConfirmation]
  end
  subgraph CORE[WhatsApp core - src/whatsapp]
    CLI[client.js - whatsapp-web.js client, reply matching]
    HND[handlers.js - incoming messages]
    SVC[service.js - send, confirm, cancel, expire, dedupe]
  end
  subgraph UTIL[Utilities - src/utils]
    OBX[outbox.js - saved queue]
    PST[pendingStore.js - local open requests]
    DVS[dataverseSync.js]
    RH[resilientHttp.js - timeouts, retries, redaction]
    PH[phone.js]
    LOG[logger.js]
    SECR[secrets.js - keytar]
  end
  subgraph MON[Monitoring - src/monitoring]
    EVT[events.js]
    RB[reportBuilder + renderers]
    DR[dailyReport + scheduler]
  end

  REC --> SEC --> RL --> AUTHR
  RL --> WAR --> MW --> SVC
  HND --> CLI --> SVC
  SVC --> PST
  SVC --> OBX --> DVS --> RH
  OBX --> RH
  SVC --> PH
  MW --> SECR
  DVS --> SECR
  DR --> RB --> EVT
```

| Component | Responsibility |
|---|---|
| `src/server.js` | Loads `.env`, starts HTTPS on `PORT` (default 8443) with `certs/server.pfx`, runs start-up recovery, starts the report scheduler |
| `src/app.js` | Middleware order, rate limits, routes, 404 and error handlers |
| `src/middleware/auth.js` | Checks `x-api-key` against Credential Manager `API_KEY`, then verifies the Bearer JWT (HS256, issuer `whatsapp-api`, audience `freshservice`) |
| `src/middleware/validateConfirmation.js` | Validates `phone`, `countryCode`, `emailId`, `ticketId`, `userName` |
| `src/whatsapp/client.js` | Creates the whatsapp-web.js client (LocalAuth session in `.wwebjs_auth/`); finds the open request for a chat |
| `src/whatsapp/handlers.js` | Reads incoming messages and calls confirm or cancel |
| `src/whatsapp/service.js` | Business logic: duplicate protection, sending, approve, reject, expiry, start-up recovery |
| `src/utils/outbox.js` | Queue saved to `data/outbox.json`; background worker; safe retry rules |
| `src/utils/pendingStore.js` | Open requests saved to `data/pending.json`, used to match replies without Dataverse |
| `src/utils/dataverseSync.js` | Dataverse operations through the Power Automate trigger (`DATAVERSE_SYNC_URL`) |
| `src/utils/resilientHttp.js` | Connect and request timeouts, retries with backoff, tracking IDs, keep-alive, redaction of `sig=` |
| `src/monitoring/*` | Request recording, log parsing, daily report building, HTML/CSV output, scheduled sending |

## 3. Data architecture

The service has **no database of its own**.

### 3.1 Dataverse (system of record)

Accessed only through the Power Automate HTTP trigger. These are the fields the code uses:

| Field | Meaning |
|---|---|
| `cr0f1_ticketid` | Freshservice ticket number |
| `cr0f1_expiresat` | Expiry time of the confirmation |
| status | `Pending` → `WhatsApp Sent` → `Approved` / `Rejected` / `Expired` |
| correlation (chat ID) | WhatsApp chat ID used to match the reply |
| user name, email, phone | Requester details |

### 3.2 Local files

| File | Content | Retention |
|---|---|---|
| `data/outbox.json` | Queued calls: `id, kind (sync/notify), ticketId, payload, createdAt, attempts, nextAttemptAt, lastError` | Removed when delivered; abandoned after `OUTBOX_MAX_AGE_MS` (1 hour) |
| `data/pending.json` | Open requests: `ticketId, chatId, userName, emailId, phone, expiresAt, status, outcome` | Removed after 24 hours |
| `logs/<date>/*.log` | Application, network (JSON lines) and monitoring (JSON lines) logs | Kept on disk |
| `logs/<date>/daily-report.*` | Generated report files and the "sent" marker | Kept on disk |

Writes to the queue files are atomic (write to a temporary file, then rename). A corrupt file is renamed to `.corrupt-<timestamp>` and a new one is started.

## 4. API architecture

REST over HTTPS, JSON in and out. Two steps for every call:

```mermaid
sequenceDiagram
  participant FS as Freshservice
  participant API
  FS->>API: POST /api/auth/token (x-api-key)
  API-->>FS: 200 {token, expiresIn: "10m"}
  FS->>API: POST /api/send-confirmation (x-api-key + Bearer token)
  API-->>FS: 200 {success, delivery, reason?, duplicate?}
```

See [API_DOCUMENTATION.md](API_DOCUMENTATION.md).

## 5. Authentication flow

```mermaid
flowchart LR
  A[Request] --> B{x-api-key present<br/>and equal to API_KEY?}
  B -- no --> X1[401]
  B -- yes --> C{Route}
  C -- /api/auth/token --> T[Sign JWT HS256<br/>iss whatsapp-api, aud freshservice, 10 min] --> OK1[200 token]
  C -- /api/send-confirmation --> D{Bearer JWT valid?}
  D -- no --> X2[401]
  D -- yes --> E[Validation] --> F[Service]
```

Secrets are read from Windows Credential Manager on every request, so a new `API_KEY` takes effect at once, without a restart.

## 6. Main workflow

```mermaid
sequenceDiagram
  participant FS as Freshservice
  participant API
  participant WA as WhatsApp user
  participant Q as Outbox
  participant DV as Dataverse (via Power Automate)
  participant PA as MFA reset flow

  FS->>API: send-confirmation
  API->>API: validate, dedupe, normalise phone
  API->>WA: "Confirmation Required - reply 1 or 2"
  API->>Q: queue status Pending, WhatsApp Sent
  API-->>FS: 200 delivery=whatsapp
  Q->>DV: deliver in order (retry if the network is down)
  WA->>API: reply "1"
  API->>API: match chat (local store, else Dataverse)
  API->>WA: confirmation text
  API->>Q: queue status Approved + notify
  Q->>DV: status Approved
  Q->>PA: Approved
  PA->>PA: reset MFA
```

**Other paths**

- Reply **2**: status Rejected, and the flow is notified as Rejected.
- No reply within 5 minutes, or a reply after expiry: status Expired. Nothing is sent to the MFA reset flow.
- Number without a country code: nothing is sent; response `delivery: "none", reason: "no_country_code"`.
- Number not on WhatsApp: nothing is sent; response `delivery: "none", reason: "whatsapp_not_found"`.

## 7. Outbox retry rules

| Outcome | Action |
|---|---|
| Success | Job removed |
| HTTP 4xx (except 408 and 429) | Dropped and logged as refused |
| Request may already have been processed (timeout after sending) for a Pending write or a notification | Dropped and logged as "needs manual check", so it is never sent twice |
| Older than `OUTBOX_MAX_AGE_MS` | Abandoned and logged |
| Any other failure | Retried after 15 s, 30 s, 60 s and up to `OUTBOX_RETRY_MAX_MS`, keeping the order per ticket |

Set `OUTBOX_ENABLED=false` to go back to synchronous calls.

## 8. Deployment architecture

```mermaid
flowchart LR
  subgraph Corp[Company network]
    FS[Freshservice<br/>orchestration server] -->|HTTPS 8443| SRV
    subgraph SRV[Windows application server]
      PM2[pm2] --> NODE[Node.js API]
      NODE --> CHR[Chromium<br/>WhatsApp Web]
      NODE --> CM[(Credential Manager)]
      NODE --> FILES[(logs/, data/, .wwebjs_auth/)]
    end
  end
  CHR -->|HTTPS 443| WAW[web.whatsapp.com]
  NODE -->|HTTPS 443| PP[Power Platform<br/>*.environment.api.powerplatform.com]
  NODE -->|SMTP 587| SMTP[Outlook SMTP]
```

See [DEPLOYMENT.md](DEPLOYMENT.md).
