/*
 * =====================================================================
 * Store a secret in Windows Credential Manager (keytar)
 * =====================================================================
 *
 * The application reads these secrets at run time from Credential
 * Manager, service "WhatsAppAPI". This script only stores them, and
 * never contains or prints a secret value.
 *
 * Usage (run from the application folder):
 *   node src/setup-secrets.js <NAME>
 *   -> prompts for the value, then stores it
 *
 * Supported names:
 *   API_KEY, JWT_SECRET, DATAVERSE_SYNC_URL,
 *   DAILY_REPORT_FLOW_URL, DAILY_REPORT_SHARED_KEY
 *
 * The application is not affected by this file: it is a manual tool
 * and is not loaded by src/server.js.
 */

const readline = require("readline");
const keytar = require("keytar");

const SERVICE = "WhatsAppAPI";
const ALLOWED = [
    "API_KEY",
    "JWT_SECRET",
    "DATAVERSE_SYNC_URL",
    "DAILY_REPORT_FLOW_URL",
    "DAILY_REPORT_SHARED_KEY"
];

function ask(question) {
    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    });
    return new Promise(resolve => rl.question(question, answer => {
        rl.close();
        resolve(answer.trim());
    }));
}

async function main() {
    const name = process.argv[2];

    if (!ALLOWED.includes(name)) {
        console.error(`Usage: node src/setup-secrets.js <${ALLOWED.join("|")}>`);
        process.exit(1);
    }

    const value = await ask(`Value for ${name}: `);
    if (!value) {
        console.error("No value entered. Nothing was stored.");
        process.exit(1);
    }

    await keytar.setPassword(SERVICE, name, value);
    console.log(`${name} stored in Windows Credential Manager (service "${SERVICE}").`);
}

main().catch(error => {
    console.error("Could not store the secret:", error.message);
    process.exit(1);
});
