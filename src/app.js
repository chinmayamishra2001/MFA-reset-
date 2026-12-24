require("dotenv").config();
const logger = require("./utils/logger");
const express = require("express");
const helmet = require("helmet");
const cors = require("cors");
const compression = require("compression");
const morgan = require("morgan");
const rateLimit = require("express-rate-limit");

const whatsappRoutes = require("./routes/whatsapp.routes");
const authRoutes = require("./routes/auth.routes");

const app = express();

/*
 * Security Checks
 */

app.disable("x-powered-by");

app.set("trust proxy", 1);
/*
 * Monitoring (passive): records each /api request's final status in
 * logs/<date>/monitoring.log for the daily report. Changes nothing.
 */
app.use(require("./monitoring/requestRecorder"));

/*
 * CORS
 */

const allowedOrigins = process.env.CORS_ORIGINS
    ? process.env.CORS_ORIGINS
        .split(",")
        .map((origin) => origin.trim())
    : [];

app.use(
    cors({
        origin(origin, callback) {

    if (!origin) {

        logger.info(
            "Non-browser request accepted"
        );

        return callback(null, true);
    }

    if (allowedOrigins.includes(origin)) {
        return callback(null, true);
    }

    logger.warning(
        "CORS blocked",
        {
            Origin: origin
        }
    );

    return callback(
        new Error("Blocked by CORS")
    );
}
    })
);

/*
 * Headers & Performance
 */

app.use(
    helmet({
        contentSecurityPolicy: false
    })
);

app.use(compression());

/*
 * Logging
 */

app.use(morgan("combined"));

/*
 * Request Body Limits
 */

app.use(
    express.json({
        limit: "10kb"
    })
);

/*
 * Rate Limiting
 */

// Burst protection
const limiter = rateLimit({
    windowMs: 1 * 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
        success: false,
        message: "Too many requests. Please try again later."
    }
});

// Daily quota - actual WhatsApp API usage only
const dailyLimiter = rateLimit({
    windowMs: 24 * 60 * 60 * 1000,
    max: 100,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
        success: false,
        message: "Daily request quota exceeded"
    }
});

// Global burst protection
app.use(limiter);

/*
 * Routes
 */

// Token generation
// POST /api/auth/token
//
// This route should NOT use the JWT auth middleware.

app.use("/api/auth", authRoutes);
// WhatsApp API routes
// Daily quota applies only to actual WhatsApp API usage.
app.use("/api/send-confirmation", dailyLimiter);
app.use("/api", whatsappRoutes);

/*
 * Root
 */

app.get("/", (req, res) => {
    res.json({
        success: true,
        application: "WhatsApp API",
        version: "1.0.0"
    });
});

/*
 * 404 Handler
 */

app.use((req, res) => {
    res.status(404).json({
        success: false,
        message: "Route not found"
    });
});

/*
 * Global Error Handler
 */

app.use((err, req, res, next) => {
    console.error(err);

    res.status(500).json({
        success: false,
        message:
            process.env.NODE_ENV === "production"
                ? "Internal Server Error"
                : err.message
    });
});

module.exports = app;