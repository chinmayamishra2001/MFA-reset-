#!/usr/bin/env node
/**
 * =====================================================================
 * Power Platform network diagnostics (DNS -> TCP 443 -> TLS -> HTTPS)
 * =====================================================================
 *
 * Usage:
 *   npm run network:diagnostics
 *   npm run network:diagnostics -- --attempts 30 --interval 10000
 *   node --use-system-ca scripts/network-diagnostics.js --host <hostname>
 *
 * Options:
 *   --host <name>       Hostname to test. Default: hostname part of the
 *                       DATAVERSE_SYNC_URL secret, then POWER_AUTOMATE_URL,
 *                       then NETWORK_DIAG_HOST (.env).
 *   --port <n>          Default 443
 *   --attempts <n>      Default 10
 *   --interval <ms>     Pause between attempts. Default 3000
 *   --timeout <ms>      Per-stage timeout. Default 15000
 *   --family <0|4|6>    Restrict address family. Default 0 (all)
 *   --quiet             Only print the summary
 *
 * Optional checks (off unless given):
 *   --dns-server <list> Also resolve the hostname through these DNS servers
 *                       (comma-separated, e.g. 8.8.8.8,1.1.1.1) and compare
 *                       with the server's own resolver. Informational only:
 *                       does not change which IP is tested.
 *   --ip <list>         Destination IP swap: run TCP/TLS/HTTPS against these
 *                       IPs (comma-separated) instead of the DNS result. TLS
 *                       still uses the real hostname (SNI) and the certificate
 *                       is still fully validated against it.
 *   --netstat           Capture "netstat" lines for <destination IP>:<port>
 *                       while a TCP connect is still pending (shows SYN_SENT)
 *                       and after every TCP failure.
 *   --netstat-delay <ms> How long a connect must be pending before the
 *                       snapshot is taken. Default 3000
 *
 * Safety:
 *   - No ICMP. Only DNS, TCP 443 and HTTPS.
 *   - No IP addresses are hardcoded; every attempt resolves the name again.
 *   - Certificate validation is never disabled.
 *   - The HTTPS probe is an unauthenticated "GET /" on the hostname. It never
 *     calls a flow trigger URL, sends no credentials and cannot create or
 *     modify Dataverse records. Any HTTP status (even 401/404) proves the
 *     transport path works.
 *   - Secrets (signed URLs) are only read to extract the hostname and are
 *     never printed or written to the log.
 */

const dns = require("dns");
const net = require("net");
const tls = require("tls");
const https = require("https");
const os = require("os");
const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");

const DEFAULT_HOST = process.env.NETWORK_DIAG_HOST || "";
const LOG_DIR = path.join(__dirname, "..", "logs");

/* ------------------------------------------------------------------ */
/* Arguments                                                          */
/* ------------------------------------------------------------------ */

function parseArgs(argv) {
    const args = {
        host: null,
        port: 443,
        attempts: 10,
        interval: 3000,
        timeout: 15000,
        family: 0,
        quiet: false,
        dnsServers: [],
        ips: [],
        netstat: false,
        netstatDelay: 3000
    };
    const list = v => String(v || "").split(",").map(x => x.trim()).filter(Boolean);
    for (let i = 0; i < argv.length; i++) {
        const key = argv[i];
        const next = () => argv[++i];
        switch (key) {
            case "--host": args.host = next(); break;
            case "--port": args.port = Number(next()); break;
            case "--attempts": args.attempts = Math.max(1, Number(next())); break;
            case "--interval": args.interval = Math.max(0, Number(next())); break;
            case "--timeout": args.timeout = Math.max(1000, Number(next())); break;
            case "--family": args.family = Number(next()); break;
            case "--quiet": args.quiet = true; break;
            case "--dns-server": args.dnsServers = list(next()); break;
            case "--ip": args.ips = list(next()); break;
            case "--netstat": args.netstat = true; break;
            case "--netstat-delay": args.netstatDelay = Math.max(0, Number(next())); break;
            case "--help":
            case "-h":
                console.log(fs.readFileSync(__filename, "utf8").split("*/")[0]);
                process.exit(0);
                break;
            default:
                console.error(`Unknown option: ${key}`);
                process.exit(2);
        }
    }
    if (![0, 4, 6].includes(args.family)) args.family = 0;
    for (const value of [...args.dnsServers, ...args.ips]) {
        if (!net.isIP(value)) {
            console.error(`Not an IP address: ${value}`);
            process.exit(2);
        }
    }
    return args;
}

async function resolveTargetHost(explicit) {
    if (explicit) return { host: explicit, source: "--host" };

    try {
        require("dotenv").config({ path: path.join(__dirname, "..", ".env"), quiet: true });
    } catch {
        /* optional */
    }

    try {
        const { getSecret } = require("../src/utils/secrets");
        const url = await getSecret("DATAVERSE_SYNC_URL");
        if (url) return { host: new URL(url).hostname, source: "DATAVERSE_SYNC_URL (hostname only)" };
    } catch {
        /* keytar unavailable or secret missing */
    }

    if (process.env.POWER_AUTOMATE_URL) {
        try {
            return { host: new URL(process.env.POWER_AUTOMATE_URL).hostname, source: "POWER_AUTOMATE_URL (hostname only)" };
        } catch {
            /* ignore */
        }
    }

    const fallback = process.env.NETWORK_DIAG_HOST || DEFAULT_HOST;
    if (!fallback) {
        throw new Error("No host to test: pass --host <name>, or set DATAVERSE_SYNC_URL / POWER_AUTOMATE_URL / NETWORK_DIAG_HOST");
    }
    return { host: fallback, source: "NETWORK_DIAG_HOST" };
}

/* ------------------------------------------------------------------ */
/* Helpers                                                            */
/* ------------------------------------------------------------------ */

const now = () => process.hrtime.bigint();
const msSince = start => Number((now() - start) / 1000000n);
const sleep = ms => new Promise(r => setTimeout(r, ms));

function localDate() {
    const d = new Date();
    const p = n => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function errInfo(err) {
    if (!err) return null;
    return {
        code: err.code || err.name || "ERROR",
        message: String(err.message || err).slice(0, 300)
    };
}

function withTimeout(promise, ms, code) {
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(Object.assign(new Error(`${code} after ${ms}ms`), { code })), ms);
        })
    ]).finally(() => clearTimeout(timer));
}

/* ------------------------------------------------------------------ */
/* Stage A: DNS                                                       */
/* ------------------------------------------------------------------ */

async function testDns(host, family, timeout) {
    const start = now();
    const result = { ok: false, durationMs: null, addresses: [], ipv4: [], ipv6: [], error: null };
    try {
        // dns.lookup = what Node/axios actually use (OS resolver, hosts file)
        const addrs = await withTimeout(
            dns.promises.lookup(host, { all: true, family, verbatim: true }),
            timeout,
            "DNS_TIMEOUT"
        );
        result.durationMs = msSince(start);
        result.addresses = addrs.map(a => ({ address: a.address, family: a.family }));
        result.ok = result.addresses.length > 0;
    } catch (err) {
        result.durationMs = msSince(start);
        result.error = errInfo(err);
    }

    // Raw DNS records (informational: shows AAAA even when the OS hides it)
    const raw = async fn => {
        try {
            return await withTimeout(fn(host), timeout, "DNS_TIMEOUT");
        } catch (e) {
            return { error: e.code || e.message };
        }
    };
    result.ipv4 = await raw(h => dns.promises.resolve4(h));
    result.ipv6 = await raw(h => dns.promises.resolve6(h));
    return result;
}

/* Optional: the same name through a specific DNS server (e.g. 8.8.8.8). */
async function testDnsServer(host, server, family, timeout) {
    // Short timeouts: a blocked/unreachable resolver must not stall the run
    const perTryMs = Math.min(timeout, 3000);
    const resolver = new dns.promises.Resolver({ timeout: perTryMs, tries: 2 });
    resolver.setServers([server]);
    const start = now();
    const result = { server, ok: false, durationMs: null, ipv4: [], ipv6: [], error: null };
    const query = async (fn, field) => {
        try {
            result[field] = await withTimeout(fn(host), perTryMs * 2 + 1000, "DNS_TIMEOUT");
        } catch (err) {
            if (err.code !== "ENODATA" && !result.error) result.error = errInfo(err);
        }
    };
    await Promise.all([
        family !== 6 ? query(h => resolver.resolve4(h), "ipv4") : null,
        family !== 4 ? query(h => resolver.resolve6(h), "ipv6") : null
    ]);
    resolver.cancel();
    result.durationMs = msSince(start);
    result.ok = result.ipv4.length + result.ipv6.length > 0;
    if (result.ok) result.error = null;
    return result;
}

/* ------------------------------------------------------------------ */
/* Optional: netstat snapshot for <ip>:<port>                          */
/* ------------------------------------------------------------------ */

const TCP_STATES = /^(SYN_SENT|SYN_RECEIVED|SYN_RECV|ESTABLISHED|TIME_WAIT|CLOSE_WAIT|FIN_WAIT_1|FIN_WAIT_2|FIN_WAIT1|FIN_WAIT2|LAST_ACK|CLOSING|CLOSED|LISTENING|LISTEN)$/i;

function netstatSnapshot(address, port) {
    return new Promise(resolve => {
        const takenAt = new Date().toISOString();
        const start = now();
        const v6 = net.isIPv6(address);
        const win = process.platform === "win32";
        const args = win ? ["-ano", "-p", v6 ? "TCPv6" : "TCP"] : ["-an"];
        // Full path on Windows: PATH may not include System32 (services, shells)
        const exe = win ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "netstat.exe") : "netstat";
        const target = (v6 ? `[${address}]:${port}` : `${address}:${port}`).toLowerCase();
        execFile(exe, args, { timeout: 15000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => {
            if (err && !stdout) {
                resolve({ takenAt, durationMs: msSince(start), target, error: errInfo(err) });
                return;
            }
            const lines = String(stdout)
                .split(/\r?\n/)
                .map(l => l.trim().replace(/\s+/g, " "))
                .filter(l => l.toLowerCase().split(" ").includes(target));
            const states = {};
            for (const l of lines) {
                const state = (l.split(" ").find(t => TCP_STATES.test(t)) || "OTHER").toUpperCase();
                states[state] = (states[state] || 0) + 1;
            }
            resolve({ takenAt, durationMs: msSince(start), target, states, lines: lines.slice(0, 50) });
        });
    });
}

function statesText(snapshot) {
    if (!snapshot) return "";
    if (snapshot.error) return `netstat error ${snapshot.error.code}`;
    const entries = Object.entries(snapshot.states);
    return entries.length ? entries.map(([s, n]) => `${s} x${n}`).join(", ") : "no socket listed";
}

/* ------------------------------------------------------------------ */
/* Stage B: TCP 443 (to each resolved address)                        */
/* ------------------------------------------------------------------ */

function testTcp(address, port, timeout, netstatDelayMs = null) {
    return new Promise(resolve => {
        const start = now();
        const socket = net.connect({ host: address, port });
        let settled = false;
        // Snapshot taken while the connect is still pending: the OS socket
        // state (normally SYN_SENT) is exactly what the network team needs.
        let pendingSnapshot = null;
        const snapTimer = netstatDelayMs === null
            ? null
            : setTimeout(() => {
                if (!settled) pendingSnapshot = netstatSnapshot(address, port);
            }, netstatDelayMs);
        const done = async res => {
            if (settled) return;
            settled = true;
            clearTimeout(snapTimer);
            const durationMs = msSince(start);
            const extra = {};
            // Keep the socket open until the snapshot has been read.
            if (pendingSnapshot) extra.netstatWhileConnecting = await pendingSnapshot;
            socket.destroy();
            resolve({ address, port, durationMs, ...res, ...extra });
        };
        socket.setTimeout(timeout, () => done({ ok: false, error: { code: "TCP_CONNECT_TIMEOUT", message: `No SYN-ACK within ${timeout}ms` } }));
        socket.once("connect", () => done({ ok: true, localAddress: socket.localAddress, localPort: socket.localPort }));
        socket.once("error", err => done({ ok: false, error: errInfo(err) }));
    });
}

/* ------------------------------------------------------------------ */
/* Stage C: TLS handshake (certificate validation ON)                  */
/* ------------------------------------------------------------------ */

function rootOf(cert) {
    let c = cert;
    const seen = new Set();
    while (c && c.issuerCertificate && c.issuerCertificate !== c && !seen.has(c)) {
        seen.add(c);
        c = c.issuerCertificate;
    }
    return c;
}

function testTls(host, address, port, timeout, caMode) {
    return new Promise(resolve => {
        const start = now();
        const options = {
            host: address,
            port,
            servername: host,
            rejectUnauthorized: true,
            ALPNProtocols: ["http/1.1"]
        };
        if (caMode === "bundled" && typeof tls.getCACertificates === "function") {
            options.ca = tls.getCACertificates("bundled");
        }
        const socket = tls.connect(options);
        let settled = false;
        const done = res => {
            if (settled) return;
            settled = true;
            socket.destroy();
            resolve({ address, caMode, durationMs: msSince(start), ...res });
        };
        socket.setTimeout(timeout, () => done({ ok: false, error: { code: "TLS_HANDSHAKE_TIMEOUT", message: `Handshake not completed within ${timeout}ms` } }));
        socket.once("secureConnect", () => {
            const cert = socket.getPeerCertificate(true) || {};
            const root = rootOf(cert) || {};
            const issuerOrg = (cert.issuer && cert.issuer.O) || "";
            const rootOrg = (root.subject && root.subject.O) || "";
            const microsoftChain = /microsoft|digicert/i.test(issuerOrg + " " + rootOrg);
            done({
                ok: true,
                protocol: socket.getProtocol(),
                cipher: socket.getCipher() && socket.getCipher().name,
                certificateValid: socket.authorized,
                subjectCN: cert.subject && cert.subject.CN,
                issuer: `${issuerOrg} / ${(cert.issuer && cert.issuer.CN) || ""}`.trim(),
                root: `${rootOrg} / ${(root.subject && root.subject.CN) || ""}`.trim(),
                validTo: cert.valid_to,
                tlsInspectionSuspected: !microsoftChain
            });
        });
        socket.once("error", err => done({ ok: false, certificateValid: false, error: errInfo(err) }));
    });
}

/* ------------------------------------------------------------------ */
/* Stage D: HTTPS (safe, unauthenticated GET /)                        */
/* ------------------------------------------------------------------ */

function testHttps(host, port, timeout, family, address = null) {
    return new Promise(resolve => {
        const start = now();
        const req = https.request(
            {
                // With --ip the connection goes to that IP; SNI, the Host
                // header and certificate verification still use the hostname.
                host: address || host,
                port,
                path: "/",
                method: "GET",
                servername: host,
                family: address ? undefined : family || undefined,
                agent: false, // fresh connection every time: no pooled sockets
                rejectUnauthorized: true,
                headers: { Host: host, "User-Agent": "network-diagnostics/1.0", Connection: "close" },
                timeout
            },
            res => {
                res.resume();
                res.on("end", () => {
                    const status = res.statusCode;
                    resolve({
                        ok: true, // transport succeeded
                        status,
                        durationMs: msSince(start),
                        remoteAddress: req.socket && req.socket.remoteAddress,
                        interpretation:
                            status < 400
                                ? "Transport OK - service responded"
                                : status === 401 || status === 403 || status === 404 || status === 405
                                    ? "Transport OK - application-level response (expected without credentials)"
                                    : status === 429
                                        ? "Transport OK - service throttling (429)"
                                        : status >= 500
                                            ? "Transport OK - service/gateway error (5xx)"
                                            : "Transport OK - HTTP error"
                    });
                });
            }
        );
        req.on("timeout", () => req.destroy(Object.assign(new Error(`No HTTP response within ${timeout}ms`), { code: "HTTPS_TIMEOUT" })));
        req.on("error", err => resolve({ ok: false, status: null, durationMs: msSince(start), error: errInfo(err) }));
        req.end();
    });
}

/* ------------------------------------------------------------------ */
/* One attempt                                                        */
/* ------------------------------------------------------------------ */

async function runAttempt(n, ctx) {
    const { host, port, timeout, family } = ctx;
    const startedAt = new Date().toISOString();

    // Optional: same name through other DNS servers (informational). Done
    // before the timed path so it does not distort end-to-end timings.
    const publicDns = [];
    for (const server of ctx.dnsServers) {
        publicDns.push(await testDnsServer(host, server, family, timeout));
    }

    const attemptStart = now();

    const record = {
        timestamp: startedAt,
        attempt: n,
        retryCount: 0, // diagnostics never retry: each attempt is independent
        serverHostname: os.hostname(),
        sourceIp: null,
        destinationHost: host,
        destinationPort: port,
        resolvedIps: [],
        testedIps: [],
        destinationIpSource: ctx.ips.length ? "--ip override" : "DNS",
        dns: null,
        publicDns,
        tcp: [],
        netstatAfterTcpFailure: null,
        tls: null,
        tlsBundledCaOnly: null,
        https: null,
        totalDurationMs: null,
        result: "FAIL",
        failedStage: null,
        errorCode: null
    };

    // A. DNS
    record.dns = await testDns(host, family, timeout);
    record.resolvedIps = record.dns.addresses.map(a => a.address);

    // With --ip the DNS result is still recorded but does not stop the test
    if (!record.dns.ok && !ctx.ips.length) {
        record.failedStage = "DNS";
        record.errorCode = record.dns.error && record.dns.error.code;
        record.totalDurationMs = msSince(attemptStart);
        return record;
    }

    // B. TCP to each resolved address, or to the --ip list (nothing hardcoded)
    record.testedIps = ctx.ips.length ? [...ctx.ips] : record.resolvedIps;
    for (const address of record.testedIps) {
        record.tcp.push(await testTcp(address, port, timeout, ctx.netstat ? ctx.netstatDelay : null));
    }
    const tcpOk = record.tcp.find(t => t.ok);
    record.sourceIp = tcpOk ? tcpOk.localAddress : null;
    if (!tcpOk) {
        record.failedStage = "TCP";
        record.errorCode = record.tcp[0] && record.tcp[0].error && record.tcp[0].error.code;
        // Other sockets to the same destination (e.g. the application's)
        if (ctx.netstat && record.testedIps.length) {
            record.netstatAfterTcpFailure = await netstatSnapshot(record.testedIps[0], port);
        }
        record.totalDurationMs = msSince(attemptStart);
        return record;
    }

    // C. TLS (as the app runs: current process CA store)
    record.tls = await testTls(host, tcpOk.address, port, timeout, "process");
    // Same handshake with Node's bundled Mozilla CA list only, to show what
    // happens when the app is started WITHOUT --use-system-ca (e.g. pm2).
    if (typeof tls.getCACertificates === "function") {
        const bundled = await testTls(host, tcpOk.address, port, timeout, "bundled");
        record.tlsBundledCaOnly = {
            ok: bundled.ok,
            errorCode: bundled.error ? bundled.error.code : null
        };
    }
    if (!record.tls.ok) {
        record.failedStage = "TLS";
        record.errorCode = record.tls.error && record.tls.error.code;
        record.totalDurationMs = msSince(attemptStart);
        return record;
    }

    // D. HTTPS through the hostname (fresh connection)
    record.https = await testHttps(host, port, timeout, family, ctx.ips.length ? tcpOk.address : null);
    if (!record.https.ok) {
        record.failedStage = "HTTPS";
        record.errorCode = record.https.error && record.https.error.code;
        record.totalDurationMs = msSince(attemptStart);
        return record;
    }

    record.result = "PASS";
    record.totalDurationMs = msSince(attemptStart);
    return record;
}

/* ------------------------------------------------------------------ */
/* Statistics + output                                                */
/* ------------------------------------------------------------------ */

function stats(values) {
    const v = values.filter(x => typeof x === "number").sort((a, b) => a - b);
    if (!v.length) return { count: 0, avg: null, min: null, max: null, p95: null };
    const sum = v.reduce((a, b) => a + b, 0);
    return {
        count: v.length,
        avg: Math.round(sum / v.length),
        min: v[0],
        max: v[v.length - 1],
        p95: v[Math.min(v.length - 1, Math.ceil(v.length * 0.95) - 1)]
    };
}

function pct(ok, total) {
    return total ? `${((ok / total) * 100).toFixed(1)}%` : "n/a";
}

function attemptLine(r) {
    const dns = r.dns.ok ? `DNS OK ${r.dns.durationMs}ms [${r.resolvedIps.join(", ")}]` : `DNS FAIL ${r.dns.error && r.dns.error.code}`;
    const pub = (r.publicDns || [])
        .map(p => (p.ok ? `DNS@${p.server} OK ${p.durationMs}ms [${[...p.ipv4, ...p.ipv6].join(", ")}]` : `DNS@${p.server} FAIL ${p.error && p.error.code}`))
        .map(s => ` | ${s}`)
        .join("");
    const tcp = r.tcp.length
        ? r.tcp
            .map(t => {
                const base = t.ok ? `TCP ${t.address} OK ${t.durationMs}ms` : `TCP ${t.address} FAIL ${t.error.code} ${t.durationMs}ms`;
                return t.netstatWhileConnecting ? `${base} (netstat while pending: ${statesText(t.netstatWhileConnecting)})` : base;
            })
            .join("; ")
        : "TCP -";
    const tlsPart = r.tls ? (r.tls.ok ? `TLS ${r.tls.protocol} OK ${r.tls.durationMs}ms` : `TLS FAIL ${r.tls.error.code}`) : "TLS -";
    const httpsPart = r.https ? (r.https.ok ? `HTTPS ${r.https.status} ${r.https.durationMs}ms` : `HTTPS FAIL ${r.https.error.code} ${r.https.durationMs}ms`) : "HTTPS -";
    const after = r.netstatAfterTcpFailure ? ` | netstat after failure: ${statesText(r.netstatAfterTcpFailure)}` : "";
    return `#${String(r.attempt).padStart(3)} ${r.timestamp} ${r.result.padEnd(4)} | ${dns}${pub} | ${tcp} | ${tlsPart} | ${httpsPart}${after}`;
}

function buildSummary(records, ctx) {
    const total = records.length;
    const passed = records.filter(r => r.result === "PASS").length;
    const dnsOk = records.filter(r => r.dns && r.dns.ok).length;
    const tcpAll = records.flatMap(r => r.tcp);
    const tcpOk = tcpAll.filter(t => t.ok).length;
    const tlsTried = records.filter(r => r.tls);
    const tlsOk = tlsTried.filter(r => r.tls.ok).length;
    const httpsTried = records.filter(r => r.https);
    const httpsOk = httpsTried.filter(r => r.https.ok).length;
    const firstTls = records.find(r => r.tls && r.tls.ok);
    const bundled = records.filter(r => r.tlsBundledCaOnly);
    const bundledOk = bundled.filter(r => r.tlsBundledCaOnly.ok).length;

    const failures = records
        .filter(r => r.result !== "PASS")
        .map(r => ({ timestamp: r.timestamp, attempt: r.attempt, stage: r.failedStage, errorCode: r.errorCode }));
    const tcpFailures = tcpAll.filter(t => !t.ok).map(t => ({ address: t.address, errorCode: t.error.code, durationMs: t.durationMs }));

    // Optional: public / alternative DNS comparison
    const sameSet = (a, b) => a.length === b.length && [...a].sort().join() === [...b].sort().join();
    const publicDns = (ctx.dnsServers || []).map(server => {
        const rows = records
            .map(r => ({ r, p: (r.publicDns || []).find(x => x.server === server) }))
            .filter(x => x.p);
        const okRows = rows.filter(x => x.p.ok);
        const systemV4 = x => (x.r.dns && x.r.dns.addresses ? x.r.dns.addresses.filter(a => a.family === 4).map(a => a.address) : []);
        return {
            server,
            ok: okRows.length,
            total: rows.length,
            successRate: pct(okRows.length, rows.length),
            durationMs: stats(okRows.map(x => x.p.durationMs)),
            distinctIps: [...new Set(okRows.flatMap(x => [...x.p.ipv4, ...x.p.ipv6]))],
            sameIpv4AsSystemDns: `${okRows.filter(x => systemV4(x).length && sameSet(x.p.ipv4, systemV4(x))).length}/${okRows.length}`,
            errors: rows.filter(x => !x.p.ok).reduce((acc, x) => {
                const k = (x.p.error && x.p.error.code) || "NO_ANSWER";
                acc[k] = (acc[k] || 0) + 1;
                return acc;
            }, {})
        };
    });

    // Optional: netstat evidence for failed / slow connects
    const pendingSnaps = tcpAll.filter(t => t.netstatWhileConnecting);
    const mergeStates = snaps => snaps.reduce((acc, s) => {
        const entries = s.states ? Object.entries(s.states) : [];
        if (!entries.length) acc[s.error ? "NETSTAT_ERROR" : "NO_SOCKET_LISTED"] = (acc[s.error ? "NETSTAT_ERROR" : "NO_SOCKET_LISTED"] || 0) + 1;
        entries.forEach(([k, n]) => (acc[k] = (acc[k] || 0) + n));
        return acc;
    }, {});
    const netstat = ctx.netstat
        ? {
            snapshotsWhileConnecting: pendingSnaps.length,
            statesWhileConnecting: mergeStates(pendingSnaps.map(t => t.netstatWhileConnecting)),
            snapshotsAfterTcpFailure: records.filter(r => r.netstatAfterTcpFailure).length,
            statesAfterTcpFailure: mergeStates(records.filter(r => r.netstatAfterTcpFailure).map(r => r.netstatAfterTcpFailure))
        }
        : null;

    return {
        event: "summary",
        generatedAt: new Date().toISOString(),
        serverHostname: os.hostname(),
        sourceIp: (records.find(r => r.sourceIp) || {}).sourceIp || null,
        destinationHost: ctx.host,
        hostSource: ctx.hostSource,
        destinationPort: ctx.port,
        destinationIpSource: ctx.ips && ctx.ips.length ? "--ip override" : "DNS",
        testedIps: [...new Set(tcpAll.map(t => t.address))],
        publicDns,
        netstat,
        nodeVersion: process.version,
        useSystemCa: process.execArgv.includes("--use-system-ca"),
        proxyEnvironment: ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY"].filter(k => process.env[k] || process.env[k.toLowerCase()]),
        attempts: total,
        passed,
        failed: total - passed,
        successRate: pct(passed, total),
        dns: { ok: dnsOk, total, successRate: pct(dnsOk, total), durationMs: stats(records.map(r => r.dns && r.dns.durationMs)), distinctIps: [...new Set(records.flatMap(r => r.resolvedIps))] },
        tcp: { ok: tcpOk, total: tcpAll.length, successRate: pct(tcpOk, tcpAll.length), durationMs: stats(tcpAll.filter(t => t.ok).map(t => t.durationMs)), failures: tcpFailures },
        tls: {
            ok: tlsOk,
            total: tlsTried.length,
            successRate: pct(tlsOk, tlsTried.length),
            durationMs: stats(tlsTried.filter(r => r.tls.ok).map(r => r.tls.durationMs)),
            protocol: firstTls ? firstTls.tls.protocol : null,
            certificateIssuer: firstTls ? firstTls.tls.issuer : null,
            certificateRoot: firstTls ? firstTls.tls.root : null,
            tlsInspectionSuspected: firstTls ? firstTls.tls.tlsInspectionSuspected : null,
            validatesWithBundledCaOnly: bundled.length ? `${bundledOk}/${bundled.length}` : "not tested"
        },
        https: {
            ok: httpsOk,
            total: httpsTried.length,
            successRate: pct(httpsOk, httpsTried.length),
            durationMs: stats(httpsTried.filter(r => r.https.ok).map(r => r.https.durationMs)),
            statuses: httpsTried.reduce((acc, r) => {
                const k = r.https.ok ? String(r.https.status) : r.https.error.code;
                acc[k] = (acc[k] || 0) + 1;
                return acc;
            }, {})
        },
        endToEndDurationMs: stats(records.filter(r => r.result === "PASS").map(r => r.totalDurationMs)),
        failures
    };
}

function printSummary(s) {
    const line = "=".repeat(78);
    const fmt = d => (d.count ? `avg ${d.avg}ms | min ${d.min}ms | max ${d.max}ms | p95 ${d.p95}ms` : "n/a");
    const out = [
        line,
        " NETWORK DIAGNOSTICS SUMMARY",
        line,
        ` Server            : ${s.serverHostname}   Source IP: ${s.sourceIp || "n/a"}`,
        ` Destination       : ${s.destinationHost}:${s.destinationPort}  (${s.hostSource})`,
        ` Node              : ${s.nodeVersion}   --use-system-ca: ${s.useSystemCa}   proxy env: ${s.proxyEnvironment.join(",") || "none"}`,
        ` Attempts          : ${s.attempts}   PASS ${s.passed}   FAIL ${s.failed}   success rate ${s.successRate}`,
        line,
        ` DNS   ${s.dns.successRate.padStart(7)} (${s.dns.ok}/${s.dns.total})   ${fmt(s.dns.durationMs)}`,
        `       resolved IPs seen: ${s.dns.distinctIps.join(", ") || "none"}`,
        ...s.publicDns.map(p =>
            ` DNS@${p.server.padEnd(15)} ${p.successRate.padStart(7)} (${p.ok}/${p.total})   ${fmt(p.durationMs)}\n` +
            `       IPs: ${p.distinctIps.join(", ") || "none"}   same IPv4 as server DNS: ${p.sameIpv4AsSystemDns}` +
            (Object.keys(p.errors).length ? `   errors: ${JSON.stringify(p.errors)}` : "")
        ),
        ` TCP   ${s.tcp.successRate.padStart(7)} (${s.tcp.ok}/${s.tcp.total})   ${fmt(s.tcp.durationMs)}`,
        `       tested IPs (${s.destinationIpSource}): ${s.testedIps.join(", ") || "none"}`,
        ...(s.netstat
            ? [
                `       netstat while connect pending: ${s.netstat.snapshotsWhileConnecting} snapshot(s) ${JSON.stringify(s.netstat.statesWhileConnecting)}`,
                `       netstat after TCP failure   : ${s.netstat.snapshotsAfterTcpFailure} snapshot(s) ${JSON.stringify(s.netstat.statesAfterTcpFailure)}`
            ]
            : []),
        ` TLS   ${s.tls.successRate.padStart(7)} (${s.tls.ok}/${s.tls.total})   ${fmt(s.tls.durationMs)}`,
        `       protocol ${s.tls.protocol || "n/a"} | issuer: ${s.tls.certificateIssuer || "n/a"}`,
        `       root: ${s.tls.certificateRoot || "n/a"}`,
        `       TLS inspection suspected: ${s.tls.tlsInspectionSuspected}   validates with Node bundled CAs only: ${s.tls.validatesWithBundledCaOnly}`,
        ` HTTPS ${s.https.successRate.padStart(7)} (${s.https.ok}/${s.https.total})   ${fmt(s.https.durationMs)}`,
        `       results: ${JSON.stringify(s.https.statuses)}`,
        ` End-to-end (PASS) : ${fmt(s.endToEndDurationMs)}`,
        line
    ];
    if (s.failures.length) {
        out.push(" FAILURES:");
        s.failures.forEach(f => out.push(`   ${f.timestamp}  attempt ${f.attempt}  stage ${f.stage}  code ${f.errorCode}`));
        out.push(line);
    }
    console.log(out.join("\n"));
}

/* ------------------------------------------------------------------ */
/* Main                                                               */
/* ------------------------------------------------------------------ */

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const target = await resolveTargetHost(args.host);
    const ctx = { ...args, host: target.host, hostSource: target.source };

    fs.mkdirSync(LOG_DIR, { recursive: true });
    const logFile = path.join(LOG_DIR, `network-diagnostics-${localDate()}.log`);
    const append = obj => fs.appendFileSync(logFile, JSON.stringify(obj) + "\n", "utf8");

    const runId = new Date().toISOString();
    append({ event: "run_start", runId, timestamp: runId, serverHostname: os.hostname(), destinationHost: ctx.host, destinationPort: ctx.port, attempts: ctx.attempts, intervalMs: ctx.interval, timeoutMs: ctx.timeout, family: ctx.family, nodeVersion: process.version, useSystemCa: process.execArgv.includes("--use-system-ca"), dnsServers: ctx.dnsServers, ipOverride: ctx.ips, netstat: ctx.netstat, netstatDelayMs: ctx.netstatDelay });

    console.log(`Testing ${ctx.host}:${ctx.port} - ${ctx.attempts} attempt(s), ${ctx.interval}ms apart (no ICMP; DNS/TCP/TLS/HTTPS only)`);
    if (ctx.ips.length) console.log(`Destination IP override (--ip): ${ctx.ips.join(", ")} - TLS still verified against ${ctx.host}`);
    if (ctx.dnsServers.length) console.log(`Also resolving through DNS server(s): ${ctx.dnsServers.join(", ")}`);
    if (ctx.netstat) console.log(`netstat capture: while a connect is pending > ${ctx.netstatDelay}ms and after each TCP failure`);
    console.log(`Log file: ${logFile}\n`);

    const records = [];
    for (let i = 1; i <= ctx.attempts; i++) {
        const r = await runAttempt(i, ctx);
        records.push(r);
        append({ event: "attempt", runId, ...r });
        if (!ctx.quiet) console.log(attemptLine(r));
        if (i < ctx.attempts) await sleep(ctx.interval);
    }

    const summary = buildSummary(records, ctx);
    append({ ...summary, runId });
    console.log("");
    printSummary(summary);
    console.log(`\nDetailed JSON log: ${logFile}`);

    process.exitCode = summary.failed > 0 ? 1 : 0;
}

if (require.main === module) {
    main().catch(err => {
        console.error("Diagnostics crashed:", err && err.message);
        process.exitCode = 3;
    });
}

module.exports = { stats, buildSummary, parseArgs };
