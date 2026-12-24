# Installation

## 1. Requirements

| Item | Version / note |
|---|---|
| Windows | Windows Server or Windows 10/11, with a logged-in desktop session |
| Node.js | 24 or later (`node -v`) |
| npm | included with Node.js |
| pm2 | for production: `npm install -g pm2` |
| Build tools | only if `keytar` has to be compiled: Visual Studio Build Tools with C++ |
| Certificate | TLS certificate with private key, as `.pfx` |
| WhatsApp | a phone with the WhatsApp account that will send the messages |
| Network | outbound HTTPS 443 to `web.whatsapp.com` and `*.environment.api.powerplatform.com`; inbound 8443 from Freshservice |

## 2. Get the code

```powershell
git clone <repository-url>
cd whatsapp-api-latest
npm install
```

`npm install` downloads Chromium for Puppeteer (a few hundred MB).

## 3. Configure `.env`

```powershell
Copy-Item .env.example .env
notepad .env
```

These settings are required:

| Setting | Meaning |
|---|---|
| `PORT` | HTTPS port, normally `8443` |
| `NODE_ENV` | `production` (hides error details from callers) |
| `SSL_PFX_PASSWORD` | password of `certs/server.pfx` |
| `POWER_AUTOMATE_URL` | HTTP trigger URL of the MFA reset flow |

Every other setting has a default. They are listed and explained in [.env.example](../.env.example).

## 4. Store the secrets in Windows Credential Manager

Run each command from the application folder and paste the value when asked:

```powershell
node src/setup-secrets.js API_KEY              # key that Freshservice sends as x-api-key
node src/setup-secrets.js JWT_SECRET           # long random value used to sign tokens
node src/setup-secrets.js DATAVERSE_SYNC_URL   # HTTP trigger URL of the Dataverse sync flow
```

To generate a strong random value:
```powershell
node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"
```

The secrets belong to the Windows user who stores them. Run the service as that same user.

## 5. Install the certificate

```powershell
New-Item -ItemType Directory -Force certs
Copy-Item <path>\server.pfx certs\server.pfx
```

## 6. First start and WhatsApp link

```powershell
npm start
```

1. A Chromium window opens with WhatsApp Web.
2. On the phone, open **WhatsApp → Linked devices → Link a device** and scan the QR code.
3. Wait for `WhatsApp Client Ready` in the console.

The session is saved in `.wwebjs_auth/`, so later starts need no QR code.

## 7. Check it works

```powershell
npm test
```

```powershell
node --use-system-ca -e "fetch('https://localhost:8443/api/health').then(r=>r.text()).then(console.log)"
```

If the certificate is not trusted for `localhost`, test from a machine that trusts it, or with the server's DNS name.

## 8. Optional: daily report

See [DAILY_REPORT_POWER_AUTOMATE.md](DAILY_REPORT_POWER_AUTOMATE.md). In short: create the flow, run `node src/setup-secrets.js DAILY_REPORT_FLOW_URL`, then set `DAILY_REPORT_ENABLED=true` in `.env`.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `ENOENT ... certs\server.pfx` | certificate missing |
| `mac verify failure` | wrong `SSL_PFX_PASSWORD` |
| `401 Invalid API Key` | the key in Freshservice is not the one in Credential Manager |
| `500` right after start | WhatsApp is not ready yet; wait for `WhatsApp Client Ready` |
| QR code shown again | session logged out from the phone; scan again |
| `ETIMEDOUT` / `ECONNECT_TIMEOUT` to Power Platform | network; run `npm run network:diagnostics` |
