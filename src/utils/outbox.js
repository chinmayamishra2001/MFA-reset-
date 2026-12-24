/**
 * =====================================================
 * Outbox: background delivery to Dataverse / Power Automate
 * =====================================================
 *
 * Why: the server's outbound connection to Power Platform drops for
 * 30 s - 3.5 min every few minutes. A Dataverse status write or the Power Automate trigger
 * made inside the Freshdesk request or the WhatsApp reply failed whenever
 * it landed in such a window, so the user got no confirmation / no reset.
 *
 * Now those calls are queued here and the caller continues at once.
 * A background worker delivers the queue in order and keeps retrying
 * until the connection is back (up to OUTBOX_MAX_AGE_MS).
 *
 *   - Saved to data/outbox.json after every change: a restart loses nothing.
 *   - Per ticket, jobs run strictly in the order they were queued
 *     (Pending -> WhatsApp Sent -> Approved -> PAC Running -> notify).
 *     A ticket whose job is waiting blocks only that ticket.
 *   - A job is retried only when it is safe:
 *       * the request provably did not reach Power Platform
 *         (requestMayHaveBeenProcessed !== true), or
 *       * it is a status update (Approved, Rejected, ...), where sending
 *         the same status again changes nothing.
 *     A "Pending" create or a Power Automate trigger that MAY already have
 *     been processed is not resent (that could create a duplicate row or
 *     run the reset twice); it is logged for a manual check instead.
 *   - HTTP 4xx (except 408 / 429) is a permanent refusal: logged, not retried.
 *
 * OUTBOX_ENABLED=false restores the previous behaviour: every call runs
 * immediately inside the request and its error is thrown to the caller.
 *
 * Settings (.env):
 *   OUTBOX_ENABLED        default true
 *   OUTBOX_DIR            default <working folder>/data
 *   OUTBOX_MAX_AGE_MS     default 3600000 (1 h) - then the job is abandoned
 *   OUTBOX_RETRY_MAX_MS   default 120000 (longest wait between attempts)
 *   OUTBOX_INTERVAL_MS    default 15000 (worker check interval)
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const logger = require("./logger");

function intEnv(name, fallback) {
    const value = Number.parseInt(process.env[name], 10);
    return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function enabled() {
    return String(process.env.OUTBOX_ENABLED ?? "true").trim().toLowerCase() !== "false";
}

function dataDir() {
    return process.env.OUTBOX_DIR || path.join(process.cwd(), "data");
}

function queueFile() {
    return path.join(dataDir(), "outbox.json");
}

/* ---------------- persistence ---------------- */

let jobs = null; // loaded lazily

function load() {
    if (jobs) return jobs;
    try {
        const raw = fs.readFileSync(queueFile(), "utf8");
        const parsed = JSON.parse(raw);
        jobs = Array.isArray(parsed) ? parsed : [];
        if (jobs.length) {
            logger.info("Outbox Loaded", { Jobs: jobs.length });
        }
    } catch (error) {
        if (error.code !== "ENOENT") {
            // Keep the unreadable file for inspection, start empty.
            try {
                fs.renameSync(queueFile(), `${queueFile()}.corrupt-${Date.now()}`);
            } catch { /* ignore */ }
            logger.error("Outbox File Unreadable", { Error: error.message });
        }
        jobs = [];
    }
    return jobs;
}

function save() {
    try {
        fs.mkdirSync(dataDir(), { recursive: true });
        const tmp = `${queueFile()}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(jobs, null, 2));
        fs.renameSync(tmp, queueFile());
    } catch (error) {
        logger.error("Outbox Not Saved", { Error: error.message });
    }
}

/* ---------------- executors ---------------- */

const executors = {};

/**
 * register("sync", async payload => ...)
 * register("notify", async payload => ...)
 */
function register(kind, fn) {
    executors[kind] = fn;
}

function describe(job) {
    return job.kind === "notify"
        ? `Power Automate ${job.payload.confirmation || ""}`.trim()
        : `Dataverse "${job.payload.status || ""}"`;
}

/* ---------------- monitoring (passive) ---------------- */

function monitor(job, outcome, details = {}) {
    try {
        require("../monitoring/events").record("outbox", {
            ticketId: job.ticketId,
            kind: job.kind,
            status: job.payload.status || job.payload.confirmation,
            outcome,
            attempts: job.attempts,
            ...details
        });
    } catch {
        /* monitoring must never affect delivery */
    }
}

/* ---------------- submit ---------------- */

/**
 * Queue a call (or, with OUTBOX_ENABLED=false, run it now and throw on
 * failure exactly like before).
 */
async function submit(kind, payload, ticketId) {
    if (!executors[kind]) {
        throw new Error(`Outbox: no executor registered for "${kind}"`);
    }

    if (!enabled()) {
        return executors[kind](payload);
    }

    load();
    const job = {
        id: crypto.randomUUID(),
        kind,
        ticketId: String(ticketId ?? payload.ticketId ?? ""),
        payload,
        createdAt: Date.now(),
        attempts: 0,
        nextAttemptAt: 0,
        lastError: null
    };
    jobs.push(job);
    save();
    kick();
    return { queued: true, id: job.id };
}

function hasPendingFor(ticketId) {
    if (!enabled()) return false;
    load();
    const id = String(ticketId);
    return jobs.some(j => j.ticketId === id);
}

function size() {
    return enabled() ? load().length : 0;
}

/* ---------------- worker ---------------- */

let running = null;
let timer = null;
let kickPending = false;

function retryDelay(attempts) {
    const max = intEnv("OUTBOX_RETRY_MAX_MS", 120000);
    return Math.min(max, 15000 * 2 ** Math.max(0, attempts - 1));
}

function isPermanent(error) {
    const status = Number(error?.status || error?.response?.status || 0);
    return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

function mayDuplicate(job, error) {
    if (error?.requestMayHaveBeenProcessed !== true) return false;
    // 429 / 503: the service explicitly refused the request, nothing ran.
    const status = Number(error?.status || 0);
    if (status === 429 || status === 503) return false;
    // Resending a status update is harmless; resending a create or the
    // reset trigger is not.
    return job.kind === "notify" || job.payload.status === "Pending";
}

function drop(job, title, error) {
    jobs = jobs.filter(j => j !== job);
    logger.error(title, {
        TicketID: job.ticketId,
        Job: describe(job),
        Attempts: job.attempts,
        QueuedSince: new Date(job.createdAt).toISOString(),
        Error: error?.message || String(error || ""),
        Code: error?.code || "",
        Phase: error?.phase || "",
        HttpStatus: error?.status || ""
    });
}

async function runOnce() {
    load();
    const now = Date.now();
    const maxAge = intEnv("OUTBOX_MAX_AGE_MS", 3600000);
    const blocked = new Set();

    for (const job of [...jobs]) {
        if (blocked.has(job.ticketId)) continue;

        if (job.nextAttemptAt > Date.now()) {
            blocked.add(job.ticketId); // keep per-ticket order
            continue;
        }

        job.attempts += 1;

        try {
            await executors[job.kind](job.payload);

            jobs = jobs.filter(j => j !== job);
            save();
            monitor(job, "delivered", { delayMs: Date.now() - job.createdAt });

            if (job.attempts > 1) {
                logger.success("Outbox Delivered After Retry", {
                    TicketID: job.ticketId,
                    Job: describe(job),
                    Attempts: job.attempts,
                    DelaySeconds: Math.round((Date.now() - job.createdAt) / 1000)
                });
            }
        } catch (error) {
            job.lastError = String(error?.code || error?.message || error);

            if (isPermanent(error)) {
                drop(job, "Outbox Job Refused", error);
                monitor(job, "refused", { httpStatus: error?.status || null });
                // Later jobs of this ticket depend on this one: stop them too.
                blocked.add(job.ticketId);
            } else if (mayDuplicate(job, error)) {
                drop(job, "Outbox Job Needs Manual Check", error);
                monitor(job, "uncertain", { code: error?.code || null });
                blocked.add(job.ticketId);
            } else if (now - job.createdAt > maxAge) {
                drop(job, "Outbox Job Abandoned", error);
                monitor(job, "abandoned", { code: error?.code || null });
                blocked.add(job.ticketId);
            } else {
                job.nextAttemptAt = Date.now() + retryDelay(job.attempts);
                blocked.add(job.ticketId);
                monitor(job, "retrying", { code: error?.code || null, phase: error?.phase || null });
                logger.warning("Outbox Delivery Delayed", {
                    TicketID: job.ticketId,
                    Job: describe(job),
                    Attempts: job.attempts,
                    NextTryInSeconds: Math.round((job.nextAttemptAt - Date.now()) / 1000),
                    Code: error?.code || "",
                    Phase: error?.phase || ""
                });
            }
            save();
        }
    }
}

function run() {
    if (!running) {
        running = runOnce()
            .catch(error => logger.error("Outbox Worker Failed", { Error: error.message }))
            .finally(() => {
                running = null;
                if (kickPending) {
                    kickPending = false;
                    run();
                }
            });
    } else {
        kickPending = true;
    }
    return running;
}

function kick() {
    setImmediate(run);
}

function start() {
    if (!enabled() || timer) return;
    load();
    timer = setInterval(run, intEnv("OUTBOX_INTERVAL_MS", 15000));
    timer.unref();
    kick();
}

/**
 * Tests / shutdown: run until nothing is due right now.
 */
async function drain() {
    for (let i = 0; i < 50; i++) {
        await run();
        if (running) continue;
        const due = load().some(j => j.nextAttemptAt <= Date.now());
        if (!due) return;
    }
}

module.exports = {
    enabled,
    register,
    submit,
    hasPendingFor,
    size,
    start,
    drain,
    // tests
    _reset() {
        jobs = null;
        if (timer) clearInterval(timer);
        timer = null;
    }
};
