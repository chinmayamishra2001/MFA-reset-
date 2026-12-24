/*
 * =====================================================================
 * Daily report scheduler
 * =====================================================================
 *
 * OFF unless DAILY_REPORT_ENABLED=true in .env, so deploying this module
 * changes nothing until it is configured.
 *
 *   DAILY_REPORT_ENABLED   true | false (default false)
 *   DAILY_REPORT_CRON      cron expression, server local time
 *                          (default "0 7 * * *" = 07:00 every day)
 *   DAILY_REPORT_CATCH_UP  true (default): shortly after a restart, send
 *                          yesterday's report if it was not sent yet
 *
 * Each run reports the PREVIOUS (complete) day. A day is sent once
 * (daily-report.sent.json). A failed send is retried up to 3 times,
 * 30 minutes apart. Nothing here can stop or slow the MFA flow.
 */

const { send, yesterday, alreadySent } = require("./dailyReport");

const RETRY_DELAY_MS = 30 * 60 * 1000;
const MAX_RETRIES = 3;
const CATCH_UP_DELAY_MS = 2 * 60 * 1000;

let task = null;
let running = false;

function boolEnv(name, fallback) {
    const raw = process.env[name];
    if (raw === undefined || raw === "") return fallback;
    return ["1", "true", "yes", "on"].includes(String(raw).toLowerCase());
}

async function runFor(date, attempt = 0) {
    if (running) return;
    running = true;
    try {
        const result = await send(date);
        if (result.sent) console.log(`DAILY REPORT SENT: ${date} (HTTP ${result.httpStatus})`);
        else console.log(`DAILY REPORT ${date}: ${result.skipped}`);
    } catch (error) {
        console.error(`DAILY REPORT FAILED: ${date}: ${error.message}`);
        if (attempt < MAX_RETRIES) {
            const timer = setTimeout(() => runFor(date, attempt + 1), RETRY_DELAY_MS);
            if (timer.unref) timer.unref();
        }
    } finally {
        running = false;
    }
}

function start() {
    if (!boolEnv("DAILY_REPORT_ENABLED", false)) {
        console.log("DAILY REPORT: disabled (set DAILY_REPORT_ENABLED=true to enable)");
        return null;
    }

    const cron = require("node-cron");
    const expression = process.env.DAILY_REPORT_CRON || "0 7 * * *";
    if (!cron.validate(expression)) {
        console.error(`DAILY REPORT: invalid DAILY_REPORT_CRON "${expression}", scheduler not started`);
        return null;
    }

    task = cron.schedule(expression, () => runFor(yesterday()), { name: "daily-mfa-report" });
    console.log(`DAILY REPORT: scheduled "${expression}" (server local time), reports the previous day`);

    if (boolEnv("DAILY_REPORT_CATCH_UP", true)) {
        const timer = setTimeout(() => {
            const date = yesterday();
            if (!alreadySent(date)) runFor(date);
        }, CATCH_UP_DELAY_MS);
        if (timer.unref) timer.unref();
    }
    return task;
}

function stop() {
    if (task) task.stop();
    task = null;
}

module.exports = {
    start,
    stop,
    runFor
};
