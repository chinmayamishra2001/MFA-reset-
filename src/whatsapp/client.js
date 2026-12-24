const { Client, LocalAuth } = require("whatsapp-web.js");
const fs = require("fs");
const path = require("path");

const logger = require("../utils/logger");
const {
    getAllPendingRequests,
    syncTransaction
} = require("../utils/dataverseSync");
let ready = false;

const client = new Client({
    authStrategy: new LocalAuth(),
    puppeteer: {
        headless: false,
        args: [
            "--disable-setuid-sandbox",
            "--disable-dev-shm-usage",
            "--disable-gpu",
            "--no-first-run",
            "--no-zygote",
            "--no-sandbox"
        ]
    }
});



/*
|-------------------------------------------------------------------------- m
| Ready
|--------------------------------------------------------------------------
*/

client.on("ready", () => {
    ready = true;

    console.log("READY EVENT FIRED");
    console.log("ready =", ready);

    logger.success("WhatsApp Client Ready");
});




/*
|--------------------------------------------------------------------------
| Authenticated
|--------------------------------------------------------------------------
*/

client.on("authenticated", () => {
    console.log("AUTHENTICATED EVENT FIRED");
    logger.success("WhatsApp Authenticated");
});


/*
|--------------------------------------------------------------------------
| Auth Failure
|--------------------------------------------------------------------------
*/

client.on(
    "auth_failure",
    (message) => {

        ready = false;

        logger.error(
            "WhatsApp Authentication Failed",
            {
                Message: message
            }
        );

    }
);

/*
|--------------------------------------------------------------------------
| Disconnected
|--------------------------------------------------------------------------
*/

client.on("disconnected", reason => {
    ready = false;

    console.log("DISCONNECTED:", reason);
    console.log("ready =", ready);

    logger.warning("WhatsApp Disconnected", {
        Reason: reason
    });
});
/*
|--------------------------------------------------------------------------
| State Change
|--------------------------------------------------------------------------
*/

client.on(
    "change_state",
    state => {

        logger.info(
            "WhatsApp State Changed",
            {
                State: state
            }
        );

    }
);
function toPending(record) {
    return {
        phone: record.phone,
        request: {
            type: "confirm",
            ticketId: record.ticketId,
            userName: record.userName,
            emailId: record.emailId,
            phone: record.phone,
            expiresAt: record.expiresAt
        }
    };
}

async function findPendingByChat(chatId) {

    /*
     * Outbox mode: confirmations sent by this server are kept locally
     * (utils/pendingStore.js), so a reply is matched without Dataverse,
     * which may be unreachable or not yet updated.
     */
    const outbox = require("../utils/outbox");
    const pendingStore = require("../utils/pendingStore");

    if (outbox.enabled()) {
        const local = pendingStore.findByChat(chatId);

        if (local && local.status === "pending") {

            if (local.expiresAt && new Date(local.expiresAt) < new Date()) {

                await outbox.submit("sync", {
                    ticketId: local.ticketId,
                    status: "Expired"
                }, local.ticketId);

                pendingStore.resolve(local.ticketId, "Expired");

                return {
                    expired: true,
                    ticketId: local.ticketId
                };
            }

            console.log("PENDING REQUEST FOUND (local):", local.ticketId);
            return toPending(local);
        }

        // Already answered here (its Dataverse update may still be
        // queued): do not fall back to the "Pending" row in Dataverse,
        // or a second reply would approve twice.
        if (local && local.outcome === "Expired") {
            return {
                expired: true,
                ticketId: local.ticketId
            };
        }

        if (local) {
            console.log("REQUEST ALREADY ANSWERED (local):", local.ticketId);
            return null;
        }
    }

    // Not sent by this server's local store (e.g. sent before this
    // version): look it up in Dataverse as before.
    const pendingTickets =
        (await getAllPendingRequests()).filter(ticket =>
            !(outbox.enabled() &&
                pendingStore.isResolved(ticket.cr0f1_ticketid)));

        console.log(
    "CHAT ID FROM WHATSAPP:",
    chatId
);

pendingTickets.forEach(ticket => {

    console.log(
        "TICKET CORRELATION:",
        ticket.cr0f1_correlationid
    );

});

    logger.info(
        `Found ${pendingTickets.length} pending ticket(s)`
    );

    const phone = chatId
        .replace("@c.us", "")
        .replace(/\D/g, "");

    const record = pendingTickets.find(
    ticket =>
        ticket.cr0f1_correlationid === chatId
);

    if (!record) {
        return null;
    }

    if (
        record.cr0f1_expiresat &&
        new Date(record.cr0f1_expiresat) <
        new Date()
    ) {

        // Queued in outbox mode; runs immediately otherwise.
        await outbox.submit("sync", {
            ticketId:
                record.cr0f1_ticketid,
            status:
                "Expired"
        }, record.cr0f1_ticketid);

        // Tell the caller it expired, so the user gets an answer
        // instead of silence.
        return {
            expired: true,
            ticketId: record.cr0f1_ticketid
        };
    }

    return {
    phone:
        record.cr0f1_phone,

    request: {
        type: "confirm",

        ticketId:
            record.cr0f1_ticketid,

        userName:
            record.cr0f1_username,

        emailId:
            record.cr0f1_emailid,

        phone:
            record.cr0f1_phone,

        expiresAt:
            record.cr0f1_expiresat
    }
};
}

/*
|--------------------------------------------------------------------------
| Incoming Messages
|--------------------------------------------------------------------------
*/

client.on(
    "message",
    async message => {

        try {

            if (message.fromMe) {
                return;
            }

            // WhatsApp also delivers events with no text (encryption /
            // system notifications, typically right after the first
            // message to a new contact). They are not replies: without
            // this check each one was answered with "Invalid reply".
            if (!String(message.body || "").trim()) {
                return;
            }

            const whatsapp =
                require("./service");

            // const pending =
            //     await findPendingByChat(
            //         message.from
            //     );
                console.log(
    "MESSAGE RECEIVED:",
    message.body,
    message.from
);

const pending =
    await findPendingByChat(
        message.from
    );
//     await getPendingRequest(

// "919800000002"

// );

console.log(
    "PENDING:",
    JSON.stringify(
        pending,
        null,
        2
    )
);
            /*
             * Ignore ALL normal chats
             */
           if (!pending) {

    console.log(
        "NO PENDING REQUEST FOUND"
    );

    return;
}

            if (pending.expired) {

                logger.warning(
                    "MFA Reply After Expiry",
                    {
                        TicketID: pending.ticketId
                    }
                );

                await client.sendMessage(
                    message.from,
                    `⌛ This confirmation request (Ticket ID: ${pending.ticketId}) has expired, so your reply was not applied.\n\nPlease contact the service desk to request a new confirmation.`
                );

                return;
            }

            const phone =
                pending.phone;

            const request =
                pending.request;

            const body = String(
                message.body || ""
            )
                .trim()
                .toLowerCase();

            logger.audit(
                "MFA Reply Received",
                {
                    TicketID:
                        request.ticketId,
                    Phone:
                        phone,
                    Reply:
                        body
                }
            );

            /*
            |--------------------------------------------------------------------------
            | Confirmation Flow
            |--------------------------------------------------------------------------
            */
           
console.log(
    "REQUEST TYPE:",
    request.type
);

console.log(
    "BODY:",
    body
);
            if (
                request.type === "confirm"
            ) {

                if (
                    body === "1" ||
                    body === "confirm" ||
                    body === "yes"
                ) {

                await whatsapp
                    .handleConfirm(
                    request,
                    message
                );  

                    return;
                }

                if (
                    body === "2" ||
                    body === "cancel" ||
                    body === "no"
                ) {

                await whatsapp
                    .handleCancel(
                    request,
                    message
                );

                    return;
                }

                await client.sendMessage(
                    message.from,
                    "⚠️ Invalid reply.\n\nReply with:\n1️⃣ Confirm\n2️⃣ Cancel"
                );

                return;
            }

        } catch (error) {

    console.error(
        "MESSAGE HANDLER ERROR:"
    );

    console.error(error);

    logger.error(
        "Message Handler Failed",
        {
            Message:
                error?.message ||
                JSON.stringify(error),

            Stack:
                error?.stack || "",

            // Present when the failure came from Dataverse / Power Automate
            Code: error?.code || "",
            Phase: error?.phase || "",
            HttpStatus: error?.status || "",
            Attempts: error?.attempts || "",
            Operation: error?.operation || ""
        }
    );

    // Without this the user gets no answer at all when Dataverse /
    // Power Automate cannot be reached, and it looks like WhatsApp
    // stopped sending.
    try {
        await client.sendMessage(
            message.from,
            "⚠️ We could not process your reply because of a temporary network problem. Please try again in a few minutes."
        );
    } catch (sendError) {
        logger.error(
            "Failure Notice Not Sent",
            {
                Message: sendError?.message || String(sendError)
            }
        );
    }
}

    }
);

/*
|--------------------------------------------------------------------------
| Initialize
|--------------------------------------------------------------------------
*/
client.initialize().catch(error => {
    ready = false;

    console.error(
        "WHATSAPP INITIALIZATION FAILED:",
        error.message
    );

    logger.error(
        "WhatsApp Initialization Failed",
        {
            Message: error.message,
            Stack: error.stack || ""
        }
    );
});

/*
|--------------------------------------------------------------------------
| Exports
|--------------------------------------------------------------------------
*/

module.exports = {

    client,

    isClientReady() {
        return ready;
    }

};