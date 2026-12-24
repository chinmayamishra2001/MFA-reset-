const jwt = require("jsonwebtoken");

const {
    getSecret
} = require("../utils/secrets");

module.exports = async (
    req,
    res,
    next
) => {

    try {

        const apiKey =
            req.headers["x-api-key"];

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

        const authHeader =
            req.headers.authorization;

        if (!authHeader) {

            return res.status(401).json({
                success: false,
                message:
                    "Authorization token missing"
            });

        }

        const parts =
            authHeader.split(" ");

        if (
            parts.length !== 2 ||
            parts[0] !== "Bearer"
        ) {

            return res.status(401).json({
                success: false,
                message:
                    "Invalid authorization format"
            });

        }

        const token =
            parts[1];

        const jwtSecret =
            await getSecret(
                "JWT_SECRET"
            );

        const decoded =
            jwt.verify(
                token,
                jwtSecret,
                {
                    algorithms: [
                        "HS256"
                    ],
                    issuer:
                        "whatsapp-api",
                    audience:
                        "freshservice"
                }
            );

        req.user = decoded;

        next();

    } catch (error) {

        console.error(
            "AUTH ERROR:",
            error.message
        );

        return res.status(401).json({
            success: false,
            message:
                "Invalid or expired token"
        });

    }

};