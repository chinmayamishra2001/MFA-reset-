/*
 * =====================================================================
 * Passive API request recorder (Express middleware)
 * =====================================================================
 *
 * Records one line per /api request in monitoring.log after the response
 * has finished (or the caller gave up). It only reads the request and the
 * final status code: it never changes the request, the response, the
 * order of other middleware, authentication, validation or rate limits.
 *
 * Recorded: method, path, HTTP status (or "aborted" when the caller
 * closed the connection before a response, e.g. Freshdesk's 60 s
 * timeout), duration, caller IP, ticket ID (digits only) and, for a 400,
 * the NAMES of the invalid fields. Never values, tokens or phone numbers.
 */

const { record } = require("./events");

let validationResult = null;
try {
    ({ validationResult } = require("express-validator"));
} catch {
    validationResult = null;
}

function invalidFieldNames(req) {
    if (!validationResult) return undefined;
    try {
        const result = validationResult(req);
        if (result.isEmpty()) return undefined;
        return [...new Set(result.array().map(e => e.path || e.param).filter(Boolean))];
    } catch {
        return undefined;
    }
}

function requestRecorder(req, res, next) {
    try {
        const urlPath = String(req.originalUrl || req.url || "").split("?")[0];
        if (!urlPath.startsWith("/api")) return next();

        const started = Date.now();
        let done = false;

        const finish = aborted => {
            if (done) return;
            done = true;
            try {
                const ticket = String((req.body && req.body.ticketId) ?? "");
                record("http_request", {
                    method: req.method,
                    path: urlPath,
                    statusCode: aborted ? null : res.statusCode,
                    aborted,
                    durationMs: Date.now() - started,
                    clientIp: req.ip || (req.socket && req.socket.remoteAddress) || null,
                    userAgent: String(req.get("user-agent") || "").slice(0, 80),
                    ticketId: /^[0-9]{1,20}$/.test(ticket) ? ticket : undefined,
                    invalidFields: !aborted && res.statusCode === 400 ? invalidFieldNames(req) : undefined
                });
            } catch {
                /* never affect the request */
            }
        };

        res.on("finish", () => finish(false));
        res.on("close", () => finish(!res.writableFinished));
    } catch {
        /* never affect the request */
    }
    return next();
}

module.exports = requestRecorder;
