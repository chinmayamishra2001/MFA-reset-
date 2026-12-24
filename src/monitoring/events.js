/*
 * =====================================================================
 * Monitoring events (append-only JSON lines)
 * =====================================================================
 *
 * logs/<YYYY-MM-DD>/monitoring.log, next to the existing app / audit /
 * error / network logs (same folder rules as src/utils/logger.js).
 *
 * Rules:
 *  - record() NEVER throws and never changes the caller's behaviour.
 *  - No URLs with query strings, payloads, tokens, emails or full phone
 *    numbers are written.
 *  - Self-contained: it does not load the logger (which opens SMTP), so
 *    the report CLI can read and write without side effects.
 */

const fs = require("fs");
const path = require("path");

function pad(value) {
    return String(value).padStart(2, "0");
}

/** Local calendar date, the same rule the logger uses for its folders. */
function localDate(date = new Date()) {
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function logRoot() {
    return process.env.MONITORING_LOG_ROOT || path.join(process.cwd(), "logs");
}

function redact(value) {
    return String(value)
        .replace(/(https?:\/\/[^\s"'?]+)\?[^\s"']*/gi, "$1?<redacted>")
        .replace(/([?&](sig|sv|sp|code|key|token|access_token)=)[^&\s"']+/gi, "$1<redacted>")
        .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1<redacted>");
}

function clean(fields) {
    const out = {};
    for (const [key, value] of Object.entries(fields || {})) {
        if (value === undefined) continue;
        out[key] = typeof value === "string" ? redact(value).slice(0, 500) : value;
    }
    return out;
}

function record(type, fields = {}) {
    try {
        const dir = path.join(logRoot(), localDate());
        fs.mkdirSync(dir, { recursive: true });
        const line = JSON.stringify({
            timestamp: new Date().toISOString(),
            type,
            ...clean(fields)
        });
        fs.appendFileSync(path.join(dir, "monitoring.log"), line + "\n", "utf8");
    } catch {
        /* monitoring must never break the application */
    }
}

module.exports = {
    record,
    localDate,
    logRoot,
    redact
};
