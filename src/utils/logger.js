const fs = require("fs");
const os = require("os");
const path = require("path");
const { sendMail } = require("./mailer");

async function notifyError(error) {
    // await sendMail({
    //     to: process.env.TO_EMAIL,
    //     subject: "WhatsApp Bot ERROR",
    //     text: error.stack || error.message
    // });
}
/*
|--------------------------------------------------------------------------
| Log Folder
|--------------------------------------------------------------------------
*/
const LOG_ROOT = path.join(process.cwd(), "logs");
/*
|--------------------------------------------------------------------------
| Create Folder
|--------------------------------------------------------------------------
*/
function ensureDirectory(directory) {
    if (!fs.existsSync(directory)) {
        fs.mkdirSync(directory, {
            recursive: true
        });
    }
}
/*
|--------------------------------------------------------------------------
| Date Helpers
|--------------------------------------------------------------------------
*/
/*
|--------------------------------------------------------------------------
| Redaction (signed Power Automate URLs, tokens, keys)
|--------------------------------------------------------------------------
*/
function redact(value) {
    return String(value)
        .replace(/(https?:\/\/[^\s"'?]+)\?[^\s"']*/gi, "$1?<redacted>")
        .replace(/([?&](sig|sv|sp|code|key|token|access_token)=)[^&\s"']+/gi, "$1<redacted>")
        .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1<redacted>");
}
function stringify(value) {
    if (value === undefined || value === null) return "";
    if (typeof value === "object") {
        try {
            return JSON.stringify(value);
        } catch {
            return String(value);
        }
    }
    return String(value);
}
function pad(value) {
    return value.toString().padStart(2, "0");
}
function getDate() {
    const now = new Date();
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}
function getTime() {
    const now = new Date();
    return `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}
function getDateTime() {
    return `${getDate()} ${getTime()}`;
}
/*
|--------------------------------------------------------------------------
| Daily Folder
|--------------------------------------------------------------------------
*/
function getLogFolder() {
    const folder = path.join(LOG_ROOT, getDate());
    ensureDirectory(folder);
    return folder;
}
/*
|--------------------------------------------------------------------------
| Log File
|--------------------------------------------------------------------------
*/
function getLogFile(type) {
    return path.join(getLogFolder(), `${type}.log`);
}
/*
|--------------------------------------------------------------------------
| Colors
|--------------------------------------------------------------------------
*/
const COLORS = {
    reset: "\x1b[0m",
    green: "\x1b[32m",
    red: "\x1b[31m",
    yellow: "\x1b[33m",
    blue: "\x1b[36m",
    magenta: "\x1b[35m",
    white: "\x1b[37m"
};
/*
|--------------------------------------------------------------------------
| Build Log
|--------------------------------------------------------------------------
*/
function buildLog(level, title, data = {}) {
    let text = "";
    text += "=====================================================================\n";
    text += `Date       : ${getDateTime()}\n`;
    text += `Level      : ${level}\n`;
    text += `Title      : ${title}\n`;
    text += "\n";
    Object.keys(data).forEach(key => {
        text += `${key.padEnd(12)}: ${redact(stringify(data[key]))}\n`;
    });
    text += "\n";
    text += "=====================================================================\n\n";
    return text;
}
/*
|--------------------------------------------------------------------------
| Console
|--------------------------------------------------------------------------
*/
function print(color, text) {
    console.log(color + text + COLORS.reset);
}
/*
|--------------------------------------------------------------------------
| Write
|--------------------------------------------------------------------------
*/
function write(type, level, title, data = {}, color = COLORS.white) {
    const log = buildLog(level, title, data);
    ensureDirectory(LOG_ROOT);
    fs.appendFileSync(
        getLogFile(type),
        log,
        "utf8"
    );
    print(color, log);
}
/*
|--------------------------------------------------------------------------
| Public Methods
|--------------------------------------------------------------------------
*/
function info(title, data = {}) {
    write(
        "app",
        "INFO",
        title,
        data,
        COLORS.blue
    );
}
function success(title, data = {}) {
    write(
        "audit",
        "SUCCESS",
        title,
        data,
        COLORS.green
    );
}
function warning(title, data = {}) {
    write(
        "audit",
        "WARNING",
        title,
        data,
        COLORS.yellow
    );
}
function error(title, error = {}, data = {}) {
    // Accept both logger.error(title, errorObject, extraData) and the
    // call style used throughout the code base:
    //   logger.error(title, { Error: ..., Stack: ..., TicketID: ... })
    // Previously the second form lost every field (Message/Stack empty).
    const fields = error instanceof Error
        ? {
            ...data,
            Message: error.message || "",
            Code: error.code || "",
            Stack: error.stack || ""
        }
        : {
            ...(error || {}),
            ...data
        };

    write(
        "error",
        "ERROR",
        title,
        fields,
        COLORS.red
    );
}
/*
|--------------------------------------------------------------------------
| Network (structured JSON lines, one event per line)
|--------------------------------------------------------------------------
| logs/<date>/network.log
| Never contains URL query strings, payloads, headers or tokens.
*/
function network(event = {}) {
    const record = {
        timestamp: new Date().toISOString(),
        hostname: os.hostname(),
        ...event
    };
    const line = redact(JSON.stringify(record));
    try {
        ensureDirectory(LOG_ROOT);
        fs.appendFileSync(getLogFile("network"), line + "\n", "utf8");
    } catch {
        /* never break the caller because of logging */
    }
    const color = event.outcome === "success"
        ? COLORS.green
        : event.outcome === "retrying" ? COLORS.yellow : COLORS.red;
    const summary = [
        `[NETWORK] ${event.operation || "request"}`,
        `${event.host || ""}:${event.port || ""}`,
        `attempt ${event.attempt}/${event.maxAttempts}`,
        event.outcome,
        event.status ? `HTTP ${event.status}` : "",
        event.phase ? `phase=${event.phase}` : "",
        event.errorCode ? `code=${event.errorCode}` : "",
        `${event.durationMs}ms`,
        event.reusedSocket === true ? "reused connection" : event.reusedSocket === false ? "new connection" : "",
        event.note || "",
        event.retryInMs ? `retry in ${event.retryInMs}ms` : "",
        event.stopReason ? `stop=${event.stopReason}` : ""
    ].filter(Boolean).join(" | ");
    print(color, summary);
}
function callback(title, data = {}) {
    write(
        "callback",
        "CALLBACK",
        title,
        data,
        COLORS.magenta
    );
}
function audit(title, data = {}) {
    write(
        "audit",
        "AUDIT",
        title,
        data,
        COLORS.white
    );
}
/*
|--------------------------------------------------------------------------
| Export
|--------------------------------------------------------------------------
*/
module.exports = {
    info,
    success,
    warning,
    error,
    callback,
    audit,
    network,
    redact
};
