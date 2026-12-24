/**
 * =====================================================
 * Local copy of sent confirmations (used with the outbox)
 * =====================================================
 *
 * When a confirmation is sent, the ticket is also kept here, so the
 * user's reply ("1" / "2") can be matched without reading Dataverse,
 * which may be unreachable at that moment (see utils/outbox.js).
 *
 *   status: "pending"  - waiting for the user's reply
 *           "resolved" - user replied (Approved / Rejected) or expired;
 *                        kept so a second reply cannot approve twice
 *                        while Dataverse still shows "Pending"
 *
 * Saved to data/pending.json. Records older than 24 h are removed.
 * Not used when OUTBOX_ENABLED=false.
 */

const fs = require("fs");
const path = require("path");

const logger = require("./logger");

const KEEP_MS = 24 * 60 * 60 * 1000;

function dataDir() {
    return process.env.OUTBOX_DIR || path.join(process.cwd(), "data");
}

function file() {
    return path.join(dataDir(), "pending.json");
}

let records = null;

function load() {
    if (records) return records;
    try {
        const parsed = JSON.parse(fs.readFileSync(file(), "utf8"));
        records = Array.isArray(parsed) ? parsed : [];
    } catch (error) {
        if (error.code !== "ENOENT") {
            logger.error("Pending Store Unreadable", { Error: error.message });
        }
        records = [];
    }
    return records;
}

function save() {
    try {
        const cutoff = Date.now() - KEEP_MS;
        records = records.filter(r => r.savedAt >= cutoff);
        fs.mkdirSync(dataDir(), { recursive: true });
        const tmp = `${file()}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(records, null, 2));
        fs.renameSync(tmp, file());
    } catch (error) {
        logger.error("Pending Store Not Saved", { Error: error.message });
    }
}

/**
 * Remember a sent confirmation. A newer confirmation for the same ticket
 * replaces the older one.
 */
function add({ ticketId, chatId, userName, emailId, phone, expiresAt }) {
    load();
    const id = String(ticketId);
    records = records.filter(r => r.ticketId !== id);
    records.push({
        ticketId: id,
        chatId: String(chatId),
        userName,
        emailId,
        phone,
        expiresAt,
        status: "pending",
        outcome: null,
        savedAt: Date.now()
    });
    save();
}

function remove(ticketId) {
    load();
    records = records.filter(r => r.ticketId !== String(ticketId));
    save();
}

/**
 * The newest still-pending record for this WhatsApp chat; if none is
 * pending, the newest record of any status; otherwise null.
 */
function findByChat(chatId) {
    load();
    const id = String(chatId).trim();
    const matches = records.filter(r => r.chatId === id);
    const pending = matches.filter(r => r.status === "pending");
    if (pending.length) return pending[pending.length - 1];
    return matches.length ? matches[matches.length - 1] : null;
}

function resolve(ticketId, outcome) {
    load();
    const record = records.find(r => r.ticketId === String(ticketId));
    if (record) {
        record.status = "resolved";
        record.outcome = outcome;
        save();
    }
}

function isResolved(ticketId) {
    load();
    const record = records.find(r => r.ticketId === String(ticketId));
    return Boolean(record && record.status === "resolved");
}

module.exports = {
    add,
    remove,
    findByChat,
    resolve,
    isResolved,
    _reset() {
        records = null;
    }
};
