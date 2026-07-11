import puppeteer from 'puppeteer-core';

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const browser = await puppeteer.launch({
	executablePath: CHROME, headless: true,
	args: ['--enable-unsafe-webgpu', '--window-size=1500,1000'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1400, height: 940, deviceScaleFactor: 1 });
page.on('console', (m) => console.log('[console]', m.text().slice(0, 1500)));
page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 1500)));
await page.goto('http://localhost:5199/', { waitUntil: 'domcontentloaded' });

for (let i = 0; i < 24; i++) {
	await new Promise((r) => setTimeout(r, 5000));
	const st = await page.$eval('#status', (el) => el.textContent).catch(() => 'n/a');
	const app = await page.evaluate(() => window.__app !== undefined).catch(() => 'evalfail');
	console.log(`t=${(i + 1) * 5}s status="${st}" app=${app}`);
	if (app === true) break;
}
await browser.close();
