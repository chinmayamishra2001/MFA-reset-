const puppeteer = require("puppeteer");

(async () => {
    const browser = await puppeteer.launch({
        headless: false,
        args: ["--no-sandbox", "--disable-setuid-sandbox"]
    });

    const page = await browser.newPage();

    page.on("pageerror", e =>
        console.log("PAGE ERROR:", e.message)
    );

    page.on("console", msg => {
        if (msg.type() === "error")
            console.log("BROWSER ERROR:", msg.text());
    });

    page.on("requestfailed", req => {
        console.log("REQUEST FAILED:", req.url(), req.failure()?.errorText);
    });

    try {
        console.log("Opening WhatsApp Web...");

        await page.goto("https://web.whatsapp.com", {
            waitUntil: "domcontentloaded",
            timeout: 60000
        });

        await new Promise(resolve => setTimeout(resolve, 20000));

        const result = await page.evaluate(() => {
            let moduleResult;

            try {
                if (typeof window.require !== "function") {
                    moduleResult = "window.require unavailable";
                } else {
                    const module = window.require("WAWebSocketModel");

                    moduleResult = module === null
                        ? "WAWebSocketModel returned null"
                        : {
                            moduleExists: true,
                            socketExists: !!module?.Socket,
                            state: module?.Socket?.state ?? null
                        };
                }
            } catch (e) {
                moduleResult = "ERROR: " + e.message;
            }

            return {
                title: document.title,
                url: location.href,
                readyState: document.readyState,
                moduleResult
            };
        });

        console.log("DIAGNOSTIC RESULT:");
        console.log(JSON.stringify(result, null, 2));

    } catch (e) {
        console.log("TEST FAILED:", e.message);
    }

    await browser.close();
})();
