const { client, isClientReady } = require("./client");
const logger = require("../utils/logger");
const resilientHttp = require("../utils/resilientHttp");
const {
    syncTransaction,
    getPendingRequest,
    getAllPendingRequests
} = require("../utils/dataverseSync");

const crypto = require("crypto");
const { normalizePhone, maskPhone } = require("../utils/phone");
const outbox = require("../utils/outbox");
const pendingStore = require("../utils/pendingStore");

/*
 * Dataverse writes and the Power Automate trigger go through the outbox
 * (utils/outbox.js): queued and delivered in the background, retried
 * while Power Platform is unreachable. OUTBOX_ENABLED=false runs them
 * immediately, as before.
 */
outbox.register("sync", payload => syncTransaction(payload));
outbox.register("notify", payload =>
    notifyPowerAutomate(payload.request, payload.confirmation));
outbox.start();

function queueSync(data) {
    return outbox.submit("sync", data, data.ticketId);
}

function queueNotify(request, confirmation) {
    return outbox.submit("notify", { request, confirmation }, request.ticketId);
}

async function notifyPowerAutomate(
    request,
    confirmation
) {
    try {
        // Same resilient transport as Dataverse sync: connect/request
        // timeouts (previously none - could hang forever), retries only
        // when the request provably did not reach Power Automate.
        await resilientHttp.post(
        process.env.POWER_AUTOMATE_URL,
        {
            ticketId:
                String(request.ticketId),
            userName:
                String(request.userName),
            emailId:
                String(request.emailId),
            phone:
                String(request.phone),
            confirmation
            },
            {
                operation: "POWER AUTOMATE NOTIFY",
                idempotent: false,
                operationId: crypto.randomUUID()
            }
        );

        logger.success(
            "Power Automate Notified",
            {
                TicketID:
                    request.ticketId,
                Confirmation:
                    confirmation
            }
        );

    } catch (error) {

    // Never dump the raw error object: an axios error contains the
    // signed Power Automate URL and the request payload.
    console.error(
        "POWER AUTOMATE NOTIFY ERROR:",
        resilientHttp.redact(error.message)
    );

    logger.error(
        "Power Automate Notification Failed",
        {
            TicketID: request.ticketId,
            Error: error.message || String(error),
            Code: error.code || "",
            Phase: error.phase || "",
            HttpStatus: error.status || "",
            Attempts: error.attempts || "",
            Stack: error.stack || "No stack available"
        }
    );

        throw error;
    }
}
/**
 * =====================================================
 * Pending Requests
 * =====================================================
 *
 * Key = Phone Number
 *
 * Example:
 *
 * {
 *   "919800000002": {
 *      type: "confirm",
 *      status: "pending",
 *      createdAt: Date,
 *      chatId: "...",
 *      metadata:{}
 *   }
 * }
 */
async function processPendingTickets() {

    try {

        const pendingTickets =
            await getAllPendingRequests();
        // Ticket IDs only: the full rows contain names, emails and phones.
        console.log(
            "PENDING TICKET IDS:",
            JSON.stringify(pendingTickets.map(t => t.cr0f1_ticketid))
        );

        logger.info(
            `Found ${pendingTickets.length} pending ticket(s)`
        );

        for (const request of pendingTickets) {

            try {

                const ticketId =
                    request.cr0f1_ticketid;

                const expiryValue =
                    request.cr0f1_expiresat;

                logger.info(
                    "Checking Pending Ticket",
                    {
                        TicketID: ticketId,
                        Expiry: expiryValue
                    }
                );

                if (!expiryValue) {

                    logger.error(
                        "Expiry Date Missing",
                        {
                            TicketID: ticketId
                        }
                    );

                    continue;
                }

                const expiry =
                    new Date(expiryValue);

                if (isNaN(expiry.getTime())) {

                    logger.error(
                        "Invalid Expiry Date",
                        {
                            TicketID: ticketId,
                            Expiry: expiryValue
                        }
                    );

                    continue;
                }

                const now = new Date();

                console.log(
                    "EXPIRY:",
                    expiry.toISOString()
                );

                console.log(
                    "NOW:",
                    now.toISOString()
                );

                if (expiry.getTime() < now.getTime()) {

                    // A reply for this ticket is still waiting in the
                    // outbox (e.g. "Approved"): do not overwrite it.
                    if (outbox.hasPendingFor(ticketId)) {
                        logger.info(
                            "Pending Ticket Skipped (Update Queued)",
                            { TicketID: ticketId }
                        );
                        continue;
                    }

                    logger.warning(
                        "MFA EXPIRED",
                        {
                            TicketID: ticketId,
                            Phone: request.cr0f1_phone
                        }
                    );

                    await syncTransaction({

                        ticketId: ticketId,

                        status: "Expired",

                        isVerified: false

                    });

                    logger.success(
                        "Pending Ticket Expired Successfully",
                        {
                            TicketID: ticketId
                        }
                    );

                } else {

                    logger.info(
                        "Pending Ticket Still Active",
                        {
                            TicketID: ticketId
                        }
                    );

                }

            } catch (ticketError) {

                console.error(
                    "TICKET PROCESSING ERROR:",
                    ticketError
                );

                logger.error(
                    "Individual Ticket Processing Failed",
                    {
                        TicketID:
                            request.cr0f1_ticketid,
                        Error:
                            ticketError.message,
                        Stack:
                            ticketError.stack
                    }
                );

            }

        }

    } catch (error) {

        console.error(
            "PENDING RECOVERY ERROR:",
            resilientHttp.redact(error.message),
            error.code || "",
            error.phase || ""
        );

        logger.error(
            "Pending Ticket Recovery Failed",
            {
                Error: error.message,
                Code: error.code || "",
                Phase: error.phase || "",
                HttpStatus: error.status || "",
                Attempts: error.attempts || "",
                Stack: error.stack
            }
        );

    }

}


/**
 * =====================================================
 * Helpers
 * =====================================================
 */

// normalizePhone / maskPhone: see src/utils/phone.js

function ensureReady() {
    console.log("isClientReady() =", isClientReady());

    if (!isClientReady()) {
        throw new Error("WhatsApp is not ready");
    }
}



/**
 * =====================================================
 * Send Text
 * =====================================================
 */

// async function sendMessage(phone, message) {

//     ensureReady();

//     phone = normalizePhone(phone);

//     const chatId = `${phone}@c.us`;

//     logger.info("Sending Message", {
//         Phone: phone
//     });

//     return await client.sendMessage(
//         chatId,
//         message
//     );
// }

/**
 * =====================================================
 * Confirmation
 * =====================================================
 */

/*
 * Freshdesk calls /send-confirmation twice for the same ticket, about
 * 5 s apart, so users got the confirmation message twice. The first
 * call for a ticket + phone is processed; a repeat that arrives while it
 * is still running, or within CONFIRMATION_DEDUPE_MS after it succeeded,
 * returns the first call's result and sends nothing. A call that failed
 * is not remembered, so it can be retried straight away.
 */
const recentConfirmations = new Map();

function dedupeWindowMs() {
    const value = Number.parseInt(process.env.CONFIRMATION_DEDUPE_MS, 10);
    return Number.isFinite(value) && value >= 0 ? value : 120000;
}

async function sendConfirmation(
    phone,
    ticketId,
    userName,
    emailId,
    countryCode
) {
    const key = `${ticketId}:${normalizePhone(phone, countryCode) || String(phone)}`;
    const now = Date.now();
    const windowMs = dedupeWindowMs();

    for (const [k, entry] of recentConfirmations) {
        if (entry.doneAt && now - entry.doneAt > windowMs) recentConfirmations.delete(k);
    }

    const existing = recentConfirmations.get(key);
    if (existing && windowMs > 0) {
        logger.info("Duplicate Confirmation Request Ignored", {
            TicketID: ticketId,
            Phone: maskPhone(phone)
        });
        const first = await existing.promise;
        return { ...first, duplicate: true };
    }

    const entry = { doneAt: null, promise: null };
    entry.promise = sendConfirmationOnce(phone, ticketId, userName, emailId, countryCode);
    recentConfirmations.set(key, entry);

    try {
        const result = await entry.promise;
        entry.doneAt = Date.now();
        return result;
    } catch (error) {
        recentConfirmations.delete(key);
        throw error;
    }
}

async function sendConfirmationOnce(
    phone,
    ticketId,
    userName,
    emailId,
    countryCode
) {

    ensureReady();

    const receivedPhone = phone;
    phone = normalizePhone(phone, countryCode);

    if (!phone) {

        // Local number without a country code: never guess it (the
        // message could reach a stranger who then approves the reset).
        // Freshdesk is told via the response (delivery / reason).
        logger.warning(
            "Phone Number Without Country Code",
            {
                TicketID: ticketId,
                Phone: maskPhone(receivedPhone)
            }
        );

        return { delivery: "none", reason: "no_country_code" };
    }

    const numberId = await client.getNumberId(phone);

    if (!numberId) {

    logger.warning(
        "Invalid WhatsApp Number",
        {
            TicketID: ticketId,
            Phone: phone
        }
    );

    return { delivery: "none", reason: "whatsapp_not_found" };
}

    const chatId = numberId._serialized;

    logger.info("WhatsApp Number Found", {
        TicketID: ticketId,
        Phone: phone,
        ChatID: chatId
    });

    const pendingRecord = {
        ticketId,
        correlationId:
            chatId,
        userName,
        emailId,
        phone,
        status:
            "Pending",
        isVerified:
            false,
        createdOn:
            new Date().toISOString(),
        expiresAt:
            new Date(
                Date.now() +
                (5 * 60 * 1000)
            ).toISOString()
    };

    const confirmationText = `⚠️ *Confirmation Required*

        Ticket ID: ${ticketId}

        Hello ${userName},

        Reply with:

        1️⃣ Confirm

        2️⃣ Cancel`;

    if (!outbox.enabled()) {

        // Previous behaviour: Dataverse first, inside the request.
        await syncTransaction(pendingRecord);

        logger.info(
            "Sending Confirmation Request",
            {
                TicketID: ticketId,
                Phone: phone
            }
        );

        const response = await client.sendMessage(chatId, confirmationText);

        await syncTransaction({
            ticketId,
            status: "WhatsApp Sent"
        });

        return { delivery: "whatsapp", messageId: response?.id?._serialized };
    }

    // Outbox: the message does not wait for Dataverse. The ticket is kept
    // locally first, so the user's reply can be matched even before
    // Dataverse has the "Pending" row.
    pendingStore.add({
        ticketId,
        chatId,
        userName,
        emailId,
        phone,
        expiresAt: pendingRecord.expiresAt
    });

    logger.info(
        "Sending Confirmation Request",
        {
            TicketID: ticketId,
            Phone: phone
        }
    );

    let response;
    try {
        response = await client.sendMessage(chatId, confirmationText);
    } catch (error) {
        pendingStore.remove(ticketId);
        throw error;
    }

    await queueSync(pendingRecord);
    await queueSync({
        ticketId,
        status: "WhatsApp Sent"
    });

    return { delivery: "whatsapp", messageId: response?.id?._serialized };
}


/**
 * =====================================================
 * Lookup Pending by Chat Id
 * =====================================================
 */


/**
 * =====================================================
 * Confirm
 * =====================================================
 */


async function handleConfirm(
    request,
    message
) {

console.log("REQUEST:", request);
    if (!request) {
console.log("NO REQUEST FOUND");
        await client.sendMessage(
            message.from,
            "⚠️ No active MFA request found."
        );

        return;
    }

    if (
        request.expiresAt &&
        new Date(request.expiresAt) <
            new Date()
    ) {

        await queueSync({
            ticketId:
                request.ticketId,
            status: "Expired"
        });
        pendingStore.resolve(request.ticketId, "Expired");

        await client.sendMessage(
            message.from,
            "⌛ This MFA request has expired. Please create a new request."
        );

        return;
    }

    // Mark answered first, so a second reply cannot approve again while
    // Dataverse still shows "Pending".
    pendingStore.resolve(request.ticketId, "Approved");

    await queueSync({
        ticketId:
            request.ticketId,
        status: "Approved",
        isVerified: true,
        approvedOn:
            new Date().toISOString()
    });
await queueSync({
        ticketId:
            request.ticketId,
        status:
            "PAC Running"
    });
    await queueNotify(
        {
            ticketId:
                request.ticketId,
            userName:
                request.userName,
            emailId:
                request.emailId,
            phone:
                request.phone
        },
        "Approved"
    );

    logger.success(
        "MFA APPROVED",
        {
            TicketID:
                request.ticketId,
            User:
                request.userName,
            Phone:
                request.phone,
            Reply:
                message.body
        }
    );

    

    await client.sendMessage(
        message.from,
        "✅ Your MFA approval has been recorded."
    );
}
/**
 * =====================================================
 * Cancel
 * =====================================================
 */

async function handleCancel(
    request,
    message
) {

    if (!request) {

        await client.sendMessage(
            message.from,
            "⚠️ No active MFA request found."
        );

        return;
    }

    if (
        request.expiresAt &&
        new Date(request.expiresAt) <
            new Date()
    ) {

        await queueSync({
            ticketId:
                request.ticketId,
            status:
                "Expired"
        });
        pendingStore.resolve(request.ticketId, "Expired");

        await client.sendMessage(
            message.from,
            "⌛ This MFA request has expired. Please create a new request."
        );

        return;
    }

    pendingStore.resolve(request.ticketId, "Rejected");

    await queueSync({
        ticketId:
            request.ticketId,
        status:
            "Rejected",
        isVerified:
            false,
        approvedOn:
            new Date().toISOString()
    });

    await queueNotify(
        {
            ticketId:
                request.ticketId,
            userName:
                request.userName,
            emailId:
                request.emailId,
            phone:
                request.phone
        },
        "Rejected"
    );

    logger.warning(
        "MFA REJECTED",
        {
            TicketID:
                request.ticketId,
            User:
                request.userName,
            Phone:
                request.phone,
            Reply:
                message.body
        }
    );

    await client.sendMessage(
        message.from,
        "❌ Your MFA request was rejected."
    );
}
module.exports = {
    // sendMessage,
    sendConfirmation,
    handleConfirm,
    handleCancel,
    processPendingTickets
};