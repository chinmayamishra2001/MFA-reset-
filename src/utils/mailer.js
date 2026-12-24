const dns = require("dns").promises;
const nodemailer = require("nodemailer");

/*
 * SMTP over IPv4 only.
 *
 * The application server has no IPv6 route. nodemailer resolves both IPv4 and IPv6
 * and reports only the LAST error, so a failed IPv4 connection showed
 * up as a misleading "ENETUNREACH 2603:...". We resolve IPv4
 * ourselves, connect to the IP, and keep TLS validated against the real
 * hostname (servername).
 */
const SMTP_HOST = process.env.SMTP_HOST || "smtp-mail.outlook.com";
const SMTP_PORT = Number(process.env.SMTP_PORT) || 587;
const MAX_ADDRESSES = 3;

function buildTransport(address) {
    return nodemailer.createTransport({
        host: address,
        servername: SMTP_HOST,
        port: SMTP_PORT,
        secure: false,
        requireTLS: true,
        auth: {
            // Read at send time, so secrets loaded after startup are used.
            user: process.env.SMTP_USER,
            pass: process.env.SMTP_PASS
        },
        tls: {
            rejectUnauthorized: true,
            servername: SMTP_HOST
        },
        connectionTimeout: 15000,
        greetingTimeout: 15000,
        socketTimeout: 15000
    });
}

async function resolveIPv4() {
    const addresses = await dns.lookup(SMTP_HOST, { family: 4, all: true });
    return addresses.map(a => a.address).slice(0, MAX_ADDRESSES);
}

/**
 * Try each IPv4 address in turn. Only connection-level failures move on
 * to the next address: an SMTP rejection (auth, recipient, ...) is final.
 */
async function sendMail({ to, subject, text, attachments }) {
    const addresses = await resolveIPv4();
    if (!addresses.length) {
        throw new Error(`No IPv4 address found for ${SMTP_HOST}`);
    }

    let lastError;
    for (const address of addresses) {
        const transport = buildTransport(address);
        try {
            return await transport.sendMail({
                from: `"WhatsApp Bot" <${process.env.SMTP_USER}>`,
                to,
                subject,
                text,
                attachments
            });
        } catch (error) {
            lastError = error;
            const connectionFailure = ["ETIMEDOUT", "ECONNECTION", "ESOCKET", "EDNS"].includes(error.code);
            console.log(
                `SMTP ERROR: ${SMTP_HOST} (${address}:${SMTP_PORT}) ${error.code || ""} ${error.message}`
            );
            if (!connectionFailure) break;
        } finally {
            if (typeof transport.close === "function") transport.close();
        }
    }
    throw lastError;
}

// Verify once at startup (IPv4), for visibility only.
(async () => {
    let transport;
    try {
        const [address] = await resolveIPv4();
        transport = buildTransport(address);
        await transport.verify();
        console.log(`SMTP READY (${SMTP_HOST} via ${address})`);
    } catch (err) {
        console.log(`SMTP ERROR: ${SMTP_HOST} ${err.code || ""} ${err.message}`);
    } finally {
        if (transport) if (typeof transport.close === "function") transport.close();
    }
})();

module.exports = {
    sendMail
};
