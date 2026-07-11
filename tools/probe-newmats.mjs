import puppeteer from 'puppeteer-core';

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const browser = await puppeteer.launch({
	executablePath: CHROME, headless: true,
	args: ['--enable-unsafe-webgpu'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1400, height: 940, deviceScaleFactor: 1 });
page.on('console', (m) => console.log('[console]', m.text().slice(0, 600)));
page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 600)));
await page.goto('http://localhost:5199/', { waitUntil: 'domcontentloaded' });
{
	const t0 = Date.now();
	let ok = false;
	while (Date.now() - t0 < 420000) {
		try { ok = await page.evaluate(() => window.__app !== undefined); } catch {}
		if (ok) break;
		await new Promise((r) => setTimeout(r, 1000));
	}
	if (!ok) throw new Error('init timeout');
}

const res = await page.evaluate(() => {
	const { renderer, mats, quad, rtCapture } = window.__app;
	const out = {};
	for (const m of ['smaa', 'smaalin', 'traa', 'ssaa']) {
		try {
			quad.material = mats[m];
			renderer.setRenderTarget(rtCapture);
			quad.render(renderer);
			renderer.setRenderTarget(null);
			out[m] = 'OK';
		} catch (e) {
			out[m] = (e.stack || String(e)).slice(0, 1200);
		}
	}
	return out;
});
for (const [k, v] of Object.entries(res)) console.log(`--- ${k} ---\n${v}\n`);
await browser.close();
