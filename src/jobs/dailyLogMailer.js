const fs = require("fs");
const path = require("path");
const { sendMail } = require("../utils/mailer");

function getToday() {
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Africa/Lagos",
        year: "numeric",
        month: "2-digit",
        day: "2-digit"
    }).formatToParts(new Date());

    const date = Object.fromEntries(
        parts.map(({ type, value }) => [type, value])
    );

    return `${date.year}-${date.month}-${date.day}`;
}

async function sendDailyLogs() {
    const today = getToday();

    const logDir = path.join(
        process.cwd(),
        "logs",
        today
    );

    console.log("Checking log directory:", logDir);

    if (!fs.existsSync(logDir)) {
        throw new Error(`Log directory not found: ${logDir}`);
    }

    const files = fs.readdirSync(logDir).filter(file =>
        fs.statSync(path.join(logDir, file)).isFile()
    );

    if (files.length === 0) {
        throw new Error(`No log files found in ${logDir}`);
    }

    if (!process.env.TO_EMAIL) {
        throw new Error("TO_EMAIL is missing");
    }

    const attachments = files.map(file => ({
        filename: file,
        path: path.join(logDir, file)
    }));

    const result = await sendMail({
        to: process.env.TO_EMAIL,
        subject: `WhatsApp Bot Logs - ${today}`,
        text: `Daily WhatsApp API logs for ${today} are attached.`,
        attachments
    });

    console.log("Daily log email submitted.", result);
}

module.exports = { sendDailyLogs };
