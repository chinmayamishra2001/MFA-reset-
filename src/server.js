
require("dotenv").config();

const https = require("https");
const fs = require("fs");
const path = require("path");
const cron = require("node-cron");

const { sendDailyLogs } = require("./jobs/dailyLogMailer");
const app = require("./app");
const whatsappService = require("./whatsapp/service");

const PORT = process.env.PORT || 8443;

const pfxPath = path.join(
    __dirname,
    "..",
    "certs",
    "server.pfx"
);

const httpsOptions = {
    pfx: fs.readFileSync(pfxPath),
    passphrase: process.env.SSL_PFX_PASSWORD
};

const server = https.createServer(httpsOptions, app);

server.listen(PORT, "0.0.0.0", async () => {
    console.log(`HTTPS server running on port ${PORT}`);
    

    try {
        await whatsappService.processPendingTickets();
    } catch (error) {
        console.error("WhatsApp startup error:", error);
    }
});

/*
 * Daily monitoring report (independent module). Off unless
 * DAILY_REPORT_ENABLED=true; a failure here never affects the API.
 */
try {
    require("./monitoring/scheduler").start();
} catch (error) {
    console.error("DAILY REPORT SCHEDULER NOT STARTED:", error.message);
}

server.on("error", (error) => {
    console.error("HTTPS server error:", error);
});
