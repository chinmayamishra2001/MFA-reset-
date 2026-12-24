const express = require("express");
const jwt = require("jsonwebtoken");

const { getSecret } = require("../utils/secrets");

const router = express.Router();

router.post("/token", async (req, res) => {

    try {

        const apiKey = req.headers["x-api-key"];

        if (!apiKey) {

            return res.status(401).json({
                success: false,
                message: "API Key missing"
            });

        }

        const savedApiKey =
            await getSecret("API_KEY");

        if (apiKey !== savedApiKey) {

            return res.status(401).json({
                success: false,
                message: "Invalid API Key"
            });

        }

        const jwtSecret =
            await getSecret("JWT_SECRET");

        const token = jwt.sign(
            {
                service: "freshservice"
            },
            jwtSecret,
            {
                algorithm: "HS256",
                issuer: "whatsapp-api",
                audience: "freshservice",
                expiresIn: "10m"
            }
        );

        return res.status(200).json({
            success: true,
            token,
            expiresIn: "10m"
        });

    } catch (error) {

        console.error(
            "TOKEN ERROR:",
            error
        );

        return res.status(500).json({
            success: false,
            message:
                "Unable to generate token"
        });

    }

});

module.exports = router;