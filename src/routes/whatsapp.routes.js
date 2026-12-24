const express = require("express");

const validateConfirmation = require("../middleware/validateConfirmation");
const auth = require("../middleware/auth");
const whatsapp = require("../whatsapp/service");

const router = express.Router();

/*
 * Public
 */
router.get("/health", (_, res) => {
    console.log("HEALTH HIT", new Date());
    res.json({
        status: "ok"
    });
});

/*
 * Protected
 */
router.use(auth);

// router.post("/send", async (req, res) => {
//     try {
//         await whatsapp.sendMessage(
//             req.body.phone,
//             req.body.message
//         );

//         return res.json({
//             success: true
//         });

//     } catch (error) {
//         console.error("SEND ERROR:", error);

//         return res.status(500).json({
//             success: false,
//             error: error.message
//         });
//     }
// });

router.post(
    "/send-confirmation",
    validateConfirmation,
    async (req, res) => {
        try {
            const {
                phone,
                ticketId,
                userName,
                emailId,
                countryCode
            } = req.body;

            const result = await whatsapp.sendConfirmation(
                phone,
                ticketId,
                userName,
                emailId,
                countryCode
            );

            // success stays true (Freshdesk automation relies on it).
            // delivery: "whatsapp" = message sent; "none" = not sent,
            // reason: "no_country_code" | "whatsapp_not_found".
            return res.json({
                success: true,
                delivery: result?.delivery,
                reason: result?.reason,
                duplicate: result?.duplicate || undefined
            });

        } catch (error) {
            console.error(
                "SEND CONFIRMATION ERROR:",
                error
            );

            return res.status(500).json({
                success: false,
                error: "Internal Server Error"
            });
        }
    }
);

module.exports = router;