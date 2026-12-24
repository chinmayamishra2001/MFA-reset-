/*
 * Phone number normalisation for WhatsApp (international format, digits
 * only, no "+", e.g. 2348031234567 or 919876543210).
 *
 * WhatsApp reads the digits as a full international number. A number
 * without its country code is therefore NOT safe to send: 8000000102 can
 * be Nigerian (+234 800 000 0102) or Indian (+91 80000 00102), and
 * WhatsApp may match it to someone else entirely. For an MFA reset that
 * would let a stranger approve it, so we never guess:
 *
 *   "+234 803 123 4567"  -> 2348031234567   (explicit "+")
 *   "00919876543210"     -> 919876543210    (international "00" prefix)
 *   "2348031234567"      -> 2348031234567   (11-15 digits, no leading 0)
 *   "08031234567" / "8000000102" (local number, no country code):
 *       -> countryCode from the request, else DEFAULT_COUNTRY_CODE (.env)
 *          is added, dropping the leading 0
 *       -> neither set: null (caller emails the user instead)
 */

const VALID_INTERNATIONAL = /^[1-9][0-9]{10,14}$/;

function digitsOnly(value) {
    return String(value ?? "").replace(/\D/g, "");
}

function valid(number) {
    return VALID_INTERNATIONAL.test(number) ? number : null;
}

/**
 * @param {string} phone        number as received (spaces, +, - allowed)
 * @param {string} [countryCode] optional country calling code, e.g. "234" or "+91"
 * @returns {string|null} international digits, or null if it cannot be
 *                        determined safely
 */
function normalizePhone(phone, countryCode) {
    const raw = String(phone ?? "").trim();
    let digits = digitsOnly(raw);

    if (!digits) return null;

    if (raw.startsWith("+")) return valid(digits);

    if (digits.startsWith("00")) return valid(digits.slice(2));

    const isLocal = digits.startsWith("0") || digits.length <= 10;
    if (!isLocal) return valid(digits);

    const code = digitsOnly(countryCode) || digitsOnly(process.env.DEFAULT_COUNTRY_CODE);
    if (!code) return null;

    digits = digits.replace(/^0+/, "");
    return valid(code + digits);
}

/** Last 4 digits only, for messages and logs shown to people. */
function maskPhone(phone) {
    const digits = digitsOnly(phone);
    return digits.length >= 4 ? `••••${digits.slice(-4)}` : "••••";
}

module.exports = {
    normalizePhone,
    maskPhone
};
