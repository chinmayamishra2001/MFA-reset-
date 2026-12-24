const {
    body,
    validationResult
} = require("express-validator");

module.exports = [

    // Accept the formats people type: "+234 803-123 4567", "(0803) 123 4567".
    // Spaces, dashes, dots and brackets are removed; a leading "+" is kept
    // because it marks an international number (see src/utils/phone.js).
    body("phone")
        .isString()
        .customSanitizer(value => String(value).trim().replace(/[\s\-().]/g, ""))
        .matches(/^\+?[0-9]{6,16}$/)
        .withMessage(
            "Phone number must contain 6 to 15 digits, optionally starting with +"
        ),

    // Optional country calling code, e.g. "234" or "+91", used when the
    // phone number has no country code.
    body("countryCode")
        .optional({ values: "falsy" })
        .customSanitizer(value => String(value).trim())
        .matches(/^\+?[0-9]{1,4}$/)
        .withMessage(
            "countryCode must be 1 to 4 digits, optionally starting with +"
        ),
    
    body("emailId")
        .isEmail()
        .withMessage(
            "Valid Email ID required"
        ),

    body("ticketId")
    .isString()
    .matches(/^[0-9]{1,20}$/)
    .isLength({
        min: 4,
        max: 10
    })
    .withMessage(
        "Ticket ID must be between 1 and 20 characters"),

    body("userName")
        .matches(/^[A-Za-z0-9 .]+$/)
        .withMessage(
            "Username can contain only alphabets, numbers, spaces and periods"
        )
        .isLength({min: 1, max: 50 }),

    (req, res, next) => {

        const errors = validationResult(req);

        if (!errors.isEmpty()) {
            // Log which fields failed (names only, never values: they
            // hold personal data) so rejected Freshdesk calls can be
            // diagnosed from the server log.
            console.log(
                "SEND CONFIRMATION REJECTED (400): invalid field(s):",
                [...new Set(errors.array().map(e => e.path || e.param))].join(", "),
                "| ticketId:",
                /^[0-9]{1,20}$/.test(String(req.body?.ticketId || "")) ? req.body.ticketId : "(invalid)"
            );

            return res.status(400).json({
                success: false,
                errors: errors.array()
            });
        }

        next();
    }
];
``