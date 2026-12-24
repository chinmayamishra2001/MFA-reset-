/*
 * =====================================================================
 * Daily report model
 * =====================================================================
 *
 * Builds the report for one local day purely from what the application
 * already logged (read-only):
 *
 *   app.log / audit.log / error.log  business events (logger.js)
 *   network.log                      every outbound HTTPS attempt
 *   monitoring.log                   API requests + Dataverse status writes
 *
 * Nothing is guessed:
 *   - a destination IP is "verified" only when a TCP connection to it was
 *     established (socket.remoteAddress). The DNS-resolved address used for
 *     a failed attempt is shown separately as "attempted (not connected)".
 *   - a value that was not logged is reported as not available.
 *   - the MFA reset itself runs in Power Automate; the application only
 *     knows whether Power Automate ACCEPTED the request.
 */

const os = require("os");
const { readDay } = require("./logReader");

const PHONE_FIELD = "Phone";

function maskPhone(phone) {
    const digits = String(phone || "").replace(/\D/g, "");
    return digits.length >= 4 ? `••••${digits.slice(-4)}` : (digits ? "••••" : "");
}

function percentile(values, p) {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

function component(operation) {
    const op = String(operation || "").toUpperCase();
    if (op.includes("POWER AUTOMATE")) return "Power Automate";
    if (op.includes("DATAVERSE") || op.includes("PENDING")) return "Dataverse";
    if (op.includes("KEEP-WARM")) return "Keep-warm (Power Platform)";
    if (op.includes("DAILY REPORT")) return "Daily report flow";
    return op || "Other";
}

function networkCategory(event) {
    const code = String(event.errorCode || "");
    if (event.phase === "dns") return "DNS resolution";
    if (event.phase === "response-timeout" || /TIMEOUT|TIMEDOUT/.test(code)) {
        return event.phase === "tcp" ? "TCP connection timeout"
            : event.phase === "tls" ? "TLS handshake timeout"
            : "Request timeout";
    }
    if (event.phase === "tcp") return "TCP connection failure";
    if (event.phase === "tls") return "TLS/SSL handshake failure";
    if (event.phase === "http") return "HTTPS request failure (HTTP status)";
    return "Network connectivity error";
}

function attemptedAddresses(event) {
    const set = new Set();
    if (event.resolvedAddress) set.add(event.resolvedAddress);
    if (Array.isArray(event.dualStackAttempts)) {
        for (const a of event.dualStackAttempts) if (a && a.address) set.add(a.address);
    }
    return [...set];
}

function serverInterfaces() {
    try {
        return Object.entries(os.networkInterfaces())
            .flatMap(([name, list]) => (list || [])
                .filter(i => !i.internal && (i.family === "IPv4" || i.family === 4 || i.family === "IPv6" || i.family === 6))
                .filter(i => !String(i.address).toLowerCase().startsWith("fe80"))
                .map(i => ({ interface: name, address: i.address, family: String(i.family).replace(/^(\d)$/, "IPv$1") })));
    } catch {
        return [];
    }
}

/* ------------------------------------------------------------------ */
/* Transactions                                                        */
/* ------------------------------------------------------------------ */

function newTransaction(ticketId) {
    return {
        ticketId,
        phoneRaw: null,
        userName: null,
        firstSeen: null,
        lastSeen: null,
        requests: [],          // send-confirmation API calls
        duplicates: 0,
        numberFound: false,
        sendAttempted: false,
        statuses: [],          // Dataverse writes { status, outcome, time, reason }
        reply: null,
        replyAt: null,
        lateReply: false,
        approved: false,
        rejected: false,
        expired: false,
        paNotified: false,
        paConfirmation: null,
        paFailed: null,
        failures: [],          // { category, reason, time }
        notes: []
    };
}

function touch(tx, time) {
    if (!time) return;
    if (!tx.firstSeen || time < tx.firstSeen) tx.firstSeen = time;
    if (!tx.lastSeen || time > tx.lastSeen) tx.lastSeen = time;
}

function statusSucceeded(tx, status) {
    return tx.statuses.some(s => s.status === status && s.outcome === "success");
}

function finalise(tx, monitoringActive) {
    const ok = r => r.statusCode >= 200 && r.statusCode < 300;
    // Without monitoring.log (days before it was deployed) the only evidence
    // is "Sending Confirmation Request", logged just before the send.
    const whatsappSent = statusSucceeded(tx, "WhatsApp Sent") ||
        (tx.sendAttempted && (!monitoringActive || tx.requests.some(ok) || tx.reply !== null));
    tx.whatsappSent = whatsappSent;
    tx.confirmationReceived = tx.reply !== null && tx.reply !== "";
    tx.freshdeskReceived = tx.requests.some(ok);

    // A write that failed and was later delivered (outbox retry) is not
    // a failure of the ticket.
    const dvFailures = tx.statuses.filter(s => s.outcome === "failed" && !statusSucceeded(tx, s.status))
        .filter((s, i, all) => all.findIndex(x => x.status === s.status) === i);
    for (const f of dvFailures) {
        tx.failures.push({
            category: "Dataverse",
            reason: `Dataverse sync failed (status "${f.status}")${f.reason ? `: ${f.reason}` : ""}`,
            time: f.time
        });
    }

    for (const r of tx.requests) {
        if (r.aborted) {
            tx.failures.push({
                category: "Timeout",
                reason: "Freshdesk closed the request before the application answered (caller timeout)" +
                    (whatsappSent ? "; the WhatsApp message was still sent afterwards" : ""),
                time: r.time
            });
        } else if (r.statusCode === 400) {
            tx.failures.push({
                category: "Freshdesk request",
                reason: `Request rejected (HTTP 400)${r.invalidFields && r.invalidFields.length ? `: invalid ${r.invalidFields.join(", ")}` : ""}`,
                time: r.time
            });
        } else if (r.statusCode === 401 || r.statusCode === 403) {
            tx.failures.push({ category: "Freshdesk request", reason: `Authentication failed (HTTP ${r.statusCode})`, time: r.time });
        } else if (r.statusCode === 429) {
            tx.failures.push({ category: "Freshdesk request", reason: "Rate limit reached (HTTP 429)", time: r.time });
        } else if (r.statusCode >= 500) {
            let reason;
            let category;
            if (dvFailures.length) {
                category = "Dataverse";
                reason = null; // already listed above
            } else if (tx.numberFound && tx.sendAttempted && !whatsappSent) {
                category = "WhatsApp delivery";
                reason = "WhatsApp message could not be sent (HTTP 500)";
            } else if (!tx.numberFound) {
                category = "WhatsApp delivery";
                reason = "WhatsApp client not ready or number lookup failed (HTTP 500)";
            } else {
                category = "Application";
                reason = `Unexpected application error (HTTP ${r.statusCode})`;
            }
            if (reason) tx.failures.push({ category, reason, time: r.time });
        }
    }

    if (tx.paFailed && !tx.paNotified) {
        tx.failures.push({ category: "Power Automate", reason: tx.paFailed.reason, time: tx.paFailed.time });
    }

    // Number lookup succeeded but the flow stopped before "Sending
    // Confirmation Request": in the code the only step in between is the
    // "Pending" Dataverse write, so it did not complete.
    if (tx.numberFound && !tx.sendAttempted && !tx.failures.length && !statusSucceeded(tx, "Pending")) {
        tx.failures.push({
            category: "Dataverse",
            reason: "Stopped after the WhatsApp number lookup: the 'Pending' status was not saved (Dataverse write failed or the application stopped)",
            time: tx.lastSeen
        });
    }

    // Final status (most decisive outcome first)
    let status;
    let outcome;
    if (tx.approved && tx.paNotified) {
        status = "Approved - reset handed to Power Automate";
        outcome = "success";
    } else if (tx.approved && tx.paFailed) {
        status = "Approved - Power Automate trigger failed";
        outcome = "failed";
    } else if (tx.approved) {
        status = "Approved - Power Automate result not logged";
        outcome = "failed";
    } else if (tx.rejected) {
        status = "Rejected by user";
        outcome = "rejected";
    } else if (tx.expired) {
        status = tx.lateReply ? "Expired (user replied after expiry)" : "Expired";
        outcome = "expired";
    } else if (tx.failures.some(f => f.category === "Invalid phone")) {
        status = "Not sent - invalid phone / no WhatsApp";
        outcome = "failed";
    } else if (whatsappSent) {
        status = tx.confirmationReceived ? "Reply received - no decision logged" : "WhatsApp sent - no reply recorded";
        outcome = "no_reply";
    } else if (tx.failures.length) {
        status = "Failed";
        outcome = "failed";
    } else {
        status = "Received - no further activity logged";
        outcome = "no_reply";
    }
    tx.status = status;
    tx.outcome = outcome;

    // Most relevant reason: last failure, else none
    const lastFailure = [...tx.failures].sort((a, b) => (a.time || 0) - (b.time || 0)).pop();
    tx.reason = lastFailure ? lastFailure.reason : (outcome === "no_reply" ? "No user decision recorded on this day" : "");
    return tx;
}

function buildTransactions(day) {
    const txs = new Map();
    const untracked = [];   // failures that have no (valid) ticket ID
    const appErrors = [];   // application-level errors
    const whatsappClient = { ready: 0, authenticated: 0, disconnected: [], authFailures: [], initFailures: [], stateChanges: 0 };

    const get = id => {
        const key = String(id);
        if (!txs.has(key)) txs.set(key, newTransaction(key));
        return txs.get(key);
    };

    for (const b of day.blocks) {
        const f = b.fields;
        const ticketId = f.TicketID && /^[0-9A-Za-z-]{1,30}$/.test(f.TicketID) ? f.TicketID : null;
        const tx = ticketId ? get(ticketId) : null;
        if (tx) {
            touch(tx, b.time);
            if (f[PHONE_FIELD] && /\d{4,}/.test(f[PHONE_FIELD]) && !f[PHONE_FIELD].includes("•")) tx.phoneRaw = f[PHONE_FIELD];
            if (f.User) tx.userName = f.User;
        }

        switch (b.title) {
            case "WhatsApp Number Found":
                if (tx) tx.numberFound = true;
                break;
            case "Sending Confirmation Request":
                if (tx) tx.sendAttempted = true;
                break;
            case "Duplicate Confirmation Request Ignored":
                if (tx) tx.duplicates += 1;
                break;
            case "Phone Number Without Country Code":
                if (tx) tx.failures.push({ category: "Invalid phone", reason: "Phone number has no country code (not sent, to avoid messaging the wrong person)", time: b.time });
                else untracked.push({ time: b.time, category: "Invalid phone", reason: "Phone number has no country code" });
                break;
            case "Invalid WhatsApp Number":
                if (tx) tx.failures.push({ category: "Invalid phone", reason: "No WhatsApp account for this number", time: b.time });
                else untracked.push({ time: b.time, category: "Invalid phone", reason: `No WhatsApp account for ${maskPhone(f[PHONE_FIELD])}` });
                break;
            case "MFA Reply Received":
                if (tx) {
                    tx.reply = f.Reply ?? "";
                    tx.replyAt = b.time;
                }
                break;
            case "MFA Reply After Expiry":
                if (tx) {
                    tx.expired = true;
                    tx.lateReply = true;
                }
                break;
            case "MFA APPROVED":
                if (tx) tx.approved = true;
                break;
            case "MFA REJECTED":
                if (tx) tx.rejected = true;
                break;
            case "MFA EXPIRED":
            case "Pending Ticket Expired Successfully":
                if (tx) tx.expired = true;
                break;
            case "Power Automate Notified":
                if (tx) {
                    tx.paNotified = true;
                    tx.paConfirmation = f.Confirmation || null;
                }
                break;
            case "Power Automate Notification Failed": {
                const reason = `Power Automate trigger failed: ${[f.Phase && `phase=${f.Phase}`, f.Code, f.HttpStatus && `HTTP ${f.HttpStatus}`, f.Error].filter(Boolean).join(" | ")}`;
                if (tx) tx.paFailed = { reason, time: b.time };
                else untracked.push({ time: b.time, category: "Power Automate", reason });
                break;
            }
            case "Individual Ticket Processing Failed":
            case "Expiry Date Missing":
            case "Invalid Expiry Date":
                if (tx) tx.failures.push({ category: "Application", reason: `${b.title}${f.Error || f.Message ? `: ${f.Error || f.Message}` : ""}`, time: b.time });
                break;
            case "Message Handler Failed":
            case "Pending Ticket Recovery Failed":
            case "Failure Notice Not Sent":
                appErrors.push({
                    time: b.time,
                    title: b.title,
                    category: /Dataverse|DATAVERSE|PENDING/i.test(`${f.Operation || ""} ${f.Message || ""}`) || f.Phase ? "Dataverse" : "Application",
                    reason: [f.Message, f.Code, f.Phase && `phase=${f.Phase}`, f.HttpStatus && `HTTP ${f.HttpStatus}`].filter(Boolean).join(" | ") || "(no detail logged)"
                });
                break;
            case "WhatsApp Client Ready":
                whatsappClient.ready += 1;
                break;
            case "WhatsApp Authenticated":
                whatsappClient.authenticated += 1;
                break;
            case "WhatsApp Disconnected":
                whatsappClient.disconnected.push({ time: b.time, reason: f.Reason || Object.values(f).join(" ") || "" });
                break;
            case "WhatsApp Authentication Failed":
                whatsappClient.authFailures.push({ time: b.time, reason: f.Message || f.Error || "" });
                break;
            case "WhatsApp Initialization Failed":
                whatsappClient.initFailures.push({ time: b.time, reason: f.Message || "" });
                appErrors.push({ time: b.time, title: b.title, category: "WhatsApp delivery", reason: f.Message || "" });
                break;
            case "WhatsApp State Changed":
                whatsappClient.stateChanges += 1;
                break;
            default:
                break;
        }
    }

    // monitoring.log: API requests and Dataverse status writes
    const apiRequests = [];
    for (const e of day.monitoring) {
        const time = e.timestamp ? new Date(e.timestamp) : null;
        if (e.type === "http_request") {
            apiRequests.push({ ...e, time });
            if (e.path === "/api/send-confirmation") {
                if (e.ticketId) {
                    const tx = get(e.ticketId);
                    touch(tx, time);
                    tx.requests.push({ time, statusCode: e.statusCode, aborted: Boolean(e.aborted), invalidFields: e.invalidFields, durationMs: e.durationMs });
                } else if (e.aborted || e.statusCode >= 400) {
                    untracked.push({
                        time,
                        category: e.aborted ? "Timeout" : "Freshdesk request",
                        reason: e.aborted
                            ? "Caller closed the request before a response"
                            : `send-confirmation rejected (HTTP ${e.statusCode})${e.invalidFields && e.invalidFields.length ? `: invalid ${e.invalidFields.join(", ")}` : ""}; no valid ticket ID`
                    });
                }
            }
        } else if (e.type === "dataverse_sync" && e.ticketId) {
            const tx = get(e.ticketId);
            touch(tx, time);
            tx.statuses.push({
                status: e.status,
                outcome: e.outcome,
                time,
                operationId: e.operationId,
                reason: [e.phase && `phase=${e.phase}`, e.code, e.httpStatus && e.outcome !== "success" ? `HTTP ${e.httpStatus}` : null, e.reason].filter(Boolean).join(" | ")
            });
            if (e.outcome === "success") {
                if (e.status === "Expired") tx.expired = true;
                if (e.status === "Approved") tx.approved = true;
                if (e.status === "Rejected") tx.rejected = true;
            }
        }
    }

    // Transactions that only appear through a duplicate / auth noise and
    // never had a send-confirmation call are still reported.
    const monitoringActive = day.monitoring.length > 0;
    const list = [...txs.values()].map(tx => finalise(tx, monitoringActive)).sort((a, b) => (a.firstSeen || 0) - (b.firstSeen || 0));
    return { transactions: list, untracked, appErrors, whatsappClient, apiRequests };
}

/* ------------------------------------------------------------------ */
/* Network                                                             */
/* ------------------------------------------------------------------ */

function buildNetwork(day, transactions) {
    const opToTicket = new Map();
    for (const tx of transactions) {
        for (const s of tx.statuses) if (s.operationId) opToTicket.set(s.operationId, tx.ticketId);
    }

    const errors = [];
    const endpoints = new Map();
    const verifiedSources = new Set();

    for (const e of day.network) {
        if (!e || (e.event !== "http_request" && e.event !== "keep_warm")) continue;
        const key = `${component(e.operation)}|${e.host}:${e.port}`;
        if (!endpoints.has(key)) {
            endpoints.set(key, {
                component: component(e.operation),
                host: e.host,
                port: e.port,
                attempts: 0,
                success: 0,
                retries: 0,
                finalFailures: 0,
                durations: [],
                verifiedIps: new Set(),
                sourceIps: new Set()
            });
        }
        const ep = endpoints.get(key);
        ep.attempts += 1;
        if (e.remoteAddress) ep.verifiedIps.add(e.remoteAddress);
        if (e.localAddress) {
            ep.sourceIps.add(e.localAddress);
            verifiedSources.add(e.localAddress);
        }

        if (e.outcome === "success") {
            ep.success += 1;
            if (typeof e.durationMs === "number" && e.event === "http_request") ep.durations.push(e.durationMs);
            continue;
        }

        if (e.outcome === "retrying") ep.retries += 1;
        if (e.outcome === "failed") ep.finalFailures += 1;

        errors.push({
            time: e.timestamp ? new Date(e.timestamp) : null,
            component: component(e.operation),
            operation: e.operation || "",
            category: networkCategory(e),
            outcome: e.outcome === "failed" ? (e.event === "keep_warm" ? "failed (keep-warm)" : "failed (final)") : "retried",
            host: e.host || "",
            port: e.port || "",
            destinationVerified: e.remoteAddress || null,
            destinationAttempted: e.remoteAddress ? [] : attemptedAddresses(e),
            source: e.localAddress || null,
            phase: e.phase || "",
            errorCode: e.errorCode || "",
            httpStatus: e.status || null,
            message: e.errorMessage || e.note || "",
            attempt: e.attempt && e.maxAttempts ? `${e.attempt}/${e.maxAttempts}` : "",
            durationMs: e.durationMs ?? null,
            stopReason: e.stopReason || "",
            ticketId: opToTicket.get(e.operationId) || null
        });
    }

    const endpointList = [...endpoints.values()].map(ep => ({
        component: ep.component,
        host: ep.host,
        port: ep.port,
        attempts: ep.attempts,
        success: ep.success,
        retries: ep.retries,
        finalFailures: ep.finalFailures,
        successRate: ep.attempts ? Math.round((ep.success / ep.attempts) * 1000) / 10 : null,
        p50Ms: percentile(ep.durations, 50),
        p95Ms: percentile(ep.durations, 95),
        verifiedIps: [...ep.verifiedIps],
        sourceIps: [...ep.sourceIps]
    }));

    const byCategory = {};
    for (const err of errors) byCategory[err.category] = (byCategory[err.category] || 0) + 1;

    return {
        errors,
        endpoints: endpointList,
        byCategory,
        verifiedSourceIps: [...verifiedSources],
        serverInterfaces: serverInterfaces()
    };
}

/* ------------------------------------------------------------------ */
/* Recommendations + health                                            */
/* ------------------------------------------------------------------ */

function recommendations(report) {
    const out = [];
    const net = report.network;
    const cat = net.byCategory;
    const failuresBy = report.failuresByCategory;

    const tcp = (cat["TCP connection timeout"] || 0) + (cat["TCP connection failure"] || 0);
    if (tcp) {
        out.push(`TCP connection problems to Power Platform (${tcp} event(s)). Check the firewall / Zscaler path from this server to the destination IPs listed, using the timestamps above. Confirm DATAVERSE_KEEP_WARM_MS is set.`);
    }
    if (cat["DNS resolution"]) out.push(`DNS resolution failures (${cat["DNS resolution"]}). Check the server's DNS servers and that *.environment.api.powerplatform.com resolves.`);
    if (cat["TLS/SSL handshake failure"] || cat["TLS handshake timeout"]) out.push("TLS handshake failures. Check TLS inspection (Zscaler) for Power Platform hosts and that the app runs with --use-system-ca.");
    if (cat["Request timeout"]) out.push("Requests timed out after being sent. Check the flow run history in Power Automate (search by client tracking ID) for slow or stuck runs.");
    const http = net.errors.filter(e => e.httpStatus);
    if (http.some(e => e.httpStatus === 401 || e.httpStatus === 403)) out.push("HTTP 401/403 from Power Automate: the trigger URL signature may have been regenerated or revoked. Update the stored URL.");
    if (http.some(e => e.httpStatus === 429)) out.push("HTTP 429 throttling from Power Platform. Check flow and connector limits.");
    if (http.some(e => e.httpStatus >= 500)) out.push("HTTP 5xx from Power Automate. Check the failed flow runs in the run history.");
    if (failuresBy["Invalid phone"]) out.push(`${failuresBy["Invalid phone"]} request(s) with an unusable phone number. Correct the users' mobile numbers in Freshdesk (international format with country code).`);
    if (failuresBy["Freshdesk request"]) out.push(`${failuresBy["Freshdesk request"]} Freshdesk request(s) rejected. See the invalid field names and correct the Freshdesk webhook payload.`);
    if (failuresBy["Timeout"]) out.push(`${failuresBy["Timeout"]} request(s) where Freshdesk gave up waiting. Usually caused by slow Dataverse connections at that time (see network section).`);
    if (failuresBy["Power Automate"]) out.push(`${failuresBy["Power Automate"]} Power Automate trigger failure(s). Check the approval flow and the network errors at the same time.`);
    if (report.whatsapp.disconnected || report.whatsapp.authFailures) out.push("WhatsApp client disconnected or failed to authenticate. Check the linked device on the bot phone and re-link if needed.");
    if (report.summary.noReply) out.push(`${report.summary.noReply} request(s) with no user decision recorded. Users may not have seen the message, or replied after expiry.`);
    if (report.summary.duplicateCalls) out.push(`${report.summary.duplicateCalls} duplicate Freshdesk call(s) were ignored. Check the Freshdesk automation for a rule or webhook that fires twice.`);
    if (!out.length) out.push("No action needed.");
    return out;
}

function health(report) {
    const reasons = [];
    let level = "GREEN";
    const red = msg => { level = "RED"; reasons.push(msg); };
    const amber = msg => { if (level !== "RED") level = "AMBER"; reasons.push(msg); };

    if (report.logsFound === false) {
        red("No log folder found for this date: the report has no data (application not running that day, or the report was generated outside the application folder)");
    }

    const s = report.summary;
    const sys = ["Dataverse", "Power Automate", "WhatsApp delivery", "Application"]
        .reduce((n, c) => n + (report.failuresByCategory[c] || 0), 0);
    if (sys) red(`${sys} failure(s) in Dataverse, Power Automate, WhatsApp or the application (see section 4)`);
    if (report.whatsapp.authFailures || report.whatsapp.initFailures) red("WhatsApp client failed to authenticate or start");
    const finalNet = report.network.errors.filter(e => e.outcome === "failed (final)").length;
    if (finalNet) red(`${finalNet} network request(s) failed after all retries`);

    const retried = report.network.errors.filter(e => e.outcome === "retried").length;
    if (retried) amber(`${retried} network attempt(s) needed a retry`);
    if (report.whatsapp.disconnected) amber(`WhatsApp disconnected ${report.whatsapp.disconnected} time(s)`);
    if (s.expired) amber(`${s.expired} expired request(s)`);
    if (report.failuresByCategory["Invalid phone"]) amber(`${report.failuresByCategory["Invalid phone"]} invalid phone number(s)`);
    if (report.failuresByCategory["Freshdesk request"] || report.failuresByCategory["Timeout"]) amber("Freshdesk requests rejected or timed out");
    if (!reasons.length) reasons.push("All monitored components worked normally");
    return { status: level, reasons };
}

/* ------------------------------------------------------------------ */
/* Public                                                              */
/* ------------------------------------------------------------------ */

function buildReport({ date, logsDir, generatedAt = new Date() }) {
    const day = readDay(logsDir, date);
    const { transactions, untracked, appErrors, whatsappClient, apiRequests } = buildTransactions(day);
    const network = buildNetwork(day, transactions);

    // Count failures once per transaction per category, plus untracked ones
    const failuresByCategory = {};
    const failedRows = [];
    for (const tx of transactions) {
        const cats = new Set();
        for (const f of tx.failures) {
            cats.add(f.category);
            failedRows.push({ time: f.time, ticketId: tx.ticketId, phone: maskPhone(tx.phoneRaw), category: f.category, reason: f.reason, status: tx.status });
        }
        for (const c of cats) failuresByCategory[c] = (failuresByCategory[c] || 0) + 1;
    }
    for (const u of untracked) {
        failuresByCategory[u.category] = (failuresByCategory[u.category] || 0) + 1;
        failedRows.push({ time: u.time, ticketId: "", phone: "", category: u.category, reason: u.reason, status: "Not processed" });
    }
    for (const a of appErrors) {
        failuresByCategory[a.category] = (failuresByCategory[a.category] || 0) + 1;
        failedRows.push({ time: a.time, ticketId: "", phone: "", category: a.category, reason: `${a.title}: ${a.reason}`, status: "Application error" });
    }
    failedRows.sort((a, b) => (a.time || 0) - (b.time || 0));

    const count = pred => transactions.filter(pred).length;
    const requestedToday = t => t.requests.length || t.numberFound || t.sendAttempted || t.failures.length;
    const uniquePhones = new Set(transactions.filter(requestedToday).map(t => String(t.phoneRaw || "").replace(/\D/g, "")).filter(Boolean));
    const freshdeskCalls = apiRequests.filter(r => r.path === "/api/send-confirmation");
    const tokenCalls = apiRequests.filter(r => r.path === "/api/auth/token");

    const dvWrites = transactions.flatMap(t => t.statuses);
    const dvNet = network.endpoints.filter(e => e.component === "Dataverse");
    const paNet = network.endpoints.filter(e => e.component === "Power Automate");

    const report = {
        reportType: "whatsapp-mfa-daily-report",
        version: 1,
        reportDate: date,
        generatedAt: generatedAt.toISOString(),
        server: { hostname: os.hostname() },
        logsFound: day.exists,
        monitoringEnabledForDay: day.monitoring.length > 0,
        summary: {
            totalRequests: transactions.filter(requestedToday).length + untracked.filter(u => u.category !== "Power Automate").length,
            uniqueUsers: uniquePhones.size,
            freshdeskCalls: freshdeskCalls.length,
            duplicateCalls: transactions.reduce((n, t) => n + t.duplicates, 0),
            whatsappSent: count(t => t.whatsappSent),
            confirmationsReceived: count(t => t.confirmationReceived),
            completed: count(t => t.approved && t.paNotified),
            approved: count(t => t.approved),
            rejected: count(t => t.rejected),
            expired: count(t => t.expired && !t.approved && !t.rejected),
            failed: count(t => t.outcome === "failed") + untracked.filter(u => u.category !== "Power Automate").length,
            applicationErrors: appErrors.length,
            // tickets requested on an earlier day that changed state today
            // (e.g. expired by the startup check)
            carriedOver: count(t => !(t.requests.length || t.numberFound || t.sendAttempted)),
            noReply: count(t => t.outcome === "no_reply")
        },
        successFlow: {
            freshdeskReceived: count(t => t.freshdeskReceived),
            whatsappSent: count(t => t.whatsappSent),
            confirmationReceived: count(t => t.confirmationReceived),
            approved: count(t => t.approved),
            powerAutomateTriggered: count(t => t.paNotified),
            mfaResetCompleted: null,
            mfaResetCompletedNote: "The MFA reset runs inside Power Automate. The application only sees that Power Automate accepted the request (counted as 'Power Automate triggered'). Completion can be added from the Power Automate side (see docs/DAILY_REPORT_POWER_AUTOMATE.md)."
        },
        failuresByCategory,
        failedRows,
        whatsapp: {
            sent: count(t => t.whatsappSent),
            invalidPhone: failuresByCategory["Invalid phone"] || 0,
            deliveryFailures: failuresByCategory["WhatsApp delivery"] || 0,
            ready: whatsappClient.ready,
            authenticated: whatsappClient.authenticated,
            disconnected: whatsappClient.disconnected.length,
            authFailures: whatsappClient.authFailures.length,
            initFailures: whatsappClient.initFailures.length,
            events: [
                ...whatsappClient.disconnected.map(d => ({ time: d.time, event: "Disconnected", detail: d.reason })),
                ...whatsappClient.authFailures.map(d => ({ time: d.time, event: "Authentication failed", detail: d.reason })),
                ...whatsappClient.initFailures.map(d => ({ time: d.time, event: "Initialization failed", detail: d.reason }))
            ].sort((a, b) => (a.time || 0) - (b.time || 0))
        },
        dataverse: {
            statusWrites: dvWrites.length,
            statusWritesFailed: dvWrites.filter(s => s.outcome === "failed").length,
            byStatus: dvWrites.reduce((acc, s) => {
                acc[s.status] = acc[s.status] || { success: 0, failed: 0 };
                acc[s.status][s.outcome === "success" ? "success" : "failed"] += 1;
                return acc;
            }, {}),
            endpoints: dvNet
        },
        powerAutomate: {
            notified: count(t => t.paNotified),
            notifiedApproved: count(t => t.paNotified && t.paConfirmation === "Approved"),
            notifiedRejected: count(t => t.paNotified && t.paConfirmation === "Rejected"),
            failed: (failuresByCategory["Power Automate"] || 0),
            endpoints: paNet
        },
        api: {
            tokenRequests: tokenCalls.length,
            tokenFailures: tokenCalls.filter(r => r.aborted || r.statusCode >= 400).length,
            confirmationRequests: freshdeskCalls.length,
            confirmationByStatus: freshdeskCalls.reduce((acc, r) => {
                const k = r.aborted ? "aborted" : String(r.statusCode);
                acc[k] = (acc[k] || 0) + 1;
                return acc;
            }, {})
        },
        network,
        transactions: transactions.map(t => ({
            ticketId: t.ticketId,
            phone: maskPhone(t.phoneRaw),
            userName: t.userName || "",
            firstSeen: t.firstSeen,
            lastSeen: t.lastSeen,
            freshdeskCalls: t.requests.length,
            duplicatesIgnored: t.duplicates,
            whatsappSent: t.whatsappSent,
            reply: t.reply === null ? "" : t.reply,
            replyAt: t.replyAt,
            powerAutomate: t.paNotified ? `Accepted (${t.paConfirmation || ""})` : t.paFailed ? "Failed" : "",
            dataverseStatuses: t.statuses.map(s => `${s.status}:${s.outcome}`).join(" > "),
            status: t.status,
            outcome: t.outcome,
            reason: t.reason
        }))
    };

    report.health = health(report);
    report.recommendations = recommendations(report);
    return report;
}

module.exports = {
    buildReport,
    maskPhone,
    networkCategory,
    component
};
