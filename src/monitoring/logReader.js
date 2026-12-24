/*
 * Readers for the existing daily log files (read-only).
 *
 *  app.log / audit.log / error.log / callback.log : text blocks written
 *      by src/utils/logger.js
 *  network.log    : JSON lines (src/utils/resilientHttp.js)
 *  monitoring.log : JSON lines (src/monitoring/*)
 */

const fs = require("fs");
const path = require("path");

const SEPARATOR = /^={20,}\s*$/m;

/** "2026-12-21 19:27:46" (server local time) -> Date */
function parseLocalDateTime(text) {
    const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(String(text || "").trim());
    if (!m) return null;
    return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
}

function parseBlocks(text) {
    const blocks = [];
    for (const chunk of String(text || "").split(SEPARATOR)) {
        const lines = chunk.split(/\r?\n/);
        const block = { time: null, level: null, title: null, fields: {} };
        for (const line of lines) {
            const m = /^([^:]+?)\s*:\s?(.*)$/.exec(line);
            if (!m) continue;
            const key = m[1].trim();
            const value = m[2].trim();
            if (key === "Date" && block.time === null) block.time = parseLocalDateTime(value);
            else if (key === "Level" && block.level === null) block.level = value;
            else if (key === "Title" && block.title === null) block.title = value;
            else if (block.title !== null) block.fields[key] = value;
        }
        if (block.title && block.time) blocks.push(block);
    }
    return blocks;
}

function parseJsonLines(text) {
    const out = [];
    for (const line of String(text || "").split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
            out.push(JSON.parse(line));
        } catch {
            /* skip a damaged line */
        }
    }
    return out;
}

function readIfExists(file) {
    try {
        return fs.readFileSync(file, "utf8");
    } catch {
        return "";
    }
}

/**
 * Everything the application logged for one local day.
 * Missing files are simply empty.
 */
function readDay(logsDir, date) {
    const dir = path.join(logsDir, date);
    const blocks = [];
    for (const file of ["app", "audit", "error", "callback"]) {
        for (const block of parseBlocks(readIfExists(path.join(dir, `${file}.log`)))) {
            blocks.push({ ...block, file });
        }
    }
    blocks.sort((a, b) => a.time - b.time);

    return {
        dir,
        exists: fs.existsSync(dir),
        blocks,
        network: parseJsonLines(readIfExists(path.join(dir, "network.log"))),
        monitoring: parseJsonLines(readIfExists(path.join(dir, "monitoring.log")))
    };
}

module.exports = {
    readDay,
    parseBlocks,
    parseJsonLines,
    parseLocalDateTime
};
