# Project Overview

**Project:** WhatsApp MFA Confirmation API
**Author:** Chinmaya Mishra

## 1. Purpose

Resetting a user's multi-factor authentication (MFA) gives whoever asked for it control of the account. Before the reset is carried out, this service asks the account owner to confirm the request on their registered WhatsApp number.

## 2. Business problem

| Problem | How the service solves it |
|---|---|
| Anyone who knows a user's details can raise an MFA reset ticket | Only the person holding the registered phone can approve it |
| Agents spend time calling users to verify them | Confirmation is automatic and takes seconds |
| No reliable record of who approved a reset | Every request, reply and status change is stored in Dataverse and in daily logs |
| An unstable network made the Freshservice call time out | Status updates are queued and delivered in the background |

## 3. Users and systems

| Actor | Role |
|---|---|
| End user | Receives the WhatsApp message and replies 1 (confirm) or 2 (cancel) |
| Helpdesk / Freshservice | Raises the ticket; its workflow calls the API |
| Power Automate | Stores statuses in Dataverse; performs the MFA reset on approval; emails the daily report |
| IT operations | Runs the service, reads the daily report |

## 4. Business requirements

- BR-1: An MFA reset must be approved by the owner of the registered mobile number.
- BR-2: A request that is not answered within its time limit must not be approved.
- BR-3: Each request must have a traceable status: Pending, WhatsApp Sent, Approved, Rejected or Expired.
- BR-4: Freshservice must get a quick answer, even when Power Platform cannot be reached.
- BR-5: Operations must receive a daily summary of activity and failures.

## 5. Functional requirements (implemented)

| ID | Requirement | Where |
|---|---|---|
| FR-1 | Issue a 10-minute JWT for a valid API key | `src/routes/auth.routes.js` |
| FR-2 | Accept a confirmation request `{ticketId, phone, userName, emailId, countryCode?}` | `src/routes/whatsapp.routes.js` |
| FR-3 | Validate all fields and reject invalid ones with HTTP 400 | `src/middleware/validateConfirmation.js` |
| FR-4 | Normalise the phone number; never guess a missing country code | `src/utils/phone.js` |
| FR-5 | Check that the number has WhatsApp, then send the confirmation message | `src/whatsapp/service.js` |
| FR-6 | Ignore a duplicate call for the same ticket and phone (default 2 minutes) | `src/whatsapp/service.js` |
| FR-7 | Handle replies "1"/"confirm" and "2"/"cancel"; prompt again for anything else | `src/whatsapp/handlers.js` |
| FR-8 | Expire a request after 5 minutes | `src/whatsapp/service.js` |
| FR-9 | Write each status to Dataverse through a Power Automate HTTP trigger | `src/utils/dataverseSync.js` |
| FR-10 | Notify the MFA reset flow of the approve or reject decision | `src/whatsapp/service.js` |
| FR-11 | Queue status writes and notifications, and deliver them in order per ticket | `src/utils/outbox.js` |
| FR-12 | On start-up, reload pending tickets and expire overdue ones | `processPendingTickets()` in `service.js` |
| FR-13 | Record each API request and build a daily report (HTML, JSON, CSV) | `src/monitoring/` |
| FR-14 | Send the daily report through a Power Automate flow on a schedule | `src/monitoring/scheduler.js` |
| FR-15 | Diagnose connectivity to Power Platform | `scripts/network-diagnostics.js` |

## 6. Non-functional requirements

| Area | Implementation |
|---|---|
| Security | HTTPS only; API key plus JWT; secrets in Windows Credential Manager; input validation; rate limits; signed URLs redacted from logs |
| Reliability | Retries with backoff and a time budget; no retry when a write may already have been processed; outbox survives restarts |
| Performance | Freshservice gets its answer as soon as WhatsApp accepts the message; Dataverse writes happen in the background |
| Auditability | Daily log folders (application, network, monitoring); Dataverse status history; tracking ID per operation |
| Privacy | Phone numbers masked in most log lines; logs and queue files kept on the server only |
| Maintainability | Settings in `.env`; automated tests (`npm test`) |

## 7. Scope limits

- One running instance per WhatsApp account (state is held in memory and in local files).
- Windows only (Credential Manager, visible Chromium window).
- Uses WhatsApp Web through the unofficial whatsapp-web.js library, not the WhatsApp Business API.
- The service does not reset MFA itself. The Power Automate flow does.
