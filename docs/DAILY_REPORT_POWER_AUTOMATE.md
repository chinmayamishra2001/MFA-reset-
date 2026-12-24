# Daily MFA Monitoring Report: Power Automate + Outlook setup

Every morning the WhatsApp MFA application builds a report covering the previous day and posts it to a Power Automate flow. The flow emails it to the M365 team.

```
logs\<date>\ (app, audit, error, network, monitoring)
        │  07:00 (server local time), previous day
        ▼
src\monitoring  ── builds report ──► logs\<date>\daily-report.html / .json / *.csv  (local copy)
        │ HTTPS POST (signed trigger URL, optional x-report-key header)
        ▼
Power Automate: "When an HTTP request is received"
        ├─► Send an email (V2) to the M365 team: HTML body + 3 CSV attachments
        └─► Response 202
```

The application's existing behaviour is unchanged. The scheduler is **off** until `DAILY_REPORT_ENABLED=true`.

---

## 1. Create the flow

1. In Power Automate, choose **Create → Instant cloud flow → When an HTTP request is received**, and name it "WhatsApp MFA – Daily Report".
2. Configure the trigger:
   - **Who can trigger the flow:** *Anyone*. The URL carries a `sig=` signature, so treat the URL as a secret.
   - **Method:** `POST`
   - **Request Body JSON Schema:**

```json
{
  "type": "object",
  "properties": {
    "reportDate":   { "type": "string" },
    "subject":      { "type": "string" },
    "to":           { "type": "string" },
    "healthStatus": { "type": "string" },
    "htmlBody":     { "type": "string" },
    "summary":      { "type": "object" },
    "attachments": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "Name":         { "type": "string" },
          "ContentBytes": { "type": "string" }
        }
      }
    }
  },
  "required": ["reportDate", "subject", "htmlBody"]
}
```

3. **Optional shared key.** In the trigger's **Settings → Trigger conditions**, add:
   ```
   @equals(triggerOutputs()?['headers']?['x-report-key'], 'PUT-A-LONG-RANDOM-VALUE-HERE')
   ```
   Store the same value on the server as `DAILY_REPORT_SHARED_KEY` (step 2.2). Requests without the key don't start the flow.

4. Add **Office 365 Outlook → Send an email (V2)**. If the email should come from a shared mailbox, use *Send an email from a shared mailbox (V2)* instead. Fill it in as follows:

   | Field | Value |
   |---|---|
   | To | `m365team@yourdomain.com`, or the expression `coalesce(triggerBody()?['to'], 'm365team@yourdomain.com')` |
   | Subject | expression `triggerBody()?['subject']` |
   | Body | Switch the body editor to **code view (`</>`)**, then insert the expression `triggerBody()?['htmlBody']` |
   | Attachments | Select **Switch to input entire array**, then insert the expression `triggerBody()?['attachments']` |
   | Importance | expression `if(equals(triggerBody()?['healthStatus'],'RED'),'High','Normal')` |

   The attachments already use the exact `Name` / `ContentBytes` shape that Outlook expects:
   - `mfa-transactions-<date>.csv`: one row per ticket: status, reply, Power Automate result and failure reason;
   - `mfa-failures-<date>.csv`: every failure, with its component and reason;
   - `mfa-network-errors-<date>.csv`: every network error, with host, port, destination and source IPs, code and HTTP status.

5. Add **Request → Response**: Status code `202`, Body `{"received": true}`.
   Put it **after** the email step. A 202 then means the email was sent. If the flow fails, the application retries up to 3 times, 30 minutes apart.

6. Save the flow, then copy the **HTTP URL** from the trigger.

### Optional: report the actual MFA reset result

The MFA reset itself runs in your existing approval flow, so the application can only tell that Power Automate **accepted** the request. The report counts this as "Power Automate triggered successfully". If the reset flow writes a final status (for example `Reset Completed` or `Reset Failed`) to the same Dataverse table, you can add it to the email:
- before the email step, add **Dataverse → List rows** on that table, filtered to the report date;
- count the rows by final status;
- add the counts to the email body under the generated HTML.

---

## 2. Configure the application server

Run everything in the folder pm2 runs from: `C:\Users\<service-account>\Desktop\whatsapp-api-latest`.

### 2.1 Store the flow URL in Windows Credential Manager

This is the same mechanism the Dataverse URL uses, so the URL is never stored in a file:

```powershell
node -e "require('keytar').setPassword('WhatsAppAPI','DAILY_REPORT_FLOW_URL', process.argv[1]).then(()=>console.log('saved'))" "PASTE-THE-HTTP-URL-HERE"
```

Alternatively, you can put `DAILY_REPORT_FLOW_URL=...` in `.env`. Credential Manager is preferred.

### 2.2 Optional shared key

```powershell
node -e "require('keytar').setPassword('WhatsAppAPI','DAILY_REPORT_SHARED_KEY', process.argv[1]).then(()=>console.log('saved'))" "SAME-VALUE-AS-THE-TRIGGER-CONDITION"
```

### 2.3 `.env` settings

```
DAILY_REPORT_ENABLED=true
# Optional (defaults shown)
DAILY_REPORT_CRON=0 7 * * *
DAILY_REPORT_CATCH_UP=true
# DAILY_REPORT_RECIPIENTS=m365team@yourdomain.com
```

| Setting | Meaning |
|---|---|
| `DAILY_REPORT_ENABLED` | `true` turns the scheduler on. Default `false`. |
| `DAILY_REPORT_CRON` | When to send, in server local time. The report always covers the **previous** day. |
| `DAILY_REPORT_CATCH_UP` | After a restart, send yesterday's report (about 2 minutes later) if it wasn't sent yet. |
| `DAILY_REPORT_RECIPIENTS` | Passed to the flow as `to`. The flow can use it or ignore it. |

### 2.4 Test before enabling

```powershell
# Preview (sends nothing): writes logs\<date>\daily-report.html; open it in a browser
npm run report:daily -- --date 2026-12-22

# Send one report to the flow (and to the M365 team)
npm run report:daily -- --date 2026-12-22 --send

# Send the same day again
npm run report:daily -- --date 2026-12-22 --send --force
```

Then restart the application with `pm2 restart whatsapp-api`. The startup log shows:
`DAILY REPORT: scheduled "0 7 * * *" (server local time), reports the previous day`

---

## 3. What the report contains

| Section | Source |
|---|---|
| 1. Application Health Summary | GREEN / AMBER / RED, with the reasons |
| 2. Total User Requests | tickets, unique users, Freshdesk calls, duplicates, sent, replies, completed, approved, rejected, expired, failed |
| 3. Successful MFA Reset Transactions | each successful step, plus the list of completed tickets |
| 4. Failed Transactions | counts per component, and every failure with its reason and current status |
| 5. Approved / Rejected / Expired | every ticket: reply, reply time, final status, Dataverse status history |
| 6. WhatsApp Delivery Status | sent, invalid or no-WhatsApp numbers, delivery failures, disconnects, authentication failures |
| 7. Dataverse Synchronization Status | status writes per status (succeeded / failed), endpoint latency and retries |
| 8. Power Automate Execution Status | accepted approved / rejected notifications, trigger failures |
| 9. Network and Connectivity Errors | every DNS, TCP, TLS, HTTPS or timeout error: time, host:port, IPs, code, HTTP status, message, attempt, related ticket |
| 10. Source and Destination IP Addresses | per endpoint: attempts, success %, p50/p95 latency, verified destination and source IPs, server interfaces |
| 11. Error Details and Recommended Investigation | generated from the errors found |

### IP addresses: how they are recorded

- **Destination IP (connected):** taken from the established TCP socket (`socket.remoteAddress`). This is the address actually used.
- **Destination IP (attempted, not connected):** the address returned by DNS that the application tried when no connection was established, for example a TCP timeout.
- **Source IP:** the server's local address on an established connection.
- If none of these was recorded, the report says **"not available"**. No address is ever assumed.

### Data protection

- Phone numbers are masked to the last 4 digits.
- No email addresses, tokens or trigger URLs appear in the report.
- CSV cells are protected against spreadsheet formula injection.

---

## 4. Files and where data comes from

| File | Role |
|---|---|
| `src/monitoring/events.js` | writes `logs\<date>\monitoring.log` (JSON lines; never throws) |
| `src/monitoring/requestRecorder.js` | passive middleware: final status of each `/api` request, caller timeouts, names of invalid fields on a 400 |
| `src/monitoring/logReader.js` | reads the existing `app` / `audit` / `error` / `network` / `monitoring` logs |
| `src/monitoring/reportBuilder.js` | builds transactions, failures, network section, health and recommendations |
| `src/monitoring/renderers.js` | Outlook-safe HTML and the CSV files |
| `src/monitoring/dailyReport.js` | generates, saves and sends to the flow; `daily-report.sent.json` marks a day as sent |
| `src/monitoring/scheduler.js` | daily schedule, catch-up after a restart, 3 retries |
| `scripts/daily-report.js` | manual preview and send (`npm run report:daily`) |

Hooks in existing files: each only records data, can't throw, and changes no behaviour.
- `src/app.js`: one line that mounts `requestRecorder`.
- `src/utils/dataverseSync.js`: `syncTransaction` records each status write and its result. The `operationId` is reused, so network errors can be linked to tickets.
- `src/server.js`: starts the scheduler (off unless enabled).

Monitoring starts on the day it's deployed. Reports for earlier days use the application logs only, so they have less request-level detail.
