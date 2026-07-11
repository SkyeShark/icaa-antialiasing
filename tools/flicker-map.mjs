// Captures per-pixel temporal-excess heatmaps for icaa and fxaa311.
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import fs from 'node:fs';

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const URL = process.env.APP_URL || 'http://localhost:5199/';
const OUT = path.resolve('artifacts');
fs.mkdirSync(OUT, { recursive: true });

const browser = await puppeteer.launch({
	executablePath: CHROME, headless: true,
	args: ['--enable-unsafe-webgpu', '--window-size=1500,1000'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1400, height: 940, deviceScaleFactor: 1 });
page.on('console', (m) => { if (/ERROR|error/i.test(m.text())) console.log('[page]', m.text().slice(0, 500)); });
await page.goto(URL, { waitUntil: 'domcontentloaded' });
{
	const t0 = Date.now();
	let ok = false;
	while (Date.now() - t0 < 420000) {
		try { ok = await page.evaluate(() => window.__app !== undefined); } catch {}
		if (ok) break;
		await new Promise((r) => setTimeout(r, 1000));
	}
	if (!ok) throw new Error('app init timeout');
}

for (const method of ['icaa', 'fxaa311']) {
	console.log('flicker map:', method);
	await page.evaluate((m) => window.__app.flickerMap(m, 12), method);
	const cv = await page.$('#heatmap');
	await cv.screenshot({ path: path.join(OUT, `flicker-${method}.png`) });
	await page.evaluate(() => window.__app.hideHeatmap());
	console.log('saved', `flicker-${method}.png`);
}

await browser.close();
console.log('DONE');
