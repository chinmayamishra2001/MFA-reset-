/**
 * =====================================================================
 * Resilient HTTPS transport for Power Platform / Dataverse calls
 * =====================================================================
 *
 * - Separate connect timeout (DNS + TCP + TLS) and overall request timeout
 * - Dedicated keep-alive agent with bounded pool and short idle timeout
 * - Failure classification by phase: dns | tcp | tls | http | response-timeout
 * - Idempotency-aware retries:
 *     * read  (idempotent: true)  -> retry transient network errors,
 *                                    408/429/5xx
 *     * write (idempotent: false) -> retry only when the request provably
 *                                    did not reach the server (DNS/TCP/TLS
 *                                    failure, stale keep-alive reset) or the
 *                                    server explicitly refused it (429/503)
 * - Exponential backoff with jitter, retry limit and total time budget
 * - Honours Retry-After
 * - Structured, redacted logging (never logs URLs' query strings, payloads,
 *   headers or tokens)
 *
 * No ICMP is used anywhere: all traffic is HTTPS over TCP.
 */

const axios = require("axios");
const http = require("http");
const https = require("https");
const crypto = require("crypto");

/* ------------------------------------------------------------------ */
/* Configuration                                                      */
/* ------------------------------------------------------------------ */

function intEnv(name, fallback) {
    const raw = process.env[name];
    if (raw === undefined || raw === "") return fallback;
    const value = Number.parseInt(raw, 10);
    return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function boolEnv(name, fallback) {
    const raw = process.env[name];
    if (raw === undefined || raw === "") return fallback;
    return ["1", "true", "yes", "on"].includes(String(raw).toLowerCase());
}

function loadConfig() {
    const family = intEnv("DATAVERSE_IP_FAMILY", 0);
    return {
        connectTimeoutMs: intEnv("DATAVERSE_CONNECT_TIMEOUT_MS", 15000),
        requestTimeoutMs: intEnv("DATAVERSE_REQUEST_TIMEOUT_MS", 60000),
        maxRetries: intEnv("DATAVERSE_MAX_RETRIES", 4),
        retryBaseDelayMs: intEnv("DATAVERSE_RETRY_BASE_DELAY_MS", 2000),
        retryMaxDelayMs: intEnv("DATAVERSE_RETRY_MAX_DELAY_MS", 30000),
        retryAfterMaxMs: intEnv("DATAVERSE_RETRY_AFTER_MAX_MS", 120000),
        retryBudgetMs: intEnv("DATAVERSE_RETRY_BUDGET_MS", 150000),
        // 0 = OS default (IPv4 + IPv6), 4 = IPv4 only, 6 = IPv6 only
        ipFamily: [0, 4, 6].includes(family) ? family : 0,
        // Node's default is 250 ms, which abandons a slow-but-healthy IPv4
        // handshake on dual-stack hosts. 2 s is far more tolerant.
        autoSelectFamilyAttemptTimeoutMs: Math.max(
            10,
            intEnv("DATAVERSE_AUTOSELECT_ATTEMPT_TIMEOUT_MS", 2000)
        ),
        keepAlive: boolEnv("DATAVERSE_KEEPALIVE", true),
        maxSockets: Math.max(1, intEnv("DATAVERSE_MAX_SOCKETS", 10)),
        freeSocketTimeoutMs: intEnv("DATAVERSE_FREE_SOCKET_TIMEOUT_MS", 5000),
        // 0 = off. When > 0, a harmless unauthenticated "GET /" is sent to
        // each host the app talks to every N ms over the pooled connection,
        // so an established connection is kept and real requests do not
        // need a new TCP handshake (SYN) each time.
        keepWarmMs: intEnv("DATAVERSE_KEEP_WARM_MS", 0)
    };
}

let config = loadConfig();

/* ------------------------------------------------------------------ */
/* Redaction                                                          */
/* ------------------------------------------------------------------ */

/**
 * Remove secrets from any free text: URL query strings (sig=...),
 * bearer tokens, api keys.
 */
function redact(value) {
    if (value === undefined || value === null) return value;
    return String(value)
        .replace(/(https?:\/\/[^\s"'?]+)\?[^\s"']*/gi, "$1?<redacted>")
        .replace(/([?&](sig|sv|sp|code|key|token|access_token)=)[^&\s"']+/gi, "$1<redacted>")
        .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1<redacted>")
        .replace(/("?(authorization|x-api-key|password|passphrase)"?\s*[:=]\s*)("[^"]*"|[^\s,}]+)/gi, "$1<redacted>");
}

function describeTarget(url) {
    try {
        const u = new URL(url);
        return {
            protocol: u.protocol.replace(":", ""),
            host: u.hostname,
            port: Number(u.port) || (u.protocol === "https:" ? 443 : 80)
        };
    } catch {
        return { protocol: "unknown", host: "invalid-url", port: null };
    }
}

/* ------------------------------------------------------------------ */
/* Agents with per-connection phase timing + connect timeout           */
/* ------------------------------------------------------------------ */

function instrumentSocket(socket, connectTimeoutMs, isTls) {
    const started = Date.now();
    const meta = {
        isTls,
        startedAt: started,
        dnsMs: null,
        resolvedAddress: null,
        resolvedFamily: null,
        dnsError: null,
        tcpMs: null,
        tlsMs: null,
        tlsProtocol: null,
        remoteAddress: null,
        localAddress: null,
        attempts: []
    };
    socket.__netMeta = meta;

    // The agent's `timeout` option is meant as the idle timeout of POOLED
    // sockets, but Node also applies it to the socket while it is still
    // connecting. That silently capped the TCP connect phase at
    // freeSocketTimeoutMs (5s) and surfaced as axios "timeout of 60000ms
    // exceeded". During connect only our connect timer below must apply;
    // Node re-applies the agent idle timeout when the socket returns to the
    // pool, and the request timeout once it is connected.
    if (socket.connecting && typeof socket.setTimeout === "function") {
        socket.setTimeout(0);
    }

    socket.once("lookup", (err, address, family) => {
        meta.dnsMs = Date.now() - started;
        if (err) meta.dnsError = err.code || err.message;
        meta.resolvedAddress = address || null;
        meta.resolvedFamily = family || null;
    });

    // Node >= 21: emitted for each Happy Eyeballs attempt
    socket.on("connectionAttemptFailed", (address, port, family, error) => {
        meta.attempts.push({
            address,
            family,
            code: error && (error.code || error.name)
        });
    });
    socket.on("connectionAttemptTimeout", (address, port, family) => {
        meta.attempts.push({ address, family, code: "ATTEMPT_TIMEOUT" });
    });

    socket.once("connect", () => {
        meta.tcpMs = Date.now() - started;
        meta.remoteAddress = socket.remoteAddress || null;
        meta.localAddress = socket.localAddress || null;
        if (!isTls) clearTimeout(timer);
    });

    socket.once("secureConnect", () => {
        meta.tlsMs = Date.now() - started;
        try {
            meta.tlsProtocol = socket.getProtocol();
        } catch {
            /* ignore */
        }
        clearTimeout(timer);
    });

    const timer = connectTimeoutMs > 0
        ? setTimeout(() => {
            const phase = meta.tcpMs === null ? "tcp" : "tls";
            const error = new Error(
                `Connect timeout after ${connectTimeoutMs}ms during ${phase} phase`
            );
            error.code = "ECONNECT_TIMEOUT";
            error.phase = phase;
            socket.destroy(error);
        }, connectTimeoutMs)
        : null;

    if (timer && typeof timer.unref === "function") timer.unref();
    socket.once("close", () => clearTimeout(timer));

    return socket;
}

function buildAgentOptions(cfg) {
    const options = {
        keepAlive: cfg.keepAlive,
        keepAliveMsecs: 1000,
        maxSockets: cfg.maxSockets,
        maxFreeSockets: Math.min(cfg.maxSockets, 5),
        // For keep-alive agents this is the idle timeout of pooled sockets.
        // With keep-warm on, it must outlive the ping interval, otherwise the
        // connection would be closed between two pings.
        timeout: cfg.keepWarmMs > 0
            ? Math.max(cfg.freeSocketTimeoutMs, cfg.keepWarmMs + 15000)
            : cfg.freeSocketTimeoutMs,
        scheduling: "lifo",
        autoSelectFamilyAttemptTimeout: cfg.autoSelectFamilyAttemptTimeoutMs
    };
    if (cfg.ipFamily) options.family = cfg.ipFamily;
    return options;
}

class InstrumentedHttpsAgent extends https.Agent {
    constructor(cfg) {
        super(buildAgentOptions(cfg));
        this.connectTimeoutMs = cfg.connectTimeoutMs;
    }

    createConnection(options, callback) {
        // Certificate validation is NEVER disabled.
        const socket = super.createConnection(
            { ...options, rejectUnauthorized: true },
            callback
        );
        return instrumentSocket(socket, this.connectTimeoutMs, true);
    }
}

class InstrumentedHttpAgent extends http.Agent {
    constructor(cfg) {
        super(buildAgentOptions(cfg));
        this.connectTimeoutMs = cfg.connectTimeoutMs;
    }

    createConnection(options, callback) {
        const socket = super.createConnection(options, callback);
        return instrumentSocket(socket, this.connectTimeoutMs, false);
    }
}

let httpsAgent = new InstrumentedHttpsAgent(config);
let httpAgent = new InstrumentedHttpAgent(config);

/* ------------------------------------------------------------------ */
/* Error classification                                               */
/* ------------------------------------------------------------------ */

const DNS_CODES = new Set([
    "ENOTFOUND", "EAI_AGAIN", "EAI_FAIL", "EAI_NODATA", "EAI_NONAME",
    "ENODATA", "ESERVFAIL", "ECONNREFUSED_DNS", "ETIMEOUT"
]);

const TCP_CODES = new Set([
    "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "EHOSTDOWN",
    "ENETDOWN", "EADDRNOTAVAIL"
]);

function isTlsCode(code) {
    if (!code) return false;
    return (
        code === "EPROTO" ||
        code.startsWith("ERR_TLS") ||
        code.startsWith("ERR_SSL") ||
        code.startsWith("CERT_") ||
        code.startsWith("UNABLE_TO_") ||
        code.startsWith("SELF_SIGNED") ||
        code === "DEPTH_ZERO_SELF_SIGNED_CERT" ||
        code === "HOSTNAME_MISMATCH" ||
        code === "ERR_TLS_CERT_ALTNAME_INVALID"
    );
}

function rootCause(error) {
    return (error && error.cause) || error || {};
}

function errorCode(error) {
    const cause = rootCause(error);
    return cause.code || (error && error.code) || null;
}

/**
 * Returns { phase, code, requestMayHaveBeenProcessed, staleSocket, ... }
 */
function classifyError(error, meta, reusedSocket) {
    const cause = rootCause(error);
    const code = errorCode(error);
    const syscall = cause.syscall || (error && error.syscall) || null;
    const status = error && error.response ? error.response.status : null;

    const result = {
        phase: "unknown",
        code,
        syscall,
        status,
        requestMayHaveBeenProcessed: true,
        staleSocket: false,
        dualStackAttempts: null
    };

    if (status) {
        result.phase = "http";
        return result;
    }

    // Happy Eyeballs (dual-stack) failure: every address failed to connect
    if (cause.name === "AggregateError" && Array.isArray(cause.errors)) {
        result.phase = "tcp";
        result.requestMayHaveBeenProcessed = false;
        result.dualStackAttempts = cause.errors.map(e => ({
            address: e.address,
            code: e.code,
            syscall: e.syscall
        }));
        return result;
    }

    if (code === "ECONNECT_TIMEOUT") {
        result.phase = cause.phase || "tcp";
        result.requestMayHaveBeenProcessed = false;
        return result;
    }

    if (DNS_CODES.has(code) || syscall === "getaddrinfo" || (syscall && syscall.startsWith("query"))) {
        result.phase = "dns";
        result.requestMayHaveBeenProcessed = false;
        return result;
    }

    if (TCP_CODES.has(code) || syscall === "connect") {
        result.phase = "tcp";
        result.requestMayHaveBeenProcessed = false;
        return result;
    }

    if (isTlsCode(code)) {
        result.phase = "tls";
        result.requestMayHaveBeenProcessed = false;
        return result;
    }

    const handshakeDone = meta && (meta.isTls === false || meta.tlsMs !== null);
    const tcpDone = meta && meta.tcpMs !== null;

    if (code === "ECONNRESET" || code === "EPIPE" || /socket hang up/i.test(cause.message || "")) {
        if (reusedSocket) {
            // Server/middlebox closed an idle pooled socket. Node documents
            // this as safe to retry: the server did not process the request.
            result.phase = "http";
            result.staleSocket = true;
            result.requestMayHaveBeenProcessed = false;
            return result;
        }
        if (meta && !tcpDone) {
            result.phase = "tcp";
            result.requestMayHaveBeenProcessed = false;
            return result;
        }
        if (meta && !handshakeDone) {
            result.phase = "tls";
            result.requestMayHaveBeenProcessed = false;
            return result;
        }
        result.phase = "http";
        return result;
    }

    // Axios overall timeout (ECONNABORTED / ETIMEDOUT with "timeout of")
    if (code === "ECONNABORTED" || (code === "ETIMEDOUT" && /timeout of \d+ms/i.test(error.message || ""))) {
        if (meta && !tcpDone) {
            result.phase = "tcp";
            result.requestMayHaveBeenProcessed = false;
        } else if (meta && !handshakeDone && !reusedSocket) {
            result.phase = "tls";
            result.requestMayHaveBeenProcessed = false;
        } else {
            result.phase = "response-timeout";
        }
        return result;
    }

    if (code === "ETIMEDOUT") {
        result.phase = "tcp";
        result.requestMayHaveBeenProcessed = false;
        return result;
    }

    return result;
}

/* ------------------------------------------------------------------ */
/* Retry policy                                                       */
/* ------------------------------------------------------------------ */

const READ_RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
// A write that returned 502/504 from Power Automate may have started the
// flow; retrying could create duplicate Dataverse rows. Only retry statuses
// that mean "request was not accepted".
const WRITE_RETRYABLE_STATUS = new Set([429, 503]);

function isRetryable(classification, idempotent) {
    if (classification.status) {
        return idempotent
            ? READ_RETRYABLE_STATUS.has(classification.status)
            : WRITE_RETRYABLE_STATUS.has(classification.status);
    }

    if (!classification.requestMayHaveBeenProcessed) {
        return true; // DNS / TCP / TLS / stale keep-alive: never reached the server
    }

    // Network failure after the request may have been delivered
    return idempotent && ["http", "response-timeout", "unknown"].includes(classification.phase);
}

/**
 * Parse Retry-After (delta-seconds or HTTP-date). Returns ms or null.
 */
function parseRetryAfter(headerValue, now = Date.now()) {
    if (headerValue === undefined || headerValue === null || headerValue === "") return null;
    const text = String(headerValue).trim();
    if (/^\d+(\.\d+)?$/.test(text)) return Math.round(Number(text) * 1000);
    const date = Date.parse(text);
    if (Number.isNaN(date)) return null;
    return Math.max(0, date - now);
}

function backoffDelay(attempt, cfg, random = Math.random) {
    const exp = Math.min(cfg.retryMaxDelayMs, cfg.retryBaseDelayMs * 2 ** (attempt - 1));
    // "equal jitter": between 50% and 100% of the exponential delay
    return Math.round(exp / 2 + random() * (exp / 2));
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/* ------------------------------------------------------------------ */
/* Structured logging                                                 */
/* ------------------------------------------------------------------ */

let networkLogger = null;
function getNetworkLogger() {
    if (networkLogger === null) {
        try {
            networkLogger = require("./logger").network || (() => {});
        } catch {
            networkLogger = () => {};
        }
    }
    return networkLogger;
}

function setNetworkLogger(fn) {
    networkLogger = fn;
}

function emit(event) {
    try {
        getNetworkLogger()(event);
    } catch {
        /* logging must never break the request */
    }
}

/* ------------------------------------------------------------------ */
/* Keep-warm: hold an established connection open per origin          */
/* ------------------------------------------------------------------ */

const KEEP_WARM_SUMMARY_MS = 10 * 60 * 1000;
const warmOrigins = new Map(); // origin -> state (origin never contains the signature)
let warmTimer = null;

function noteOrigin(url) {
    if (!(config.keepWarmMs > 0)) return;
    let origin;
    try {
        const parsed = new URL(url);
        if (!["https:", "http:"].includes(parsed.protocol)) return;
        origin = parsed.origin; // scheme://host:port only - no path, no query
    } catch {
        return;
    }
    if (!warmOrigins.has(origin)) {
        warmOrigins.set(origin, {
            healthy: null,
            inFlight: false,
            pings: 0,
            ok: 0,
            failed: 0,
            reused: 0,
            since: Date.now()
        });
    }
    if (!warmTimer) {
        warmTimer = setInterval(() => {
            for (const [o, state] of warmOrigins) keepWarmPing(o, state);
        }, config.keepWarmMs);
        if (typeof warmTimer.unref === "function") warmTimer.unref();
    }
}

async function keepWarmPing(origin, state) {
    if (state.inFlight) return;
    state.inFlight = true;
    const start = Date.now();
    let response = null;
    let error = null;
    try {
        // Unauthenticated GET / on the host: no flow URL, no signature, no
        // body. Any HTTP status (normally 404) means the connection works.
        response = await axios.request({
            method: "GET",
            url: `${origin}/`,
            timeout: Math.min(config.requestTimeoutMs, 15000),
            httpsAgent,
            httpAgent,
            maxRedirects: 0,
            headers: { "User-Agent": "whatsapp-api-keep-warm" },
            validateStatus: () => true
        });
    } catch (err) {
        error = err;
    } finally {
        state.inFlight = false;
    }

    const req = (response && response.request) || (error && error.request) || null;
    const socket = req && req.socket;
    const meta = (socket && socket.__netMeta) || null;
    const reusedSocket = Boolean(req && req.reusedSocket);
    const target = describeTarget(origin);
    const ok = Boolean(response);

    state.pings += 1;
    if (ok) {
        state.ok += 1;
        if (reusedSocket) state.reused += 1;
    } else {
        state.failed += 1;
    }

    const base = {
        event: "keep_warm",
        operation: "KEEP-WARM",
        host: target.host,
        port: target.port,
        protocol: target.protocol,
        attempt: 1,
        maxAttempts: 1,
        durationMs: Date.now() - start,
        reusedSocket,
        remoteAddress: (meta && meta.remoteAddress) || (socket && socket.remoteAddress) || null,
        localAddress: (meta && meta.localAddress) || null,
        tcpMs: meta && !reusedSocket ? meta.tcpMs : null,
        tlsMs: meta && !reusedSocket ? meta.tlsMs : null
    };

    if (!ok) {
        // Every failure is logged: this is the evidence for the network team
        const c = classifyError(error, meta, reusedSocket);
        emit({
            ...base,
            outcome: "failed",
            phase: c.phase,
            errorCode: c.code,
            errorMessage: redact(rootCause(error).message || error.message),
            note: reusedSocket ? "established connection lost" : "could not open a new connection"
        });
    } else if (state.healthy !== true) {
        emit({
            ...base,
            outcome: "success",
            status: response.status,
            note: state.healthy === false ? "keep-warm connection restored" : "keep-warm started"
        });
    } else if (Date.now() - state.since >= KEEP_WARM_SUMMARY_MS) {
        emit({
            ...base,
            outcome: "success",
            status: response.status,
            note: "keep-warm summary",
            pings: state.pings,
            succeeded: state.ok,
            failed: state.failed,
            reusedConnection: state.reused
        });
        Object.assign(state, { pings: 0, ok: 0, failed: 0, reused: 0, since: Date.now() });
    }
    state.healthy = ok;
}

function stopKeepWarm() {
    if (warmTimer) clearInterval(warmTimer);
    warmTimer = null;
    warmOrigins.clear();
}

/* ------------------------------------------------------------------ */
/* Sanitised error returned to callers                                */
/* ------------------------------------------------------------------ */

class ResilientHttpError extends Error {
    constructor(message, details) {
        super(redact(message));
        this.name = "ResilientHttpError";
        Object.assign(this, details);
        // Keep the shape callers / old log code look at, without the
        // axios config (which contains the signed URL and the payload).
        this.response = details.status ? { status: details.status } : undefined;
    }
}

/* ------------------------------------------------------------------ */
/* Request                                                            */
/* ------------------------------------------------------------------ */

/**
 * @param {object} options
 * @param {string} options.method
 * @param {string} options.url          full URL (never logged)
 * @param {*}      [options.data]       body (never logged)
 * @param {object} [options.headers]
 * @param {string} options.operation    label for logs
 * @param {boolean} options.idempotent  true for read-only calls
 * @param {string} [options.operationId] stable id across retries
 */
async function request(options) {
    const cfg = config;
    const {
        method = "POST",
        url,
        data,
        headers = {},
        operation = "HTTP REQUEST",
        idempotent = false
    } = options;

    const operationId = options.operationId || crypto.randomUUID();
    const target = describeTarget(url);
    noteOrigin(url);
    const maxAttempts = cfg.maxRetries + 1;
    const overallStart = Date.now();
    let lastFailure = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const attemptStart = Date.now();
        let response = null;
        let error = null;

        try {
            response = await axios.request({
                method,
                url,
                data,
                timeout: cfg.requestTimeoutMs,
                httpsAgent,
                httpAgent,
                // Power Automate trigger URLs do not redirect; never forward
                // the signed request to another host.
                maxRedirects: 0,
                headers: {
                    "Content-Type": "application/json",
                    // Shown as "Client tracking ID" in the Power Automate run
                    // history: makes duplicate runs (if any) traceable.
                    "x-ms-client-tracking-id": operationId,
                    "x-ms-client-request-id": operationId,
                    ...headers
                },
                // Handle every status ourselves
                validateStatus: () => true
            });
        } catch (err) {
            error = err;
        }

        const req = (response && response.request) || (error && error.request) || null;
        const socket = req && req.socket;
        const meta = (socket && socket.__netMeta) || null;
        const reusedSocket = Boolean(req && req.reusedSocket);
        const durationMs = Date.now() - attemptStart;

        const base = {
            event: "http_request",
            operation,
            operationId,
            method,
            host: target.host,
            port: target.port,
            protocol: target.protocol,
            attempt,
            maxAttempts,
            retryCount: attempt - 1,
            durationMs,
            reusedSocket,
            remoteAddress: (meta && meta.remoteAddress) || (socket && socket.remoteAddress) || null,
            localAddress: (meta && meta.localAddress) || null,
            dnsMs: meta && !reusedSocket ? meta.dnsMs : null,
            tcpMs: meta && !reusedSocket ? meta.tcpMs : null,
            tlsMs: meta && !reusedSocket ? meta.tlsMs : null,
            tlsProtocol: meta ? meta.tlsProtocol : null
        };

        let classification;

        if (response && response.status >= 200 && response.status < 300) {
            emit({ ...base, outcome: "success", status: response.status, final: true });
            return response;
        }

        if (response) {
            classification = {
                phase: "http",
                code: `HTTP_${response.status}`,
                status: response.status,
                requestMayHaveBeenProcessed: true
            };
        } else {
            classification = classifyError(error, meta, reusedSocket);
        }

        const retryable = isRetryable(classification, idempotent);
        let retryInMs = null;
        let stopReason = null;

        if (!retryable) {
            stopReason = classification.status
                ? "non-retryable-status"
                : "not-safe-to-retry";
        } else if (attempt >= maxAttempts) {
            stopReason = "max-retries-exhausted";
        } else {
            const retryAfter = response
                ? parseRetryAfter(response.headers && response.headers["retry-after"])
                : null;
            if (retryAfter !== null && retryAfter > cfg.retryAfterMaxMs) {
                stopReason = "retry-after-too-long";
            } else {
                retryInMs = retryAfter !== null
                    ? Math.max(retryAfter, 250)
                    : backoffDelay(attempt, cfg);
                if (Date.now() - overallStart + retryInMs > cfg.retryBudgetMs) {
                    stopReason = "retry-budget-exhausted";
                    retryInMs = null;
                }
            }
        }

        const cause = rootCause(error);
        lastFailure = {
            phase: classification.phase,
            code: classification.code,
            status: classification.status || null,
            message: error ? redact(cause.message || error.message) : `HTTP ${response.status}`
        };

        emit({
            ...base,
            outcome: stopReason ? "failed" : "retrying",
            final: Boolean(stopReason),
            status: classification.status || null,
            phase: classification.phase,
            errorCode: classification.code,
            errorMessage: lastFailure.message,
            staleSocket: Boolean(classification.staleSocket),
            requestMayHaveBeenProcessed: classification.requestMayHaveBeenProcessed,
            dualStackAttempts: classification.dualStackAttempts || (meta && meta.attempts.length ? meta.attempts : null),
            resolvedAddress: meta ? meta.resolvedAddress : null,
            retryInMs,
            stopReason
        });

        if (stopReason) {
            throw new ResilientHttpError(
                `${operation} failed after ${attempt} attempt(s): ` +
                (classification.status
                    ? `HTTP ${classification.status}`
                    : `${classification.phase} ${classification.code || ""} ${lastFailure.message}`.trim()),
                {
                    code: classification.status ? `HTTP_${classification.status}` : classification.code,
                    status: classification.status || null,
                    phase: classification.phase,
                    attempts: attempt,
                    operation,
                    operationId,
                    host: target.host,
                    port: target.port,
                    stopReason,
                    requestMayHaveBeenProcessed: classification.requestMayHaveBeenProcessed,
                    totalDurationMs: Date.now() - overallStart
                }
            );
        }

        await sleep(retryInMs);
    }

    // Unreachable, kept for safety
    throw new ResilientHttpError(`${operation} failed`, { ...lastFailure, operation, operationId });
}

function post(url, data, options = {}) {
    return request({ ...options, method: "POST", url, data });
}

/** Test / reconfiguration hook. */
function reconfigure(overrides = {}) {
    stopKeepWarm();
    httpsAgent.destroy();
    httpAgent.destroy();
    config = { ...loadConfig(), ...overrides };
    httpsAgent = new InstrumentedHttpsAgent(config);
    httpAgent = new InstrumentedHttpAgent(config);
    return config;
}

function getConfig() {
    return { ...config };
}

module.exports = {
    request,
    post,
    redact,
    classifyError,
    isRetryable,
    parseRetryAfter,
    backoffDelay,
    reconfigure,
    getConfig,
    setNetworkLogger,
    stopKeepWarm,
    ResilientHttpError
};
