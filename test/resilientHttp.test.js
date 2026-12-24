/**
 * Tests for src/utils/resilientHttp.js
 * Run: npm test
 *
 * Uses a local HTTP server only - never contacts Power Platform.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const net = require("net");

const resilientHttp = require("../src/utils/resilientHttp");

const events = [];
resilientHttp.setNetworkLogger(e => events.push(e));

const FAST = {
    retryBaseDelayMs: 10,
    retryMaxDelayMs: 50,
    retryAfterMaxMs: 5000,
    retryBudgetMs: 10000,
    maxRetries: 3,
    connectTimeoutMs: 2000,
    requestTimeoutMs: 1500
};

/** Start a server whose handler receives (req, res, callNumber). */
async function startServer(handler) {
    let calls = 0;
    const server = http.createServer((req, res) => {
        calls += 1;
        let body = "";
        req.on("data", c => (body += c));
        req.on("end", () => handler(req, res, calls, body));
    });
    await new Promise(r => server.listen(0, "127.0.0.1", r));
    const { port } = server.address();
    return {
        url: `http://127.0.0.1:${port}/invoke?sig=SECRET123`,
        calls: () => calls,
        close: () => new Promise(r => server.close(r))
    };
}

function json(res, status, body, headers = {}) {
    res.writeHead(status, { "Content-Type": "application/json", ...headers });
    res.end(JSON.stringify(body));
}

test.beforeEach(() => {
    events.length = 0;
    resilientHttp.reconfigure(FAST);
});

test.after(() => resilientHttp.reconfigure({}));

test("success on first attempt returns the response and logs one success event", async () => {
    const srv = await startServer((req, res) => json(res, 200, { value: [] }));
    try {
        const res = await resilientHttp.post(srv.url, { listPendingTicket: true }, { operation: "T", idempotent: true });
        assert.equal(res.status, 200);
        assert.deepEqual(res.data, { value: [] });
        assert.equal(srv.calls(), 1);
        assert.equal(events.length, 1);
        assert.equal(events[0].outcome, "success");
        assert.equal(events[0].host, "127.0.0.1");
        assert.equal(events[0].retryCount, 0);
    } finally {
        await srv.close();
    }
});

test("429 with Retry-After is honoured, then succeeds (write)", async () => {
    const srv = await startServer((req, res, n) =>
        n === 1 ? json(res, 429, { error: "throttled" }, { "Retry-After": "1" }) : json(res, 200, { ok: true })
    );
    try {
        const started = Date.now();
        const res = await resilientHttp.post(srv.url, { ticketId: "1" }, { operation: "T", idempotent: false });
        assert.equal(res.status, 200);
        assert.equal(srv.calls(), 2);
        assert.ok(Date.now() - started >= 950, "waited for Retry-After");
        assert.equal(events[0].outcome, "retrying");
        assert.equal(events[0].status, 429);
        assert.equal(events[0].retryInMs, 1000);
    } finally {
        await srv.close();
    }
});

test("Retry-After longer than the allowed maximum stops retrying", async () => {
    const srv = await startServer((req, res) => json(res, 429, {}, { "Retry-After": "600" }));
    try {
        await assert.rejects(
            resilientHttp.post(srv.url, {}, { operation: "T", idempotent: true }),
            err => err.status === 429 && err.stopReason === "retry-after-too-long"
        );
        assert.equal(srv.calls(), 1);
    } finally {
        await srv.close();
    }
});

test("5xx is retried for reads until success", async () => {
    const srv = await startServer((req, res, n) => (n < 3 ? json(res, 502, {}) : json(res, 200, [1])));
    try {
        const res = await resilientHttp.post(srv.url, {}, { operation: "T", idempotent: true });
        assert.equal(res.status, 200);
        assert.equal(srv.calls(), 3);
    } finally {
        await srv.close();
    }
});

test("502/500 is NOT retried for writes (flow may have run -> duplicate risk)", async () => {
    const srv = await startServer((req, res) => json(res, 502, {}));
    try {
        await assert.rejects(
            resilientHttp.post(srv.url, { ticketId: "1" }, { operation: "T", idempotent: false }),
            err => err.status === 502 && err.attempts === 1 && err.stopReason === "non-retryable-status"
        );
        assert.equal(srv.calls(), 1);
    } finally {
        await srv.close();
    }
});

test("503 is retried for writes (request was not accepted)", async () => {
    const srv = await startServer((req, res, n) => (n === 1 ? json(res, 503, {}) : json(res, 200, {})));
    try {
        const res = await resilientHttp.post(srv.url, {}, { operation: "T", idempotent: false });
        assert.equal(res.status, 200);
        assert.equal(srv.calls(), 2);
    } finally {
        await srv.close();
    }
});

test("4xx (400/401/404) is never retried", async () => {
    for (const status of [400, 401, 403, 404]) {
        const srv = await startServer((req, res) => json(res, status, {}));
        try {
            await assert.rejects(
                resilientHttp.post(srv.url, {}, { operation: "T", idempotent: true }),
                err => err.status === status && err.attempts === 1
            );
            assert.equal(srv.calls(), 1);
        } finally {
            await srv.close();
        }
    }
});

test("max retries is respected (maxRetries + 1 attempts)", async () => {
    const srv = await startServer((req, res) => json(res, 503, {}));
    try {
        await assert.rejects(
            resilientHttp.post(srv.url, {}, { operation: "T", idempotent: true }),
            err => err.attempts === FAST.maxRetries + 1 && err.stopReason === "max-retries-exhausted"
        );
        assert.equal(srv.calls(), FAST.maxRetries + 1);
    } finally {
        await srv.close();
    }
});

test("TCP connection refused is classified as tcp and retried (even for writes)", async () => {
    // grab a free port, then close it so nothing listens
    const tmp = net.createServer();
    await new Promise(r => tmp.listen(0, "127.0.0.1", r));
    const port = tmp.address().port;
    await new Promise(r => tmp.close(r));

    await assert.rejects(
        resilientHttp.post(`http://127.0.0.1:${port}/x?sig=SECRET123`, {}, { operation: "T", idempotent: false }),
        err => err.phase === "tcp" && err.code === "ECONNREFUSED" && err.attempts === FAST.maxRetries + 1
    );
    assert.ok(events.every(e => e.phase === "tcp"));
    assert.equal(events.at(-1).final, true);
});

test("response timeout after the request was sent: retried for reads, NOT for writes", async () => {
    const srv = await startServer((req, res, n) => {
        if (n === 1) return; // never answer -> axios timeout
        json(res, 200, {});
    });
    try {
        const ok = await resilientHttp.post(srv.url, {}, { operation: "T", idempotent: true });
        assert.equal(ok.status, 200);
        assert.equal(events[0].phase, "response-timeout");
    } finally {
        await srv.close();
    }

    events.length = 0;
    const srv2 = await startServer(() => { /* never answer */ });
    try {
        await assert.rejects(
            resilientHttp.post(srv2.url, { ticketId: "1" }, { operation: "T", idempotent: false }),
            err => err.phase === "response-timeout" && err.attempts === 1 && err.requestMayHaveBeenProcessed === true
        );
        assert.equal(srv2.calls(), 1, "write sent exactly once - no duplicate");
    } finally {
        await srv2.close();
    }
});

test("same tracking id is sent on every attempt of one operation", async () => {
    const ids = [];
    const srv = await startServer((req, res, n) => {
        ids.push(req.headers["x-ms-client-tracking-id"]);
        n < 3 ? json(res, 503, {}) : json(res, 200, {});
    });
    try {
        await resilientHttp.post(srv.url, {}, { operation: "T", idempotent: false, operationId: "op-123" });
        assert.deepEqual(ids, ["op-123", "op-123", "op-123"]);
    } finally {
        await srv.close();
    }
});

test("payload and headers are passed through unchanged", async () => {
    let received;
    const srv = await startServer((req, res, n, body) => {
        received = { body: JSON.parse(body), ct: req.headers["content-type"], path: req.url };
        json(res, 200, {});
    });
    try {
        const payload = { ticketId: "T-1", status: "Pending", isVerified: false };
        await resilientHttp.post(srv.url, payload, { operation: "T" });
        assert.deepEqual(received.body, payload);
        assert.match(received.ct, /application\/json/);
        assert.equal(received.path, "/invoke?sig=SECRET123", "full signed URL is used for the request");
    } finally {
        await srv.close();
    }
});

test("signed URL / sig never appears in log events or thrown errors", async () => {
    const srv = await startServer((req, res) => json(res, 400, {}));
    try {
        let thrown;
        try {
            await resilientHttp.post(srv.url, { secretField: "x" }, { operation: "T" });
        } catch (e) {
            thrown = e;
        }
        const dump = JSON.stringify(events) + JSON.stringify(thrown) + thrown.message + String(thrown.stack);
        assert.ok(!dump.includes("SECRET123"));
        assert.ok(!dump.includes("secretField"));
        assert.equal(thrown.config, undefined, "axios config (URL + payload) is not attached");
    } finally {
        await srv.close();
    }
});

test("Happy-Eyeballs AggregateError (dual-stack connect failure) is classified tcp + retryable", () => {
    const inner = [
        Object.assign(new Error("connect ETIMEDOUT 172.0.0.1:443"), { code: "ETIMEDOUT", syscall: "connect", address: "172.0.0.1" }),
        Object.assign(new Error("connect ENETUNREACH ::1:443"), { code: "ENETUNREACH", syscall: "connect", address: "::1" })
    ];
    const agg = new AggregateError(inner, "");
    agg.code = "ETIMEDOUT";
    const axiosLike = Object.assign(new Error(""), { code: "ETIMEDOUT", cause: agg });

    const c = resilientHttp.classifyError(axiosLike, null, false);
    assert.equal(c.phase, "tcp");
    assert.equal(c.requestMayHaveBeenProcessed, false);
    assert.equal(resilientHttp.isRetryable(c, false), true, "old code did NOT retry this case");
    assert.equal(c.dualStackAttempts.length, 2);
});

test("DNS and TLS errors are classified separately", () => {
    const dnsErr = Object.assign(new Error("getaddrinfo EAI_AGAIN host"), { code: "EAI_AGAIN", syscall: "getaddrinfo" });
    assert.equal(resilientHttp.classifyError(dnsErr, null, false).phase, "dns");

    const tlsErr = Object.assign(new Error("unable to get local issuer certificate"), { code: "UNABLE_TO_GET_ISSUER_CERT_LOCALLY" });
    assert.equal(resilientHttp.classifyError(tlsErr, null, false).phase, "tls");

    const resetDuringHandshake = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    const meta = { tcpMs: 5, tlsMs: null };
    assert.equal(resilientHttp.classifyError(resetDuringHandshake, meta, false).phase, "tls");

    const staleReset = resilientHttp.classifyError(resetDuringHandshake, { tcpMs: 5, tlsMs: 9 }, true);
    assert.equal(staleReset.staleSocket, true);
    assert.equal(resilientHttp.isRetryable(staleReset, false), true);

    const resetAfterSend = resilientHttp.classifyError(resetDuringHandshake, { tcpMs: 5, tlsMs: 9 }, false);
    assert.equal(resetAfterSend.phase, "http");
    assert.equal(resilientHttp.isRetryable(resetAfterSend, false), false, "write not retried after send");
    assert.equal(resilientHttp.isRetryable(resetAfterSend, true), true, "read retried after send");
});

test("Retry-After parsing and backoff bounds", () => {
    assert.equal(resilientHttp.parseRetryAfter("5"), 5000);
    assert.equal(resilientHttp.parseRetryAfter(""), null);
    const in10s = new Date(Date.now() + 10000).toUTCString();
    const parsed = resilientHttp.parseRetryAfter(in10s);
    assert.ok(parsed > 8000 && parsed <= 10000);

    const cfg = { retryBaseDelayMs: 2000, retryMaxDelayMs: 30000 };
    assert.equal(resilientHttp.backoffDelay(1, cfg, () => 0), 1000);
    assert.equal(resilientHttp.backoffDelay(1, cfg, () => 1), 2000);
    assert.equal(resilientHttp.backoffDelay(3, cfg, () => 1), 8000);
    assert.equal(resilientHttp.backoffDelay(10, cfg, () => 1), 30000, "capped");
});

test("redact removes signatures, query strings and bearer tokens", () => {
    const s = resilientHttp.redact("POST https://h.example.com/a/b?api-version=1&sig=abc123 Authorization: Bearer eyJabc.def");
    assert.ok(!s.includes("abc123"));
    assert.ok(!s.includes("eyJabc"));
    assert.ok(s.includes("https://h.example.com/a/b?<redacted>"));
});

test("idle-socket timeout does not cap the TCP connect phase (only the connect timeout applies)", async () => {
    // Regression: the agent's `timeout` (free-socket idle timeout, 5s on the
    // server) was also active while the socket was connecting, so a slow SYN
    // was aborted after 5s as "timeout of 60000ms exceeded".
    resilientHttp.reconfigure({ ...FAST, freeSocketTimeoutMs: 300 });
    const srv = await startServer((req, res) => json(res, 200, { ok: true }));
    const seen = [];
    const orig = http.Agent.prototype.createConnection;
    http.Agent.prototype.createConnection = function (options, cb) {
        const socket = orig.call(this, options, cb);
        // Registered before the request's own connect listener, so this sees
        // the timeout that was in force during the connect phase.
        socket.once("connect", () => seen.push(socket.timeout || 0));
        return socket;
    };
    try {
        const res = await resilientHttp.post(srv.url, {}, { operation: "T", idempotent: true });
        assert.equal(res.status, 200);
        assert.deepEqual(seen, [0]);
    } finally {
        http.Agent.prototype.createConnection = orig;
        await srv.close();
    }
});


test("keep-warm OFF: an idle gap longer than the pool timeout needs a NEW connection", async () => {
    resilientHttp.reconfigure({ ...FAST, keepWarmMs: 0, freeSocketTimeoutMs: 80 });
    let connections = 0;
    const server = http.createServer((req, res) => json(res, 200, { ok: true }));
    server.on("connection", () => (connections += 1));
    await new Promise(r => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${server.address().port}/invoke?sig=SECRET123`;
    try {
        await resilientHttp.post(url, {}, { operation: "T", idempotent: true });
        await new Promise(r => setTimeout(r, 400));
        await resilientHttp.post(url, {}, { operation: "T", idempotent: true });
        assert.equal(connections, 2);
        const last = events.filter(e => e.event === "http_request").pop();
        assert.equal(last.reusedSocket, false);
    } finally {
        resilientHttp.reconfigure(FAST);
        await new Promise(r => server.close(r));
    }
});

test("keep-warm ON: one connection is held open and reused by the next real request", async () => {
    resilientHttp.reconfigure({ ...FAST, keepWarmMs: 100, freeSocketTimeoutMs: 80 });
    let connections = 0;
    const paths = [];
    const server = http.createServer((req, res) => {
        paths.push(req.url);
        req.resume();
        req.on("end", () => json(res, req.url === "/" ? 404 : 200, { ok: true }));
    });
    server.on("connection", () => (connections += 1));
    await new Promise(r => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${server.address().port}/invoke?sig=SECRET123`;
    try {
        await resilientHttp.post(url, {}, { operation: "T", idempotent: true });
        await new Promise(r => setTimeout(r, 650)); // ~6 pings, far longer than the 80 ms pool timeout
        await resilientHttp.post(url, {}, { operation: "T", idempotent: true });

        assert.equal(connections, 1, "real requests and pings share one connection");
        const last = events.filter(e => e.event === "http_request").pop();
        assert.equal(last.reusedSocket, true);
        const pings = paths.filter(p => p === "/").length;
        assert.ok(pings >= 3, `expected several keep-warm pings, got ${pings}`);
        // Pings go to "/" only: never to the signed flow URL
        assert.ok(paths.filter(p => p !== "/").every(p => p.startsWith("/invoke")));
        const warm = events.filter(e => e.event === "keep_warm");
        assert.ok(warm.some(e => e.note === "keep-warm started"));
        assert.ok(!JSON.stringify(warm).includes("SECRET123"));
    } finally {
        resilientHttp.reconfigure(FAST);
        await new Promise(r => server.close(r));
    }
});

test("keep-warm logs a failure when the host goes away and does not throw", async () => {
    resilientHttp.reconfigure({ ...FAST, keepWarmMs: 100 });
    const server = http.createServer((req, res) => json(res, 200, { ok: true }));
    const sockets = new Set();
    server.on("connection", s => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
    await new Promise(r => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${server.address().port}/invoke?sig=SECRET123`;
    try {
        await resilientHttp.post(url, {}, { operation: "T", idempotent: true });
        await new Promise(r => setTimeout(r, 250));
        await new Promise(r => { server.close(r); sockets.forEach(s => s.destroy()); });
        await new Promise(r => setTimeout(r, 400));
        const failed = events.filter(e => e.event === "keep_warm" && e.outcome === "failed");
        assert.ok(failed.length >= 1, "keep-warm failure was logged");
        assert.equal(failed[0].phase, "tcp");
    } finally {
        resilientHttp.reconfigure(FAST);
    }
});
