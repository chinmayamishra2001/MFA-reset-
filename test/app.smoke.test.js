/**
 * Application smoke test (no WhatsApp, no Power Platform, no SMTP).
 *
 * Boots the real Express app and the real service / dataverseSync /
 * resilientHttp code with these stubs:
 *   - whatsapp-web.js -> fake client (records sent messages)
 *   - keytar          -> returns a local HTTPS URL as DATAVERSE_SYNC_URL
 *   - nodemailer      -> no SMTP connection
 * and a local HTTPS server (throwaway self-signed cert, trusted through
 * NODE_EXTRA_CA_CERTS - certificate validation stays ON).
 *
 * Requires openssl on PATH to create the throwaway certificate; skipped
 * otherwise.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync, execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = path.join(__dirname, "..");

if (process.env.SMOKE_CHILD !== "1") {
    test("application smoke test (Express app + MFA flow with stubbed WhatsApp / keytar / SMTP)", t => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wa-smoke-"));
        try {
            try {
                execFileSync("openssl", [
                    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                    "-subj", "/CN=localhost",
                    "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
                    "-keyout", path.join(tmp, "key.pem"),
                    "-out", path.join(tmp, "cert.pem")
                ], { stdio: "ignore" });
            } catch {
                t.skip("openssl not available - smoke test skipped");
                return;
            }

            // NODE_TEST_CONTEXT would make the child skip its tests
            const { NODE_TEST_CONTEXT, ...parentEnv } = process.env;
            const child = spawnSync(process.execPath, ["--test", "--test-reporter=spec", __filename], {
                cwd: tmp,
                env: {
                    ...parentEnv,
                    SMOKE_CHILD: "1",
                    SMOKE_TMP: tmp,
                    NODE_EXTRA_CA_CERTS: path.join(tmp, "cert.pem")
                },
                encoding: "utf8",
                timeout: 120000
            });
            const out = (child.stdout || "") + (child.stderr || "");
            if (child.status !== 0 || process.env.SMOKE_VERBOSE) console.log(out);
            assert.equal(child.status, 0, "smoke checks failed (see output above)");
            const passMatch = out.match(/ℹ pass (\d+)/);
            assert.ok(passMatch && Number(passMatch[1]) >= 14, "all smoke checks ran");
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
} else {
    runChild();
}

function runChild() {
    const https = require("https");
    const http = require("http");
    const tmp = process.env.SMOKE_TMP;

    /* ---------------- stubs ---------------- */
    const sent = [];
    class FakeClient {
        constructor() { this.handlers = {}; }
        on(evt, fn) { this.handlers[evt] = fn; }
        initialize() { return Promise.resolve(); }
        async getNumberId(phone) { return { _serialized: `${phone}@c.us` }; }
        async sendMessage(chatId, text) { sent.push({ chatId, text }); return { id: "msg" }; }
    }
    const stub = (name, exports) => {
        const file = require.resolve(name, { paths: [ROOT] });
        require.cache[file] = { id: file, filename: file, loaded: true, exports };
    };
    stub("whatsapp-web.js", { Client: FakeClient, LocalAuth: class {} });
    const mails = [];
    stub("nodemailer", { createTransport: () => ({ verify: cb => cb && cb(null, true), sendMail: async m => { mails.push(m); return {}; } }) });
    // Mailer resolves the SMTP host over IPv4 itself: answer locally.
    const dnsPromises = require("dns").promises;
    const realLookup = dnsPromises.lookup.bind(dnsPromises);
    dnsPromises.lookup = (host, opts) => host === "smtp-mail.outlook.com"
        ? Promise.resolve([{ address: "192.0.2.1", family: 4 }])
        : realLookup(host, opts);

    const secrets = {};
    stub("keytar", { getPassword: async (svc, name) => secrets[name] || null });

    /* ---------------- fake Power Automate (HTTPS) ---------------- */
    const calls = [];
    let failNextWriteWith503 = true;
    let failWrites = 0;        // > 0: next N writes get 503 (simulated outage)
    let failPendingList = false; // listPendingTicket gets 503
    const expiredTicket = {
        cr0f1_ticketid: "INC-EXPIRED",
        cr0f1_correlationid: "2348000000001@c.us",
        cr0f1_expiresat: new Date(Date.now() - 60000).toISOString(),
        cr0f1_phone: "2348000000001"
    };
    const activeTicket = {
        cr0f1_ticketid: "INC-ACTIVE",
        cr0f1_correlationid: "2348000000002@c.us",
        cr0f1_expiresat: new Date(Date.now() + 600000).toISOString(),
        cr0f1_phone: "2348000000002"
    };

    const server = https.createServer({
        key: fs.readFileSync(path.join(tmp, "key.pem")),
        cert: fs.readFileSync(path.join(tmp, "cert.pem"))
    }, (req, res) => {
        let body = "";
        req.on("data", c => (body += c));
        req.on("end", () => {
            const data = body ? JSON.parse(body) : {};
            calls.push({ path: req.url.split("?")[0], data, trackingId: req.headers["x-ms-client-tracking-id"] });
            res.setHeader("Content-Type", "application/json");
            if (data.listPendingTicket && failPendingList) {
                res.statusCode = 503;
                res.end("{}");
                return;
            }
            if (data.listPendingTicket) {
                res.end(JSON.stringify({ value: [expiredTicket, activeTicket] }));
                return;
            }
            if (failWrites > 0) {
                failWrites -= 1;
                res.statusCode = 503;
                res.end("{}");
                return;
            }
            if (failNextWriteWith503) {
                failNextWriteWith503 = false;
                res.statusCode = 503;
                res.end("{}");
                return;
            }
            calls[calls.length - 1].ok = true;
            res.end("{}");
        });
    });

    let app;
    let service;
    let base;
    let appServer;
    const outbox = require(path.join(ROOT, "src", "utils", "outbox.js"));
    // Background delivery: wait until the queue is empty.
    async function flush() {
        for (let i = 0; i < 200 && outbox.size() > 0; i++) {
            await outbox.drain();
            if (outbox.size() > 0) await new Promise(r => setTimeout(r, 20));
        }
        assert.equal(outbox.size(), 0, "outbox delivered");
    }

    test.before(async () => {
        await new Promise(r => server.listen(0, "127.0.0.1", r));
        const port = server.address().port;
        secrets.DATAVERSE_SYNC_URL = `https://localhost:${port}/sync?sig=TESTSIG`;
        secrets.API_KEY = "test-api-key";
        process.env.POWER_AUTOMATE_URL = `https://localhost:${port}/notify?sig=TESTSIG`;
        process.env.DATAVERSE_RETRY_BASE_DELAY_MS = "20";
        process.env.NODE_ENV = "test";
        process.env.OUTBOX_DIR = path.join(tmp, "data");
        process.env.OUTBOX_RETRY_MAX_MS = "30";

        app = require(path.join(ROOT, "src", "app.js"));
        service = require(path.join(ROOT, "src", "whatsapp", "service.js"));
        appServer = http.createServer(app);
        await new Promise(r => appServer.listen(0, "127.0.0.1", r));
        base = `http://127.0.0.1:${appServer.address().port}`;
    });

    test.after(async () => {
        await new Promise(r => appServer.close(r));
        await new Promise(r => server.close(r));
    });

    test("Express app starts: GET / and GET /api/health", async () => {
        const root = await fetch(`${base}/`);
        assert.equal(root.status, 200);
        assert.equal((await root.json()).application, "WhatsApp API");
        const health = await fetch(`${base}/api/health`);
        assert.equal(health.status, 200);
    });

    test("Freshservice-facing endpoint still enforces API key", async () => {
        const r = await fetch(`${base}/api/send-confirmation`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
        assert.equal(r.status, 401);
    });

    test("processPendingTickets expires only the expired ticket, exactly once (after 503 retry)", async () => {
        calls.length = 0;
        await service.processPendingTickets();
        const writes = calls.filter(c => c.path === "/sync" && !c.data.listPendingTicket);
        assert.equal(writes.length, 2, "one 503 + one accepted retry");
        assert.deepEqual(writes[1].data, { ticketId: "INC-EXPIRED", status: "Expired", isVerified: false });
        assert.equal(writes[0].trackingId, writes[1].trackingId, "same tracking id across retries");
    });

    test("sendConfirmation: Pending sync -> WhatsApp message -> 'WhatsApp Sent' sync", async () => {
        calls.length = 0;
        sent.length = 0;
        // fake client is not 'ready' (no ready event) -> mark ready via handler
        require(path.join(ROOT, "src", "whatsapp", "client.js")).client.handlers.ready();
        await service.sendConfirmation("+234 800 000 0003", "INC-NEW", "Test User", "user@example.com");
        await flush();
        const statuses = calls.map(c => c.data.status);
        assert.deepEqual(statuses, ["Pending", "WhatsApp Sent"]);
        assert.equal(calls[0].data.correlationId, "2348000000003@c.us");
        assert.equal(sent.length, 1);
        assert.match(sent[0].text, /INC-NEW/);
    });

    test("handleConfirm: Approved + PAC Running sync and Power Automate notification", async () => {
        calls.length = 0;
        sent.length = 0;
        await service.handleConfirm(
            { ticketId: "INC-ACTIVE", userName: "U", emailId: "u@example.com", phone: "2348000000002", expiresAt: activeTicket.cr0f1_expiresat },
            { from: "2348000000002@c.us", body: "1" }
        );
        await flush();
        assert.deepEqual(calls.map(c => `${c.path}:${c.data.status || c.data.confirmation}`), [
            "/sync:Approved",
            "/sync:PAC Running",
            "/notify:Approved"
        ]);
        assert.match(sent[0].text, /approval has been recorded/);
    });

    test("local number without country code: no WhatsApp, no email, reason returned", async () => {
        calls.length = 0;
        sent.length = 0;
        const r1 = await service.sendConfirmation("8000000102", "INC-NOCC", "Test User", "nocc@example.com");
        const r2 = await service.sendConfirmation("8000000102", "INC-NOCC", "Test User", "nocc@example.com");
        await new Promise(r => setTimeout(r, 50));
        assert.deepEqual(r1, { delivery: "none", reason: "no_country_code" });
        assert.equal(r2.delivery, "none");
        assert.equal(sent.length, 0, "no WhatsApp message");
        assert.equal(calls.length, 0, "no Dataverse write");
        assert.equal(mails.length, 0, "no email sent");
    });

    test("duplicate Freshdesk call for the same ticket sends only one WhatsApp message", async () => {
        calls.length = 0;
        sent.length = 0;
        const [a, b] = await Promise.all([
            service.sendConfirmation("2348000000009", "INC-DUP", "Dup User", "dup@example.com"),
            new Promise(r => setTimeout(r, 5)).then(() =>
                service.sendConfirmation("2348000000009", "INC-DUP", "Dup User", "dup@example.com"))
        ]);
        const c = await service.sendConfirmation("+234 800 000 0009", "INC-DUP", "Dup User", "dup@example.com");
        await flush();
        assert.equal(sent.length, 1, "one WhatsApp message");
        assert.deepEqual(calls.map(x => x.data.status), ["Pending", "WhatsApp Sent"]);
        assert.equal(a.delivery, "whatsapp");
        assert.equal(b.duplicate, true);
        assert.equal(c.duplicate, true);
    });

    test("countryCode in the request completes the number", async () => {
        sent.length = 0;
        const r = await service.sendConfirmation("08000000102", "INC-CC", "Test User", "cc@example.com", "234");
        assert.equal(r.delivery, "whatsapp");
        assert.equal(sent[0].chatId, "2348000000102@c.us");
    });

    test("Power Platform outage: WhatsApp still sent at once, Dataverse writes delivered in order later", async () => {
        await flush();
        calls.length = 0;
        sent.length = 0;
        failWrites = 12; // more than one write's own retries (5 attempts)
        const r = await service.sendConfirmation("2348000000011", "INC-OUTAGE", "Out User", "out@example.com");
        assert.equal(r.delivery, "whatsapp");
        assert.equal(sent.length, 1, "message sent without waiting for Dataverse");
        await flush();
        const mine = calls.filter(c => c.data.ticketId === "INC-OUTAGE");
        assert.ok(mine.length > 2, "writes were refused during the outage");
        assert.deepEqual(mine.filter(c => c.ok).map(c => c.data.status), ["Pending", "WhatsApp Sent"], "each delivered once, in order");
        const firstSent = mine.findIndex(c => c.data.status === "WhatsApp Sent");
        assert.ok(mine.slice(0, firstSent).some(c => c.ok && c.data.status === "Pending"), "'WhatsApp Sent' only after 'Pending' was accepted");
        assert.equal(failWrites, 0);
    });

    test("reply matched locally while Dataverse is unreachable; a second reply does not approve twice", async () => {
        await flush();
        const clientMod = require(path.join(ROOT, "src", "whatsapp", "client.js"));
        await service.sendConfirmation("2348000000012", "INC-LOCAL", "Local User", "local@example.com");
        await flush();
        calls.length = 0;
        sent.length = 0;
        failPendingList = true;
        try {
            await clientMod.client.handlers.message({ from: "2348000000012@c.us", body: "1", fromMe: false });
            await flush();
            await clientMod.client.handlers.message({ from: "2348000000012@c.us", body: "1", fromMe: false });
            await flush();
        } finally {
            failPendingList = false;
        }
        assert.equal(calls.filter(c => c.data.listPendingTicket).length, 0, "Dataverse not read");
        assert.deepEqual(calls.map(c => `${c.path}:${c.data.status || c.data.confirmation}`), [
            "/sync:Approved",
            "/sync:PAC Running",
            "/notify:Approved"
        ]);
        assert.equal(sent.length, 1, "one reply message");
        assert.match(sent[0].text, /approval has been recorded/);
    });

    test("expired local confirmation: reply gets the expiry message, Expired is queued", async () => {
        const store = require(path.join(ROOT, "src", "utils", "pendingStore.js"));
        const clientMod = require(path.join(ROOT, "src", "whatsapp", "client.js"));
        store.add({ ticketId: "INC-OLD", chatId: "2348000000013@c.us", userName: "O", emailId: "o@example.com", phone: "2348000000013", expiresAt: new Date(Date.now() - 1000).toISOString() });
        calls.length = 0;
        sent.length = 0;
        await clientMod.client.handlers.message({ from: "2348000000013@c.us", body: "1", fromMe: false });
        await flush();
        assert.deepEqual(calls.map(c => c.data.status), ["Expired"]);
        assert.match(sent[0].text, /has expired/);
    });

    test("OUTBOX_ENABLED=false: previous behaviour (Dataverse first, inside the call)", async () => {
        await flush();
        process.env.OUTBOX_ENABLED = "false";
        try {
            calls.length = 0;
            sent.length = 0;
            await service.sendConfirmation("2348000000014", "INC-SYNC", "Sync User", "sync@example.com");
            assert.deepEqual(calls.map(c => c.data.status), ["Pending", "WhatsApp Sent"], "done before returning");
            assert.equal(outbox.size(), 0);
        } finally {
            delete process.env.OUTBOX_ENABLED;
        }
    });

    test("handleConfirm sends no email", async () => {
        assert.equal(mails.length, 0);
    });

    test("network.log is written and contains no signature", async () => {
        const dir = path.join(process.cwd(), "logs");
        const day = fs.readdirSync(dir).find(d => fs.existsSync(path.join(dir, d, "network.log")));
        assert.ok(day, "network.log created");
        const content = fs.readFileSync(path.join(dir, day, "network.log"), "utf8");
        assert.ok(content.includes("\"operation\":\"DATAVERSE SYNC\""));
        assert.ok(!content.includes("TESTSIG"));
        const mon = fs.readFileSync(path.join(dir, day, "monitoring.log"), "utf8");
        assert.ok(mon.includes("\"type\":\"dataverse_sync\""), "Dataverse status writes recorded");
        assert.ok(/"type":"http_request".*"path":"\/api\/send-confirmation".*"statusCode":401/.test(mon), "API request recorded");
        assert.ok(!mon.includes("TESTSIG"));
        const errLog = path.join(dir, day, "error.log");
        if (fs.existsSync(errLog)) assert.ok(!fs.readFileSync(errLog, "utf8").includes("TESTSIG"));
    });
}
