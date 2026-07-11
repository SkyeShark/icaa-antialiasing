import puppeteer from 'puppeteer-core';

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const browser = await puppeteer.launch({
	executablePath: CHROME, headless: true,
	args: ['--enable-unsafe-webgpu'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1400, height: 940, deviceScaleFactor: 1 });
page.on('console', (m) => console.log('[console]', m.text().slice(0, 1500)));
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

const res = await page.evaluate(async () => {
	const { renderer, mats, quad, rtCapture } = window.__app;
	const errors = [];
	renderer.backend.device.addEventListener('uncapturederror', (e) => errors.push(e.error.message.slice(0, 800)));
	for (const m of ['ssaa', 'traa']) {
		errors.push('=== rendering ' + m + ' ===');
		try {
			quad.material = mats[m];
			renderer.setRenderTarget(rtCapture);
			quad.render(renderer);
			renderer.setRenderTarget(null);
			await renderer.readRenderTargetPixelsAsync(rtCapture, 0, 0, 1, 1);
		} catch (e) {
			errors.push('JS THROW: ' + (e.stack || String(e)).slice(0, 800));
		}
	}
	return errors;
});
for (const e of res) console.log(e, '\n');
await browser.close();
