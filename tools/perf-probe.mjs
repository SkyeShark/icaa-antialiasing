// Probes GPU timestamp semantics: per-pass resolve vs batched resolve, at 1x and 2x resolution.
import puppeteer from 'puppeteer-core';

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const browser = await puppeteer.launch({
	executablePath: CHROME, headless: true,
	args: ['--enable-unsafe-webgpu'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1400, height: 940, deviceScaleFactor: 1 });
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
	const { renderer, mats, quad, rtCapture, rtPerf } = window.__app;
	const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
	const out = {};
	for (const [rtName, rt] of [['1x', rtCapture], ['2x', rtPerf]]) {
		for (const m of ['noaa', 'fxaa311', 'icaa', 'icaafast']) {
			quad.material = mats[m];
			// warm
			renderer.setRenderTarget(rt);
			for (let i = 0; i < 10; i++) quad.render(renderer);
			await renderer.resolveTimestampsAsync('render');
			// per-pass resolve
			const per = [];
			for (let i = 0; i < 30; i++) {
				renderer.setRenderTarget(rt);
				quad.render(renderer);
				await renderer.resolveTimestampsAsync('render');
				per.push(renderer.info.render.timestamp);
			}
			// batched resolve (16 passes)
			const bat = [];
			for (let r = 0; r < 8; r++) {
				renderer.setRenderTarget(rt);
				for (let i = 0; i < 16; i++) quad.render(renderer);
				await renderer.resolveTimestampsAsync('render');
				bat.push(renderer.info.render.timestamp);
			}
			out[`${rtName}/${m}`] = { perPass: +median(per).toFixed(4), batch16: +median(bat).toFixed(4), batchPer: +(median(bat) / 16).toFixed(4) };
		}
	}
	renderer.setRenderTarget(null);
	return out;
});
console.log(JSON.stringify(res, null, 1));
await browser.close();
