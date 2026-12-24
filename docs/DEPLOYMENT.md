# Deployment

## 1. Production layout

| Item | Location |
|---|---|
| Application folder (pm2 working directory) | e.g. `C:\Users\<service-account>\Desktop\whatsapp-api-latest` |
| Configuration | `<app>\.env` |
| Secrets | Windows Credential Manager, service `WhatsAppAPI`, for the account that runs pm2 |
| Certificate | `<app>\certs\server.pfx` |
| WhatsApp session | `<app>\.wwebjs_auth\` |
| Queue and open requests | `<app>\data\outbox.json`, `<app>\data\pending.json` |
| Logs | `<app>\logs\<YYYY-MM-DD>\` |

All relative paths (`logs`, `data`, `.wwebjs_auth`) are resolved from the **working directory**. Always start pm2 and the npm scripts from the application folder.

## 2. First deployment

1. Install as described in [INSTALLATION.md](INSTALLATION.md).
2. Start under pm2 from the application folder:
   ```powershell
   cd <app>
   pm2 start src/server.js --name whatsapp-api --node-args="--use-system-ca"
   pm2 save
   ```
3. Link WhatsApp (scan the QR code in the Chromium window) and wait for `WhatsApp Client Ready`.
4. Allow inbound TCP 8443 from the Freshservice orchestration server in the Windows firewall.
5. In the Freshservice workflow, configure:
   - Web request 1: `POST https://<server>:8443/api/auth/token` with header `x-api-key`.
   - Web request 2: `POST https://<server>:8443/api/send-confirmation` with `x-api-key`, `Authorization: Bearer <token>` and the JSON body shown in [API_DOCUMENTATION.md](API_DOCUMENTATION.md).
   - Add a condition before both: an MFA-reset ticket **and** Mobile No is not empty. The trigger should be "ticket is raised" only, so that other tickets do not use up the daily limit.

`src/ecosystem.config.js` refers to `./server.js`. It only works when pm2 is started from `src/`, which would put the logs in `src/logs`. The command above is the one in use.

## 3. Updating

1. Back up the files you will replace:
   ```powershell
   $b = "<app>\backups\$(Get-Date -Format yyyy-MM-dd)-<change>"
   New-Item -ItemType Directory -Force $b
   Copy-Item <app>\src\whatsapp\service.js $b
   ```
2. Copy in the new files (or `git pull`).
3. Check the syntax: `node --check <file>`.
4. If `package.json` changed: `npm install`.
5. Restart: `pm2 restart whatsapp-api`. Add `--update-env` if `.env` changed.
6. Check: `pm2 logs whatsapp-api --lines 50` shows `HTTPS server running` and `WhatsApp Client Ready`.

A restart resets the in-memory rate limits. Requests in the outbox and open confirmations are kept on disk.

## 4. Rollback

Copy the files back from the backup folder, then run `pm2 restart whatsapp-api`. To turn off the background queue without a code change, set `OUTBOX_ENABLED=false` in `.env` and run `pm2 restart whatsapp-api --update-env`.

## 5. Operations

| Task | Command |
|---|---|
| Status | `pm2 list` |
| Live log | `pm2 logs whatsapp-api` |
| Restart | `pm2 restart whatsapp-api` |
| Stop | `pm2 stop whatsapp-api` |
| Queued jobs | `Get-Content <app>\data\outbox.json` (`[]` means everything was delivered) |
| Network check | `npm run network:diagnostics -- --attempts 30 --interval 10000` |
| Daily report by hand | `npm run report:daily -- --date YYYY-MM-DD --send` (from the application folder) |
| Rotate the API key | `node src/setup-secrets.js API_KEY`, then update both Freshservice web-request nodes. Takes effect at once, without a restart. |

## 6. Daily report

Turned on with `DAILY_REPORT_ENABLED=true`. `DAILY_REPORT_CRON` uses server local time (default `0 7 * * *`). Each run reports the previous day once (marker `daily-report.sent.json`). A day missed during downtime is caught up 2 minutes after the next start. Set-up: [DAILY_REPORT_POWER_AUTOMATE.md](DAILY_REPORT_POWER_AUTOMATE.md).

## 7. Requirements and limits

- **One instance per WhatsApp account.** Do not run two copies against the same `.wwebjs_auth`.
- The server needs a logged-in desktop session (Chromium is not headless).
- There is no CI/CD pipeline. Deployment is manual.
