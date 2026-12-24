const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mfa-monitoring-"));
process.env.MONITORING_LOG_ROOT = tmp;

const { buildReport } = require("../src/monitoring/reportBuilder");
const { generate, send, buildPayload } = require("../src/monitoring/dailyReport");
const { csvCell, esc } = require("../src/monitoring/renderers");
const { parseBlocks } = require("../src/monitoring/logReader");

const DATE = "2026-12-21";
const SEP = "=====================================================================";

/* Same text format as src/utils/logger.js */
function block(time, level, title, fields = {}) {
    let t = `${SEP}\nDate       : ${DATE} ${time}\nLevel      : ${level}\nTitle      : ${title}\n\n`;
    for (const [k, v] of Object.entries(fields)) t += `${k.padEnd(12)}: ${v}\n`;
    return t + `\n${SEP}\n\n`;
}
function iso(time) {
    const [h, m, s] = time.split(":").map(Number);
    return new Date(2026, 11, 21, h, m, s).toISOString();
}
const jl = rows => rows.map(r => JSON.stringify(r)).join("\n") + "\n";

function writeFixture(root) {
    const dir = path.join(root, DATE);
    fs.mkdirSync(dir, { recursive: true });

    fs.writeFileSync(path.join(dir, "app.log"), [
        block("11:57:46", "INFO", "WhatsApp Number Found", { TicketID: "439027", Phone: "2348000000101", ChatID: "155662986297559@lid" }),
        block("11:58:54", "INFO", "Sending Confirmation Request", { TicketID: "439027", Phone: "2348000000101" }),
        block("19:27:46", "INFO", "WhatsApp Number Found", { TicketID: "439355", Phone: "2348000000102" }),
        block("19:27:53", "INFO", "Sending Confirmation Request", { TicketID: "439355", Phone: "2348000000102" }),
        block("19:27:51", "INFO", "Duplicate Confirmation Request Ignored", { TicketID: "439355", Phone: "••••0102" }),
        block("20:00:00", "INFO", "WhatsApp Number Found", { TicketID: "500001", Phone: "919876543210" }),
        block("20:00:01", "INFO", "Sending Confirmation Request", { TicketID: "500001", Phone: "919876543210" }),
        block("21:00:00", "INFO", "WhatsApp Number Found", { TicketID: "500002", Phone: "2348031234567" }),
        block("21:00:01", "INFO", "Sending Confirmation Request", { TicketID: "500002", Phone: "2348031234567" })
    ].join(""));

    fs.writeFileSync(path.join(dir, "audit.log"), [
        block("11:59:07", "AUDIT", "MFA Reply Received", { TicketID: "439027", Phone: "2348000000101", Reply: "2" }),
        block("11:59:11", "SUCCESS", "Power Automate Notified", { TicketID: "439027", Confirmation: "Rejected" }),
        block("11:59:11", "WARNING", "MFA REJECTED", { TicketID: "439027", User: "Chinmaya Mishra", Phone: "2348000000101", Reply: "2" }),
        block("19:34:55", "WARNING", "MFA Reply After Expiry", { TicketID: "439355" }),
        block("20:01:00", "AUDIT", "MFA Reply Received", { TicketID: "500001", Phone: "919876543210", Reply: "1" }),
        block("20:01:02", "SUCCESS", "Power Automate Notified", { TicketID: "500001", Confirmation: "Approved" }),
        block("20:01:02", "SUCCESS", "MFA APPROVED", { TicketID: "500001", User: "<script>x</script>", Phone: "919876543210", Reply: "1" }),
        block("21:01:00", "AUDIT", "MFA Reply Received", { TicketID: "500002", Phone: "2348031234567", Reply: "1" }),
        block("22:00:00", "WARNING", "Phone Number Without Country Code", { TicketID: "500003", Phone: "••••0102" }),
        block("22:10:00", "WARNING", "WhatsApp Disconnected", { Reason: "NAVIGATION" })
    ].join(""));

    fs.writeFileSync(path.join(dir, "error.log"), [
        block("21:01:05", "ERROR", "Power Automate Notification Failed", { TicketID: "500002", Error: "POWER AUTOMATE NOTIFY failed after 5 attempt(s)", Code: "ECONNECT_TIMEOUT", Phase: "tcp" })
    ].join(""));

    fs.writeFileSync(path.join(dir, "monitoring.log"), jl([
        { timestamp: iso("11:58:45"), type: "http_request", method: "POST", path: "/api/send-confirmation", statusCode: null, aborted: true, durationMs: 60000, ticketId: "439027" },
        { timestamp: iso("11:58:54"), type: "dataverse_sync", ticketId: "439027", status: "Pending", outcome: "success", httpStatus: 200, operationId: "op-439027-pending" },
        { timestamp: iso("11:58:55"), type: "dataverse_sync", ticketId: "439027", status: "WhatsApp Sent", outcome: "success", httpStatus: 202, operationId: "op-2" },
        { timestamp: iso("11:59:10"), type: "dataverse_sync", ticketId: "439027", status: "Rejected", outcome: "success", httpStatus: 202, operationId: "op-3" },
        { timestamp: iso("19:27:56"), type: "http_request", method: "POST", path: "/api/send-confirmation", statusCode: 200, aborted: false, ticketId: "439355" },
        { timestamp: iso("19:27:57"), type: "http_request", method: "POST", path: "/api/send-confirmation", statusCode: 200, aborted: false, ticketId: "439355" },
        { timestamp: iso("19:27:53"), type: "dataverse_sync", ticketId: "439355", status: "Pending", outcome: "success", httpStatus: 200 },
        { timestamp: iso("19:27:56"), type: "dataverse_sync", ticketId: "439355", status: "WhatsApp Sent", outcome: "success", httpStatus: 202 },
        { timestamp: iso("19:34:55"), type: "dataverse_sync", ticketId: "439355", status: "Expired", outcome: "success", httpStatus: 202 },
        { timestamp: iso("20:00:02"), type: "http_request", method: "POST", path: "/api/send-confirmation", statusCode: 200, ticketId: "500001" },
        { timestamp: iso("20:00:02"), type: "dataverse_sync", ticketId: "500001", status: "WhatsApp Sent", outcome: "success" },
        { timestamp: iso("20:01:01"), type: "dataverse_sync", ticketId: "500001", status: "Approved", outcome: "success" },
        { timestamp: iso("21:00:02"), type: "http_request", method: "POST", path: "/api/send-confirmation", statusCode: 200, ticketId: "500002" },
        { timestamp: iso("21:00:02"), type: "dataverse_sync", ticketId: "500002", status: "WhatsApp Sent", outcome: "success" },
        { timestamp: iso("21:01:01"), type: "dataverse_sync", ticketId: "500002", status: "Approved", outcome: "success" },
        { timestamp: iso("22:00:00"), type: "http_request", method: "POST", path: "/api/send-confirmation", statusCode: 200, ticketId: "500003" },
        { timestamp: iso("23:00:00"), type: "http_request", method: "POST", path: "/api/send-confirmation", statusCode: 400, invalidFields: ["phone", "userName"] },
        { timestamp: iso("23:00:01"), type: "http_request", method: "POST", path: "/api/auth/token", statusCode: 200 }
    ]));

    const host = "example-env.environment.api.powerplatform.com";
    fs.writeFileSync(path.join(dir, "network.log"), jl([1, 2, 3].map(n => ({
        timestamp: iso(`11:58:${String(n * 10).padStart(2, "0")}`), event: "http_request", operation: "DATAVERSE SYNC",
        operationId: "op-439027-pending", host, port: 443, attempt: n, maxAttempts: 5, outcome: "retrying",
        phase: "tcp", errorCode: "ECONNECT_TIMEOUT", errorMessage: "Connect timeout after 15000ms during tcp phase",
        durationMs: 15005, remoteAddress: null, localAddress: null, resolvedAddress: "203.0.113.10", status: null
    })).concat([
        { timestamp: iso("11:58:54"), event: "http_request", operation: "DATAVERSE SYNC", operationId: "op-439027-pending", host, port: 443, attempt: 4, maxAttempts: 5, outcome: "success", status: 200, durationMs: 15623, remoteAddress: "203.0.113.10", localAddress: "10.0.0.10" },
        { timestamp: iso("11:59:11"), event: "http_request", operation: "POWER AUTOMATE NOTIFY", host, port: 443, attempt: 1, maxAttempts: 5, outcome: "success", status: 202, durationMs: 342, remoteAddress: "203.0.113.10", localAddress: "10.0.0.10" },
        { timestamp: iso("21:01:05"), event: "http_request", operation: "POWER AUTOMATE NOTIFY", host, port: 443, attempt: 5, maxAttempts: 5, outcome: "failed", stopReason: "max-retries-exhausted", phase: "tcp", errorCode: "ECONNECT_TIMEOUT", errorMessage: "Connect timeout", remoteAddress: null, localAddress: null, resolvedAddress: null, dualStackAttempts: [{ address: "203.0.113.10", family: 4 }] },
        { timestamp: iso("21:30:00"), event: "keep_warm", operation: "KEEP-WARM", host, port: 443, outcome: "failed", phase: "tcp", errorCode: "ECONNRESET", errorMessage: "socket hang up", remoteAddress: null, localAddress: null }
    ])));
}

writeFixture(tmp);

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("log block parser reads the logger's text format", () => {
    const blocks = parseBlocks(block("10:00:00", "INFO", "Hello", { TicketID: "1", Message: "a: b" }));
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].title, "Hello");
    assert.equal(blocks[0].fields.Message, "a: b");
    assert.equal(blocks[0].time.getHours(), 10);
});

test("summary counts per outcome", () => {
    const r = buildReport({ date: DATE, logsDir: tmp });
    const s = r.summary;
    assert.equal(s.rejected, 1);
    assert.equal(s.approved, 2);
    assert.equal(s.completed, 1, "approved AND Power Automate accepted");
    assert.equal(s.expired, 1);
    assert.equal(s.duplicateCalls, 1);
    assert.equal(s.whatsappSent, 4);
    assert.equal(s.failed, 3, "PA failure + no country code + untracked 400");
    assert.equal(r.successFlow.powerAutomateTriggered, 2);
    assert.equal(r.successFlow.mfaResetCompleted, null, "not invented");
});

test("transaction statuses and reasons", () => {
    const r = buildReport({ date: DATE, logsDir: tmp });
    const by = id => r.transactions.find(t => t.ticketId === id);
    assert.equal(by("439027").status, "Rejected by user");
    assert.match(by("439027").reason, /closed the request before the application answered.*still sent/);
    assert.equal(by("439355").status, "Expired (user replied after expiry)");
    assert.equal(by("500001").status, "Approved - reset handed to Power Automate");
    assert.equal(by("500002").status, "Approved - Power Automate trigger failed");
    assert.match(by("500002").reason, /ECONNECT_TIMEOUT/);
    assert.equal(by("500003").status, "Not sent - invalid phone / no WhatsApp");
    assert.ok(r.failedRows.some(f => /invalid phone, userName/.test(f.reason)), "400 field names reported");
});

test("network: verified vs attempted IPs, never assumed", () => {
    const r = buildReport({ date: DATE, logsDir: tmp });
    const tcp = r.network.errors.filter(e => e.category === "TCP connection timeout");
    assert.equal(tcp.length, 4);
    for (const e of tcp.filter(x => x.component === "Dataverse")) {
        assert.equal(e.destinationVerified, null, "no connection = no verified IP");
        assert.deepEqual(e.destinationAttempted, ["203.0.113.10"]);
        assert.equal(e.ticketId, "439027", "linked to the ticket through operationId");
        assert.equal(e.outcome, "retried");
    }
    const pa = r.network.errors.find(e => e.component === "Power Automate");
    assert.equal(pa.outcome, "failed (final)");
    assert.deepEqual(pa.destinationAttempted, ["203.0.113.10"]);
    const kw = r.network.errors.find(e => e.component.startsWith("Keep-warm"));
    assert.deepEqual(kw.destinationAttempted, [], "nothing recorded = nothing shown");
    const dv = r.network.endpoints.find(e => e.component === "Dataverse");
    assert.deepEqual(dv.verifiedIps, ["203.0.113.10"]);
    assert.deepEqual(dv.sourceIps, ["10.0.0.10"]);
    assert.equal(dv.retries, 3);
});

test("health is RED with recommendations", () => {
    const r = buildReport({ date: DATE, logsDir: tmp });
    assert.equal(r.health.status, "RED");
    assert.ok(r.recommendations.some(x => /firewall \/ Zscaler/.test(x)));
    assert.ok(r.recommendations.some(x => /duplicate Freshdesk call/.test(x)));
});

test("generated files: masked phones, escaped HTML, all 11 sections", () => {
    const { html, saved, files } = generate(DATE, { logsDir: tmp });
    for (const f of Object.values(saved)) assert.ok(fs.existsSync(f), f);
    const all = html + Object.values(files).map(f => f.content).join("");
    for (const phone of ["2348000000101", "2348000000102", "919876543210", "2348031234567"]) {
        assert.ok(!all.includes(phone), `full phone ${phone} must not appear`);
    }
    assert.ok(html.includes("••••0101"));
    assert.ok(!html.includes("<script>x</script>"));
    assert.ok(html.includes("&lt;script&gt;"));
    for (let i = 1; i <= 11; i++) assert.ok(html.includes(`>${i}. `), `section ${i}`);
});

test("CSV guards against formula injection; HTML escape", () => {
    assert.equal(csvCell("=HYPERLINK(1)"), "'=HYPERLINK(1)");
    assert.equal(csvCell('a,"b"'), '"a,""b"""');
    assert.equal(esc('<a href="x">'), "&lt;a href=&quot;x&quot;&gt;");
});

test("payload matches the Outlook attachment shape", () => {
    const payload = buildPayload(generate(DATE, { logsDir: tmp, save: false }));
    assert.equal(payload.attachments.length, 3);
    for (const a of payload.attachments) {
        assert.ok(a.Name.endsWith(".csv"));
        assert.ok(Buffer.from(a.ContentBytes, "base64").toString("utf8").includes("Ticket") || a.Name.includes("network"));
    }
    assert.match(payload.subject, /^\[RED\] WhatsApp MFA daily report 2026-12-21/);
    assert.ok(payload.htmlBody.length > 1000);
    assert.equal(payload.summary.completed, 1);
});

test("send(): posts once, writes marker, skips the second time, records failures", async () => {
    process.env.DAILY_REPORT_FLOW_URL = "https://example.invalid/workflows/x/triggers/manual/paths/invoke?sig=SECRET";
    const posted = [];
    const ok = { post: async (url, body, opts) => { posted.push({ url, body, opts }); return { status: 202 }; } };

    const first = await send(DATE, { logsDir: tmp, transport: ok });
    assert.equal(first.sent, true);
    assert.equal(posted.length, 1);
    assert.equal(posted[0].opts.operation, "DAILY REPORT");
    assert.equal(posted[0].opts.idempotent, false);
    assert.ok(fs.existsSync(path.join(tmp, DATE, "daily-report.sent.json")));

    const second = await send(DATE, { logsDir: tmp, transport: ok });
    assert.equal(second.sent, false);
    assert.equal(posted.length, 1, "not sent twice");

    const failing = { post: async () => { const e = new Error("boom"); e.code = "ECONNECT_TIMEOUT"; throw e; } };
    await assert.rejects(send(DATE, { logsDir: tmp, transport: failing, force: true }), /boom/);
    // recorded when it happened: today's folder
    const { localDate } = require("../src/monitoring/events");
    const mon = fs.readFileSync(path.join(tmp, localDate(), "monitoring.log"), "utf8");
    assert.ok(/"type":"daily_report".*"outcome":"failed"/.test(mon));
    assert.ok(!mon.includes("SECRET"), "flow signature never logged");
    delete process.env.DAILY_REPORT_FLOW_URL;
});

test("missing day produces an empty report flagged RED (no data), not an error", () => {
    const r = buildReport({ date: "2020-01-01", logsDir: tmp });
    assert.equal(r.logsFound, false);
    assert.equal(r.summary.totalRequests, 0);
    assert.equal(r.health.status, "RED", "no data must not look healthy");
    assert.match(r.health.reasons[0], /No log folder/);
});

test("request recorder is passive: same responses, records status and invalid field names", async () => {
    const express = require("express");
    const { body, validationResult } = require("express-validator");
    const recorder = require("../src/monitoring/requestRecorder");

    const app = express();
    app.use(recorder);
    app.use(express.json());
    app.post("/api/send-confirmation",
        body("phone").matches(/^[0-9]+$/),
        (req, res) => {
            const errors = validationResult(req);
            if (!errors.isEmpty()) return res.status(400).json({ success: false });
            res.json({ success: true });
        });
    app.get("/", (req, res) => res.json({ root: true }));

    const server = await new Promise(r => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const bad = await fetch(`${base}/api/send-confirmation`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ phone: "+x", ticketId: "777" }) });
        assert.equal(bad.status, 400);
        assert.deepEqual(await bad.json(), { success: false });
        const good = await fetch(`${base}/api/send-confirmation`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ phone: "123", ticketId: "778" }) });
        assert.deepEqual(await good.json(), { success: true });
        assert.deepEqual(await (await fetch(`${base}/`)).json(), { root: true });
        await new Promise(r => setTimeout(r, 50));
    } finally {
        await new Promise(r => server.close(r));
    }

    const { localDate } = require("../src/monitoring/events");
    const lines = fs.readFileSync(path.join(tmp, localDate(), "monitoring.log"), "utf8").trim().split("\n").map(JSON.parse)
        .filter(e => e.type === "http_request");
    const bad = lines.find(e => e.ticketId === "777");
    assert.equal(bad.statusCode, 400);
    assert.deepEqual(bad.invalidFields, ["phone"]);
    assert.ok(!JSON.stringify(lines).includes("+x"), "values are never recorded");
    assert.equal(lines.find(e => e.ticketId === "778").statusCode, 200);
    assert.ok(!lines.some(e => e.path === "/"), "only /api requests are recorded");
});
