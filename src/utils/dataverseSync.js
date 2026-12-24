
const crypto = require("crypto");
const { getSecret } = require("../utils/secrets");
const resilientHttp = require("./resilientHttp");

/**
 * =====================================================
 * Dataverse synchronisation (via Power Automate HTTP trigger)
 * =====================================================
 *
 * Transport, timeouts and retries live in ./resilientHttp.js and are
 * configurable through environment variables (see .env.example).
 *
 * Defaults:
 *   connect timeout (DNS+TCP+TLS) 15 s, request timeout 60 s,
 *   4 retries with exponential backoff + jitter, 150 s total budget.
 *
 * Duplicate-record protection:
 *   - Writes (syncTransaction) are retried ONLY when the request provably
 *     did not reach Power Platform (DNS / TCP / TLS failure, stale
 *     keep-alive socket) or when the service explicitly refused it
 *     (HTTP 429 / 503). A timeout or reset after the request was sent is
 *     NOT retried, because the flow may already have written the row.
 *   - The same x-ms-client-tracking-id is sent on every attempt of one
 *     logical operation, so any duplicate run is traceable in the flow's
 *     run history.
 *   - The read-only "listPendingTicket" call is retried on any transient
 *     error (network, 408, 429, 5xx).
 */

/**
 * =====================================================
 * Common Error Logger (sanitised: no URL, payload or headers)
 * =====================================================
 */
function logDataverseError(title, error) {
    console.error(title, {
        message: resilientHttp.redact(error.message),
        code: error.code,
        phase: error.phase,
        httpStatus: error.status || error.response?.status,
        attempts: error.attempts,
        stopReason: error.stopReason,
        host: error.host,
        operationId: error.operationId
    });
}

/**
 * =====================================================
 * Get Sync URL
 * =====================================================
 */
async function getSyncUrl() {
    const syncUrl = await getSecret("DATAVERSE_SYNC_URL");

    if (!syncUrl) {
        throw new Error("DATAVERSE_SYNC_URL secret is missing");
    }

    let parsed;
    try {
        parsed = new URL(syncUrl);
    } catch {
        throw new Error("DATAVERSE_SYNC_URL secret is not a valid URL");
    }

    if (parsed.protocol !== "https:") {
        throw new Error("DATAVERSE_SYNC_URL must use HTTPS");
    }

    return syncUrl;
}

/**
 * Non-sensitive summary of a sync payload for console output.
 */
/**
 * Daily-report monitoring (passive): one line per status write in
 * logs/<date>/monitoring.log. Never throws, never changes the result.
 */
function monitorSync(data, outcome, details = {}) {
    try {
        if (!data || typeof data !== "object" || data.listPendingTicket) return;
        require("../monitoring/events").record("dataverse_sync", {
            ticketId: data.ticketId !== undefined ? String(data.ticketId) : undefined,
            status: data.status,
            outcome,
            ...details
        });
    } catch {
        /* monitoring must never affect Dataverse sync */
    }
}

function describePayload(data) {
    if (!data || typeof data !== "object") return {};
    return {
        ticketId: data.ticketId,
        status: data.status,
        fields: Object.keys(data)
    };
}

/**
 * =====================================================
 * Sync Transaction (WRITE - not idempotent)
 * =====================================================
 */
async function syncTransaction(data) {
    try {
        console.log(
            "DATAVERSE REQUEST:",
            JSON.stringify(describePayload(data))
        );

        const syncUrl = await getSyncUrl();

        const operationId = crypto.randomUUID();

        const response = await resilientHttp.post(
            syncUrl,
            data,
            {
                operation: "DATAVERSE SYNC",
                idempotent: false,
                operationId
            }
        );

        console.log(
            "DATAVERSE SYNC SUCCESS:",
            response.status
        );

        monitorSync(data, "success", { httpStatus: response.status, operationId });

        return response.data;

    } catch (error) {
        logDataverseError(
            "DATAVERSE SYNC FAILED",
            error
        );

        monitorSync(data, "failed", {
            code: error.code,
            phase: error.phase,
            httpStatus: error.status || null,
            attempts: error.attempts,
            reason: resilientHttp.redact(error.message || String(error)),
            operationId: error.operationId
        });

        // Do not silently return null.
        throw error;
    }
}

/**
 * =====================================================
 * Get All Pending Requests (READ - idempotent)
 * =====================================================
 */
async function getAllPendingRequests() {
    try {
        const syncUrl = await getSyncUrl();

        const response = await resilientHttp.post(
            syncUrl,
            {
                listPendingTicket: true
            },
            {
                operation: "GET ALL PENDING",
                idempotent: true
            }
        );

        console.log(
            "GET ALL PENDING SUCCESS",
            "HTTP:",
            response.status,
            "Response type:",
            Array.isArray(response.data)
                ? "array"
                : typeof response.data
        );

        let pendingTickets;

        if (Array.isArray(response.data)) {
            pendingTickets = response.data;

        } else if (Array.isArray(response.data?.value)) {
            pendingTickets = response.data.value;

        } else {
            throw new Error(
                "Unexpected Dataverse response format"
            );
        }

        console.log(
            `Retrieved ${pendingTickets.length} pending ticket(s)`
        );

        return pendingTickets;

    } catch (error) {
        logDataverseError(
            "GET ALL PENDING FAILED",
            error
        );

        // Never convert a connection failure into zero records.
        throw error;
    }
}

/**
 * =====================================================
 * Get Pending Request By WhatsApp Chat ID
 * =====================================================
 */
async function getPendingRequest(chatId) {
    try {
        const pendingTickets =
            await getAllPendingRequests();

        const record = pendingTickets.find(ticket => {
            return String(
                ticket.cr0f1_correlationid || ""
            ).trim() === String(chatId).trim();
        });

        if (!record) {
            console.log(
                "NO PENDING REQUEST FOUND"
            );

            return null;
        }

        console.log(
            "PENDING REQUEST FOUND:",
            JSON.stringify({ ticketId: record.cr0f1_ticketid })
        );

        return {
            type: "confirm",
            ticketId: record.cr0f1_ticketid,
            userName: record.cr0f1_username,
            emailId: record.cr0f1_emailid,
            phone: record.cr0f1_phone,
            expiresAt: record.cr0f1_expiresat,
            correlationId: record.cr0f1_correlationid
        };

    } catch (error) {
        logDataverseError(
            "GET PENDING REQUEST FAILED",
            error
        );

        // Let the caller distinguish an API failure
        // from a genuinely missing request.
        throw error;
    }
}

module.exports = {
    syncTransaction,
    getPendingRequest,
    getAllPendingRequests
};
