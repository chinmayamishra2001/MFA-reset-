const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizePhone, maskPhone } = require("../src/utils/phone");

function withDefault(code, fn) {
    const before = process.env.DEFAULT_COUNTRY_CODE;
    if (code === undefined) delete process.env.DEFAULT_COUNTRY_CODE;
    else process.env.DEFAULT_COUNTRY_CODE = code;
    try { fn(); } finally {
        if (before === undefined) delete process.env.DEFAULT_COUNTRY_CODE;
        else process.env.DEFAULT_COUNTRY_CODE = before;
    }
}

test("international numbers are kept as they are", () => withDefault(undefined, () => {
    assert.equal(normalizePhone("2348000000103"), "2348000000103");   // Nigeria
    assert.equal(normalizePhone("919800000001"), "919800000001");     // India
    assert.equal(normalizePhone("+234 803 123 4567"), "2348031234567");
    assert.equal(normalizePhone("+91 98765-43210"), "919876543210");
    assert.equal(normalizePhone("00919876543210"), "919876543210");
}));

test("local number without country code is never guessed", () => withDefault(undefined, () => {
    assert.equal(normalizePhone("8000000102"), null);   // NG or IN: ambiguous
    assert.equal(normalizePhone("08031234567"), null);
}));

test("countryCode from the request completes a local number", () => withDefault(undefined, () => {
    assert.equal(normalizePhone("8000000102", "234"), "2348000000102");
    assert.equal(normalizePhone("08000000102", "+234"), "2348000000102");
    assert.equal(normalizePhone("9876543210", "91"), "919876543210");
    // already international: countryCode is ignored
    assert.equal(normalizePhone("919800000001", "234"), "919800000001");
}));

test("DEFAULT_COUNTRY_CODE is used only when the request has none", () => withDefault("234", () => {
    assert.equal(normalizePhone("08031234567"), "2348031234567");
    assert.equal(normalizePhone("9876543210", "91"), "919876543210");
}));

test("invalid input returns null", () => withDefault(undefined, () => {
    assert.equal(normalizePhone(""), null);
    assert.equal(normalizePhone(null), null);
    assert.equal(normalizePhone("+12345"), null);
}));

test("maskPhone shows only the last 4 digits", () => {
    assert.equal(maskPhone("2348000000103"), "••••0103");
    assert.equal(maskPhone("12"), "••••");
});
