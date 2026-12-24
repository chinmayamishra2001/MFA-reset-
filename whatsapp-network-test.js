const puppeteer = require("puppeteer");

(async () => {
    const browser = await puppeteer.launch({
        headless: false,
        args: ["--no-sandbox", "--disable-setuid-sandbox"]
    });

    const page = await browser.newPage();

    page.on("requestfailed", request => {
        console.log("FAILED REQUEST:", request.url());
        console.log("REASON:", request.failure()?.errorText);
    });

    page.on("response", response => {
        const request = response.request();
        if (
            request.resourceType() === "script" &&
            response.status() >= 400
        ) {
            console.log("SCRIPT HTTP ERROR:", response.status(), response.url());
        }
    });

    page.on("pageerror", error => {
        console.log("PAGE ERROR:", error.message);
    });

    try {
        await page.goto("https://web.whatsapp.com", {
            waitUntil: "domcontentloaded",
            timeout: 60000
        });

        await new Promise(resolve => setTimeout(resolve, 20000));

        const result = await page.evaluate(() => ({
            title: document.title,
            url: location.href,
            scripts: [...document.scripts]
                .map(s => s.src)
                .filter(Boolean)
        }));

        console.log("PAGE RESULT:");
        console.log(JSON.stringify(result, null, 2));

    } catch (error) {
        console.log("TEST ERROR:", error.message);
    }

    await browser.close();
})();
