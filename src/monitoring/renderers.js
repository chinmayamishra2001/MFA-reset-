/*
 * HTML (Outlook-safe: tables + inline styles only) and CSV renderers for
 * the daily report model. All values are escaped.
 */

const MAX_ROWS = 200;

const C = {
    text: "#1f2328",
    muted: "#59636e",
    border: "#d1d9e0",
    head: "#f6f8fa",
    GREEN: "#1a7f37",
    AMBER: "#9a6700",
    RED: "#cf222e"
};

function esc(value) {
    return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function pad(n) {
    return String(n).padStart(2, "0");
}

function time(value) {
    if (!value) return "";
    const d = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(d.getTime())) return "";
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function dateTime(value) {
    if (!value) return "";
    const d = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(d.getTime())) return "";
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${time(d)}`;
}

function na(value) {
    return value === null || value === undefined || value === "" ? "not available" : value;
}

/* ------------------------------------------------------------------ */
/* HTML                                                                */
/* ------------------------------------------------------------------ */

const TABLE = `width="100%" cellpadding="6" cellspacing="0" style="border-collapse:collapse;font-family:Segoe UI,Arial,sans-serif;font-size:13px;color:${C.text};margin:0 0 16px 0;"`;
const TH = `style="background:${C.head};border:1px solid ${C.border};text-align:left;font-weight:600;"`;
const TD = `style="border:1px solid ${C.border};vertical-align:top;"`;
const TDN = `style="border:1px solid ${C.border};vertical-align:top;text-align:right;"`;

function h2(title) {
    return `<h2 style="font-family:Segoe UI,Arial,sans-serif;font-size:16px;color:${C.text};margin:24px 0 8px 0;border-bottom:2px solid ${C.border};padding-bottom:4px;">${esc(title)}</h2>`;
}

function p(text, muted = false) {
    return `<p style="font-family:Segoe UI,Arial,sans-serif;font-size:13px;color:${muted ? C.muted : C.text};margin:0 0 8px 0;">${text}</p>`;
}

function table(headers, rows, numericCols = []) {
    if (!rows.length) return p("None.", true);
    const head = headers.map(h => `<th ${TH}>${esc(h)}</th>`).join("");
    const body = rows.slice(0, MAX_ROWS).map(r =>
        `<tr>${r.map((cell, i) => `<td ${numericCols.includes(i) ? TDN : TD}>${esc(cell)}</td>`).join("")}</tr>`
    ).join("");
    const more = rows.length > MAX_ROWS
        ? p(`Showing ${MAX_ROWS} of ${rows.length} rows. The full list is in the CSV attachment.`, true)
        : "";
    return `<table ${TABLE}><tr>${head}</tr>${body}</table>${more}`;
}

function kv(pairs) {
    return `<table ${TABLE}>${pairs.map(([k, v]) =>
        `<tr><td ${TD} width="55%">${esc(k)}</td><td ${TDN}><b>${esc(v)}</b></td></tr>`).join("")}</table>`;
}

function renderHtml(r) {
    const s = r.summary;
    const color = C[r.health.status] || C.text;
    const out = [];

    out.push(`<div style="font-family:Segoe UI,Arial,sans-serif;color:${C.text};max-width:1000px;">`);
    out.push(`<h1 style="font-size:20px;margin:0 0 4px 0;">WhatsApp MFA Reset - Daily Monitoring Report</h1>`);
    out.push(p(`Report date: <b>${esc(r.reportDate)}</b> (server local time) &nbsp;|&nbsp; Server: ${esc(r.server.hostname)} &nbsp;|&nbsp; Generated: ${esc(dateTime(r.generatedAt))}`, true));
    if (!r.logsFound) out.push(p(`<b style="color:${C.RED};">No log folder was found for this date.</b> The application may not have been running, or the report was generated in the wrong folder.`));
    if (r.logsFound && !r.monitoringEnabledForDay) out.push(p("Note: request-level and Dataverse status monitoring was not active on this day (monitoring.log missing). Figures come from the application logs only.", true));

    // 1. Health
    out.push(h2("1. Application Health Summary"));
    out.push(`<table ${TABLE}><tr><td style="background:${color};color:#ffffff;font-weight:700;font-size:15px;padding:10px;border:1px solid ${color};" width="140">${esc(r.health.status)}</td><td ${TD}>${r.health.reasons.map(esc).join("<br>")}</td></tr></table>`);

    // 2. Totals
    out.push(h2("2. Total User Requests"));
    out.push(kv([
        ["MFA reset requests (tickets)", s.totalRequests],
        ["Unique users (phone numbers)", s.uniqueUsers],
        ["Freshdesk send-confirmation calls (incl. duplicates)", s.freshdeskCalls],
        ["Duplicate Freshdesk calls ignored", s.duplicateCalls],
        ["WhatsApp confirmation messages sent", s.whatsappSent],
        ["User replies received", s.confirmationsReceived],
        ["Completed (approved + handed to Power Automate)", s.completed],
        ["Approved", s.approved],
        ["Rejected", s.rejected],
        ["Expired", s.expired],
        ["- of which requested on an earlier day", s.carriedOver],
        ["Failed", s.failed],
        ["Application errors (not tied to a ticket)", s.applicationErrors],
        ["No user decision recorded", s.noReply]
    ]));

    // 3. Successful
    const sf = r.successFlow;
    out.push(h2("3. Successful MFA Reset Transactions"));
    out.push(kv([
        ["Freshdesk request received successfully", sf.freshdeskReceived],
        ["WhatsApp confirmation message sent", sf.whatsappSent],
        ["User confirmation received", sf.confirmationReceived],
        ["Request approved", sf.approved],
        ["Power Automate triggered successfully", sf.powerAutomateTriggered],
        ["MFA reset completed (reported by Power Automate)", sf.mfaResetCompleted === null ? "not reported to the application" : sf.mfaResetCompleted]
    ]));
    out.push(p(esc(sf.mfaResetCompletedNote), true));
    out.push(table(
        ["Time", "Ticket", "User", "Phone", "Reply", "Power Automate", "Status"],
        r.transactions.filter(t => t.outcome === "success").map(t => [time(t.firstSeen), t.ticketId, t.userName, t.phone, t.reply, t.powerAutomate, t.status])
    ));

    // 4. Failed
    out.push(h2("4. Failed Transactions"));
    const cats = Object.entries(r.failuresByCategory).sort((a, b) => b[1] - a[1]);
    out.push(cats.length ? kv(cats.map(([k, v]) => [k, v])) : p("No failures.", true));
    out.push(table(
        ["Time", "Ticket", "Phone", "Component", "Failure reason", "Current status"],
        r.failedRows.map(f => [time(f.time), f.ticketId, f.phone, f.category, f.reason, f.status])
    ));

    // 5. Approved / Rejected / Expired
    out.push(h2("5. Approved / Rejected / Expired Requests"));
    out.push(table(
        ["First seen", "Ticket", "User", "Phone", "Reply", "Reply time", "Status", "Dataverse status history"],
        r.transactions.map(t => [time(t.firstSeen), t.ticketId, t.userName, t.phone, t.reply, time(t.replyAt), t.status, t.dataverseStatuses])
    ));

    // 6. WhatsApp
    const w = r.whatsapp;
    out.push(h2("6. WhatsApp Delivery Status"));
    out.push(kv([
        ["Messages sent", w.sent],
        ["Invalid phone / no WhatsApp account", w.invalidPhone],
        ["Delivery failures", w.deliveryFailures],
        ["Client ready events (starts / reconnects)", w.ready],
        ["Disconnections", w.disconnected],
        ["Authentication / start failures", w.authFailures + w.initFailures]
    ]));
    if (w.events.length) out.push(table(["Time", "Event", "Detail"], w.events.map(e => [time(e.time), e.event, e.detail])));

    // 7. Dataverse
    const dv = r.dataverse;
    out.push(h2("7. Dataverse Synchronization Status"));
    out.push(kv([
        ["Status writes", dv.statusWrites],
        ["Status writes failed", dv.statusWritesFailed]
    ]));
    out.push(table(["Status", "Succeeded", "Failed"], Object.entries(dv.byStatus).map(([k, v]) => [k, v.success, v.failed]), [1, 2]));
    out.push(endpointTable(dv.endpoints));

    // 8. Power Automate
    const pa = r.powerAutomate;
    out.push(h2("8. Power Automate Execution Status"));
    out.push(kv([
        ["Triggered successfully (accepted)", pa.notified],
        ["- Approved notifications", pa.notifiedApproved],
        ["- Rejected notifications", pa.notifiedRejected],
        ["Trigger failures", pa.failed]
    ]));
    out.push(endpointTable(pa.endpoints));

    // 9. Network
    const n = r.network;
    out.push(h2("9. Network and Connectivity Errors"));
    const nc = Object.entries(n.byCategory);
    out.push(nc.length ? kv(nc) : p("No network errors.", true));
    out.push(table(
        ["Time", "Component", "Error type", "Outcome", "Host:port", "Destination IP (connected)", "Destination IP (attempted, not connected)", "Source IP", "Code", "HTTP", "Message", "Attempt", "Ticket"],
        n.errors.map(e => [
            time(e.time), e.component, e.category, e.outcome, `${e.host}:${e.port}`,
            na(e.destinationVerified),
            e.destinationAttempted.length ? e.destinationAttempted.join(", ") : (e.destinationVerified ? "" : "not available"),
            na(e.source), e.errorCode, e.httpStatus || "", e.message, e.attempt, e.ticketId || ""
        ])
    ));

    // 10. IPs
    out.push(h2("10. Source and Destination IP Addresses"));
    out.push(table(
        ["Component", "Host:port", "Attempts", "Succeeded", "Retries", "Final failures", "Success %", "p50 ms", "p95 ms", "Verified destination IPs", "Verified source IPs"],
        n.endpoints.map(e => [e.component, `${e.host}:${e.port}`, e.attempts, e.success, e.retries, e.finalFailures, na(e.successRate), na(e.p50Ms), na(e.p95Ms), e.verifiedIps.join(", ") || "not available", e.sourceIps.join(", ") || "not available"]),
        [2, 3, 4, 5, 6, 7, 8]
    ));
    out.push(p(`Server network interfaces at report time: ${esc(n.serverInterfaces.map(i => `${i.address} (${i.interface})`).join(", ") || "not available")}`, true));
    out.push(p("Verified = taken from an established TCP connection. Attempted = the DNS-resolved address the application tried, where no connection was established. No address is shown when none was recorded.", true));

    // 11. Recommendations
    out.push(h2("11. Error Details and Recommended Investigation"));
    out.push(`<ul style="font-family:Segoe UI,Arial,sans-serif;font-size:13px;margin:0 0 16px 18px;padding:0;">${r.recommendations.map(x => `<li style="margin:0 0 6px 0;">${esc(x)}</li>`).join("")}</ul>`);

    out.push(p("Automated report from the WhatsApp MFA Reset application. Times are server local time. Phone numbers are masked.", true));
    out.push("</div>");
    return out.join("\n");
}

function endpointTable(endpoints) {
    return table(
        ["Host:port", "Attempts", "Succeeded", "Retries", "Final failures", "p50 ms", "p95 ms", "Verified destination IPs"],
        endpoints.map(e => [`${e.host}:${e.port}`, e.attempts, e.success, e.retries, e.finalFailures, na(e.p50Ms), na(e.p95Ms), e.verifiedIps.join(", ") || "not available"]),
        [1, 2, 3, 4, 5, 6]
    );
}

/* ------------------------------------------------------------------ */
/* CSV                                                                 */
/* ------------------------------------------------------------------ */

function csvCell(value) {
    let s = String(value ?? "");
    // Spreadsheet formula injection guard
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function csv(headers, rows) {
    // BOM so Excel opens UTF-8 correctly
    return "\uFEFF" + [headers, ...rows].map(r => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

function renderTransactionsCsv(r) {
    return csv(
        ["Report date", "Ticket", "User", "Phone (masked)", "First seen", "Last seen", "Freshdesk calls", "Duplicates ignored", "WhatsApp sent", "Reply", "Reply time", "Power Automate", "Dataverse status history", "Status", "Outcome", "Failure reason"],
        r.transactions.map(t => [r.reportDate, t.ticketId, t.userName, t.phone, dateTime(t.firstSeen), dateTime(t.lastSeen), t.freshdeskCalls, t.duplicatesIgnored, t.whatsappSent ? "yes" : "no", t.reply, dateTime(t.replyAt), t.powerAutomate, t.dataverseStatuses, t.status, t.outcome, t.reason])
    );
}

function renderNetworkCsv(r) {
    return csv(
        ["Time", "Component", "Operation", "Error type", "Outcome", "Host", "Port", "Destination IP (connected)", "Destination IP (attempted)", "Source IP", "Phase", "Error code", "HTTP status", "Message", "Attempt", "Duration ms", "Stop reason", "Ticket"],
        r.network.errors.map(e => [dateTime(e.time), e.component, e.operation, e.category, e.outcome, e.host, e.port, e.destinationVerified || "", e.destinationAttempted.join(" "), e.source || "", e.phase, e.errorCode, e.httpStatus || "", e.message, e.attempt, e.durationMs ?? "", e.stopReason, e.ticketId || ""])
    );
}

function renderFailuresCsv(r) {
    return csv(
        ["Time", "Ticket", "Phone (masked)", "Component", "Failure reason", "Current status"],
        r.failedRows.map(f => [dateTime(f.time), f.ticketId, f.phone, f.category, f.reason, f.status])
    );
}

module.exports = {
    renderHtml,
    renderTransactionsCsv,
    renderNetworkCsv,
    renderFailuresCsv,
    esc,
    csvCell
};
