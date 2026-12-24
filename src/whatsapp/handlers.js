const { client } = require("./client");
const whatsappService = require("./service");
const {
    getPendingRequest
} = require("../utils/dataverseSync");

function normalizePhone(value) {
    return String(value)
        .replace("@c.us", "")
        .replace("@lid", "")
        .replace(/\D/g, "");
}

function initializeHandlers() {

    console.log(
        "Registering WhatsApp Handlers..."
    );

    client.on(
        "message",
        async (message) => {

            try {

                if (message.fromMe) {
                    return;
                }

                const text =
                    (message.body || "")
                    .trim()
                    .toLowerCase();

                const phone =
                    normalizePhone(
                        message.from
                    );

                console.log("");
                console.log(
                    "=============================="
                );
                console.log(
                    "Incoming Message"
                );
                console.log(
                    "From :",
                    phone
                );
                console.log(
                    "ChatID :",
                    message.from
                );
                console.log(
                    "Text :",
                    text
                );
                console.log(
                    "=============================="
                );

                // IMPORTANT:
                // Lookup by chat id, not phone
                const pending =
                    await getPendingRequest(
                        message.from
                    );

                console.log(
                    "PENDING:",
                    JSON.stringify(
                        pending,
                        null,
                        2
                    )
                );

                if (!pending) {

                    console.log(
                        "NO PENDING REQUEST FOUND"
                    );

                    await client.sendMessage(
                        message.from,
                        "⚠️ No active MFA request found."
                    );

                    return;
                }

                if (
                    text === "1" ||
                    text === "confirm"
                ) {

                    console.log(
                        "APPROVE REQUEST"
                    );

                    await whatsappService
                        .handleConfirm(
                            pending,
                            message
                        );

                    return;
                }

                if (
                    text === "2" ||
                    text === "cancel"
                ) {

                    console.log(
                        "REJECT REQUEST"
                    );

                    await whatsappService
                        .handleCancel(
                            pending,
                            message
                        );

                    return;
                }

                await client.sendMessage(
                    message.from,
                    "Please reply with:\n\n1️⃣ Confirm\n2️⃣ Cancel"
                );

            } catch (error) {

                console.error(
                    "HANDLER ERROR"
                );

                console.error(error);

            }
        }
    );
}

module.exports = {
    initializeHandlers
};