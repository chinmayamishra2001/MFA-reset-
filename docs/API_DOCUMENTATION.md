# API Documentation

Base URL: `https://<server>:8443`. HTTPS only. JSON request and response bodies, 10 kB maximum.

| Method | Path | Authentication |
|---|---|---|
| GET | `/` | none |
| GET | `/api/health` | none |
| POST | `/api/auth/token` | `x-api-key` |
| POST | `/api/send-confirmation` | `x-api-key` and `Authorization: Bearer <token>` |

## Rate limits

| Scope | Limit | Response when exceeded |
|---|---|---|
| All requests, per IP | 30 per minute | `429 {"success":false,"message":"Too many requests. Please try again later."}` |
| `/api/send-confirmation`, per IP | 100 per 24 hours | `429 {"success":false,"message":"Daily request quota exceeded"}` |

The counters are kept in memory: they reset when the service restarts. Requests that are rejected still count. Standard `RateLimit-*` response headers are returned.

---

## GET /

```json
{ "success": true, "application": "WhatsApp API", "version": "1.0.0" }
```

## GET /api/health

```json
{ "status": "ok" }
```

This shows that the HTTP server is up. It does **not** check whether WhatsApp is ready.

---

## POST /api/auth/token

Issues an access token valid for 10 minutes.

**Headers**

| Header | Value |
|---|---|
| `x-api-key` | the API key (Credential Manager `API_KEY`) |

**Body:** none (`{}`).

**200**
```json
{ "success": true, "token": "<jwt>", "expiresIn": "10m" }
```

The token is a JWT signed with HS256: issuer `whatsapp-api`, audience `freshservice`.

**Errors**

| Status | Body `message` |
|---|---|
| 401 | `API Key missing` / `Invalid API Key` |
| 500 | `Unable to generate token` |

---

## POST /api/send-confirmation

Sends the WhatsApp confirmation message for an MFA reset ticket.

**Headers**

| Header | Value |
|---|---|
| `x-api-key` | the API key |
| `Authorization` | `Bearer <token from /api/auth/token>` |
| `Content-Type` | `application/json` |

**Body**

| Field | Required | Rule |
|---|---|---|
| `ticketId` | yes | string of digits, 4 to 10 characters |
| `phone` | yes | 6 to 16 digits, optionally starting with `+`; spaces, dashes, dots and brackets are removed |
| `userName` | yes | letters, numbers, spaces and periods, 1 to 50 characters |
| `emailId` | yes | valid email address |
| `countryCode` | no | 1 to 4 digits, optionally starting with `+`; used when `phone` has no country code |

Example (Freshservice placeholders):
```json
{
  "ticketId": "{{ticket.id_numeric}}",
  "phone": "{{ticket.mobile_no}}",
  "userName": "{{ticket.actual_requester.name}}",
  "emailId": "{{ticket.actual_requester.email}}"
}
```

### Phone number rules

WhatsApp needs the full international number. A local number is **never guessed**, because the message could reach a stranger who would then approve the reset.

| Input | Result |
|---|---|
| `+234 803 123 4567` | `2348031234567` |
| `00919876543210` | `919876543210` |
| `919876543210` (11 to 15 digits, no leading 0) | used as is |
| `08031234567` or a number of 10 digits or fewer | `countryCode`, else `.env DEFAULT_COUNTRY_CODE`, is added (leading 0 dropped); if neither is set, nothing is sent |

### Responses

`success` is `true` whenever the request was processed, even if no message could be sent. Check `delivery`.

| Case | Status | Body |
|---|---|---|
| Message sent | 200 | `{"success":true,"delivery":"whatsapp"}` |
| Duplicate call (same ticket and phone within `CONFIRMATION_DEDUPE_MS`, default 2 minutes) | 200 | the first call's result with `"duplicate":true`; nothing new is sent |
| No country code | 200 | `{"success":true,"delivery":"none","reason":"no_country_code"}` |
| Number not on WhatsApp | 200 | `{"success":true,"delivery":"none","reason":"whatsapp_not_found"}` |
| Invalid field(s) | 400 | `{"success":false,"errors":[{"path":"phone","msg":"...", ...}]}` |
| Missing or invalid API key or token | 401 | `API Key missing`, `Invalid API Key`, `Authorization token missing`, `Invalid authorization format` or `Invalid or expired token` |
| Rate limit | 429 | see above |
| WhatsApp not ready (for example just after a restart) or another error | 500 | `{"success":false,"error":"Internal Server Error"}` |

### What happens next

1. The user receives: *Confirmation Required, Ticket ID, reply 1 (Confirm) or 2 (Cancel)*.
2. Dataverse is updated in the background: `Pending`, then `WhatsApp Sent`.
3. Reply **1** or **confirm**: status `Approved`, and the MFA reset flow receives `confirmation: "Approved"`.
4. Reply **2** or **cancel**: status `Rejected`, and the flow receives `confirmation: "Rejected"`.
5. No reply within **5 minutes**: status `Expired`.

### Outgoing call to the MFA reset flow

`POST POWER_AUTOMATE_URL`:
```json
{ "ticketId": "...", "userName": "...", "emailId": "...", "phone": "...", "confirmation": "Approved" }
```

---

## Other errors

| Status | Body |
|---|---|
| 404 | `{"success":false,"message":"Route not found"}` |
| 500 | `{"success":false,"message":"Internal Server Error"}` when `NODE_ENV=production`, otherwise the error message |
| CORS | A browser request from an origin not in `CORS_ORIGINS` is refused. Server-to-server calls (no `Origin` header) are allowed. |
