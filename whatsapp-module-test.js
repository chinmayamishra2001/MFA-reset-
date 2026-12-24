const puppeteer = require("puppeteer");

(async () => {
    const browser = await puppeteer.launch({
        headless: false,
        args: ["--no-sandbox", "--disable-setuid-sandbox"]
    });

    const page = await browser.newPage();

    await page.goto("https://web.whatsapp.com", {
        waitUntil: "domcontentloaded",
        timeout: 60000
    });

    await new Promise(resolve => setTimeout(resolve, 20000));

    const result = await page.evaluate(() => {
        let moduleResult;

        try {
            moduleResult = {
                requireType: typeof window.require,
                requireLazyType: typeof window.requireLazy,
                websocketModel: window.require
                    ? window.require("WAWebSocketModel")
                    : "window.require unavailable"
            };
        } catch (error) {
            moduleResult = {
                error: error.message
            };
        }

        return {
            title: document.title,
            url: location.href,
            readyState: document.readyState,
            moduleResult
        };
    });

    console.log(JSON.stringify(result, null, 2));

    await browser.close();
})();
