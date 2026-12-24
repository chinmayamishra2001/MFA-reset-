/*
 * =====================================================================
 * Daily report: generate, save, send to Power Automate
 * =====================================================================
 *
 * generate(date)  builds the report from logs/<date>/ and saves
 *                 daily-report.html / .json / -transactions.csv /
 *                 -failures.csv / -network.csv in that folder.
 * send(date)      generate + POST to the Power Automate HTTP trigger,
 *                 which emails the M365 team (Outlook connector).
 *                 Writes daily-report.sent.json so a day is sent once.
 *
 * Flow URL: Windows Credential Manager secret "DAILY_REPORT_FLOW_URL"
 * (preferred, like DATAVERSE_SYNC_URL), else .env DAILY_REPORT_FLOW_URL.
 * The URL carries a sig= signature: it is a secret and is never logged.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { buildReport } = require("./reportBuilder");
const { renderHtml, renderTransactionsCsv, renderNetworkCsv, renderFailuresCsv } = require("./renderers");
const { record, localDate, logRoot } = require("./events");

const MAX_DATA_ROWS = 1000;

function yesterday(now = new Date()) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    return localDate(d);
}

function isValidDate(date) {
    return /^\d{4}-\d{2}-\d{2}$/.test(String(date || ""));
}

function subjectFor(report) {
    const s = report.summary;
    return `[${report.health.status}] WhatsApp MFA daily report ${report.reportDate}: ` +
        `${s.totalRequests} request(s), ${s.completed} completed, ${s.failed} failed, ` +
        (s.applicationErrors ? `${s.applicationErrors} application error(s), ` : "") +
        `${report.network.errors.length} network error(s)`;
}

function generate(date, { logsDir = logRoot(), save = true } = {}) {
    if (!isValidDate(date)) throw new Error(`Invalid date "${date}" (expected YYYY-MM-DD)`);

    const report = buildReport({ date, logsDir });
    const html = renderHtml(report);
    const files = {
        transactions: { name: `mfa-transactions-${date}.csv`, content: renderTransactionsCsv(report) },
        failures: { name: `mfa-failures-${date}.csv`, content: renderFailuresCsv(report) },
        network: { name: `mfa-network-errors-${date}.csv`, content: renderNetworkCsv(report) }
    };

    const saved = {};
    if (save) {
        const dir = path.join(logsDir, date);
        fs.mkdirSync(dir, { recursive: true });
        saved.html = path.join(dir, "daily-report.html");
        saved.json = path.join(dir, "daily-report.json");
        fs.writeFileSync(saved.html, `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${subjectFor(report).replace(/</g, "&lt;")}</title></head><body>${html}</body></html>`, "utf8");
        fs.writeFileSync(saved.json, JSON.stringify(report, null, 2), "utf8");
        for (const [key, f] of Object.entries(files)) {
            saved[key] = path.join(dir, f.name);
            fs.writeFileSync(saved[key], f.content, "utf8");
        }
    }

    return { report, html, files, saved, subject: subjectFor(report) };
}

function buildPayload({ report, html, files, subject }) {
    const attach = f => ({ Name: f.name, ContentBytes: Buffer.from(f.content, "utf8").toString("base64") });
    const recipients = String(process.env.DAILY_REPORT_RECIPIENTS || "").trim();

    return {
        reportType: report.reportType,
        version: report.version,
        reportDate: report.reportDate,
        generatedAt: report.generatedAt,
        server: report.server.hostname,
        subject,
        to: recipients || undefined,
        healthStatus: report.health.status,
        healthReasons: report.health.reasons,
        summary: report.summary,
        successFlow: report.successFlow,
        failuresByCategory: report.failuresByCategory,
        whatsapp: { ...report.whatsapp, events: undefined },
        dataverse: report.dataverse,
        powerAutomate: report.powerAutomate,
        networkErrorCount: report.network.errors.length,
        networkByCategory: report.network.byCategory,
        endpoints: report.network.endpoints,
        recommendations: report.recommendations,
        htmlBody: html,
        // Same shape as the Outlook "Send an email (V2)" Attachments field
        attachments: [attach(files.transactions), attach(files.failures), attach(files.network)],
        data: {
            transactions: report.transactions.slice(0, MAX_DATA_ROWS),
            failedTransactions: report.failedRows.slice(0, MAX_DATA_ROWS),
            networkErrors: report.network.errors.slice(0, MAX_DATA_ROWS)
        }
    };
}

async function getFlowUrl() {
    let url = null;
    try {
        const { getSecret } = require("../utils/secrets");
        url = await getSecret("DAILY_REPORT_FLOW_URL");
    } catch {
        url = null;
    }
    url = url || process.env.DAILY_REPORT_FLOW_URL || null;
    if (!url) throw new Error("DAILY_REPORT_FLOW_URL is not configured (Credential Manager secret or .env)");

    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        throw new Error("DAILY_REPORT_FLOW_URL is not a valid URL");
    }
    if (parsed.protocol !== "https:") throw new Error("DAILY_REPORT_FLOW_URL must use HTTPS");
    return url;
}

async function getSharedKey() {
    try {
        const { getSecret } = require("../utils/secrets");
        const key = await getSecret("DAILY_REPORT_SHARED_KEY");
        if (key) return key;
    } catch {
        /* optional */
    }
    return process.env.DAILY_REPORT_SHARED_KEY || null;
}

function markerPath(logsDir, date) {
    return path.join(logsDir, date, "daily-report.sent.json");
}

function alreadySent(date, logsDir = logRoot()) {
    return fs.existsSync(markerPath(logsDir, date));
}

/**
 * Generate and send one day's report.
 * @returns {Promise<{sent:boolean, skipped?:string, httpStatus?:number, saved:object}>}
 */
async function send(date, { logsDir = logRoot(), force = false, transport } = {}) {
    if (!force && alreadySent(date, logsDir)) {
        return { sent: false, skipped: "already sent (delete daily-report.sent.json or use --force to resend)" };
    }

    const generated = generate(date, { logsDir, save: true });
    const payload = buildPayload(generated);
    const url = await getFlowUrl();
    const key = await getSharedKey();
    const http = transport || require("../utils/resilientHttp");
    const operationId = crypto.randomUUID();

    try {
        const response = await http.post(url, payload, {
            operation: "DAILY REPORT",
            idempotent: false,
            operationId,
            headers: key ? { "x-report-key": key } : {}
        });

        fs.mkdirSync(path.join(logsDir, date), { recursive: true });
        fs.writeFileSync(markerPath(logsDir, date), JSON.stringify({
            sentAt: new Date().toISOString(),
            httpStatus: response.status,
            operationId,
            health: generated.report.health.status
        }, null, 2), "utf8");

        record("daily_report", { reportDate: date, outcome: "success", httpStatus: response.status, operationId });
        return { sent: true, httpStatus: response.status, saved: generated.saved, subject: generated.subject };
    } catch (error) {
        record("daily_report", {
            reportDate: date,
            outcome: "failed",
            code: error.code || "",
            phase: error.phase || "",
            httpStatus: error.status || null,
            reason: error.message || String(error),
            operationId
        });
        error.saved = generated.saved;
        throw error;
    }
}

module.exports = {
    generate,
    send,
    buildPayload,
    alreadySent,
    yesterday,
    isValidDate
};
