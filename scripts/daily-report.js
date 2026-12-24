#!/usr/bin/env node
/*
 * Daily MFA monitoring report: preview or send manually.
 *
 * Run from the application folder (the one pm2 runs from, containing logs\):
 *
 *   npm run report:daily                         preview yesterday (files only)
 *   npm run report:daily -- --date 2026-12-21    preview a given day
 *   npm run report:daily -- --date 2026-12-21 --send          send it
 *   npm run report:daily -- --date 2026-12-21 --send --force  send again
 *   --logs <folder>   logs folder (default: .\logs)
 *
 * Preview never sends anything; it writes daily-report.html (open it in a
 * browser), daily-report.json and the CSV files into logs\<date>\.
 */

require("dotenv").config();
const path = require("path");

function parseArgs(argv) {
    const args = { date: null, send: false, force: false, logs: null };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === "--date") args.date = argv[++i];
        else if (a === "--send") args.send = true;
        else if (a === "--force") args.force = true;
        else if (a === "--logs") args.logs = argv[++i];
        else if (a === "--help" || a === "-h") args.help = true;
    }
    return args;
}

(async () => {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
        console.log("Usage: node scripts/daily-report.js [--date YYYY-MM-DD] [--send] [--force] [--logs <folder>]");
        return;
    }
    if (args.logs) process.env.MONITORING_LOG_ROOT = path.resolve(args.logs);

    const { generate, send, yesterday, isValidDate } = require("../src/monitoring/dailyReport");
    const date = args.date || yesterday();
    if (!isValidDate(date)) {
        console.error(`Invalid --date "${date}" (expected YYYY-MM-DD)`);
        process.exitCode = 2;
        return;
    }

    try {
        if (args.send) {
            // A manual send from the wrong folder would mail an empty report.
            const fs = require("fs");
            const { logRoot } = require("../src/monitoring/events");
            const dayDir = path.join(logRoot(), date);
            if (!fs.existsSync(dayDir) && !args.force) {
                console.error(`No log folder ${dayDir}\nRun this from the application folder pm2 uses (the one containing logs\\), or pass --logs <folder>. Nothing was sent.`);
                process.exitCode = 2;
                return;
            }
            const result = await send(date, { force: args.force });
            if (result.sent) console.log(`Sent report for ${date} (HTTP ${result.httpStatus}).\nSubject: ${result.subject}`);
            else console.log(`Not sent: ${result.skipped}`);
            if (result.saved) console.log(`Saved: ${result.saved.html}`);
        } else {
            const { report, saved, subject } = generate(date);
            console.log(`Subject : ${subject}`);
            console.log(`Health  : ${report.health.status} - ${report.health.reasons.join("; ")}`);
            console.log("Summary :", JSON.stringify(report.summary));
            console.log(`Network errors: ${report.network.errors.length}`);
            console.log("\nFiles:");
            for (const f of Object.values(saved)) console.log(`  ${f}`);
            console.log("\nPreview only, nothing was sent. Add --send to send it to Power Automate.");
        }
    } catch (error) {
        console.error(`Daily report failed: ${error.message}`);
        if (error.saved && error.saved.html) console.error(`Report was saved locally: ${error.saved.html}`);
        process.exitCode = 1;
    } finally {
        // resilientHttp keep-warm timers must not keep the CLI alive
        try {
            const key = require.resolve("../src/utils/resilientHttp");
            if (require.cache[key]) require.cache[key].exports.stopKeepWarm();
        } catch { /* not loaded */ }
        setTimeout(() => process.exit(process.exitCode || 0), 200);
    }
})();
