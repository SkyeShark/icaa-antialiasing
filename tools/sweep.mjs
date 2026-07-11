// Runs the in-page benchmark under several ICAA uniform configurations.
import puppeteer from 'puppeteer-core';
import fs from 'node:fs';
import path from 'node:path';

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const URL = process.env.APP_URL || 'http://localhost:5199/';
const OUT = path.resolve('artifacts');
fs.mkdirSync(OUT, { recursive: true });

const CONFIGS = JSON.parse(process.argv[2] || JSON.stringify([
	{ name: 'default' },
	{ name: 'stab0', stab: 0.0 },
	{ name: 'stab55', stab: 0.55 },
]));

const browser = await puppeteer.launch({
	executablePath: CHROME, headless: true,
	args: ['--enable-unsafe-webgpu', '--window-size=1500,1000'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1400, height: 940, deviceScaleFactor: 1 });
page.on('console', (m) => { if (/BENCH_ERROR|INIT_ERROR|pageerror/i.test(m.text())) console.log('[page]', m.text().slice(0, 800)); });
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

const all = {};
for (const cfg of CONFIGS) {
	await page.evaluate((c) => {
		for (const n of [window.__app.icaaNode, window.__app.icaaFastNode]) {
			if (!n) continue;
			for (const [k, v] of Object.entries(c)) {
				if (k !== 'name' && n[k]) n[k].value = v;
			}
		}
		window.__BENCH = undefined;
		window.__app.benchmark();
	}, cfg);
	const t0 = Date.now();
	let bench = null;
	while (Date.now() - t0 < 300000) {
		bench = await page.evaluate(() => window.__BENCH);
		if (bench) break;
		await new Promise((r) => setTimeout(r, 1500));
	}
	if (!bench) { console.error('timeout for', cfg.name); continue; }
	all[cfg.name] = bench;
	for (const meth of ['icaa', 'icaafast']) {
		if (!bench.spatial[meth]) continue;
		const i = bench.spatial[meth], f = bench.spatial.fxaa311;
		console.log((cfg.name + '/' + meth).padEnd(20),
			'edgePSNR', i.edgePSNR, '(fxaa', f.edgePSNR + ')',
			'texRMSE', i.textureRMSE, 'texAlt%', i.textureAlteredPct,
			'excess', bench.temporal[meth].excessVsRef, '(fxaa', bench.temporal.fxaa311.excessVsRef + ')',
			'dErr', bench.temporal[meth].deltaErr, '(fxaa', bench.temporal.fxaa311.deltaErr + ')',
			'xRough', bench.temporal[meth].excessRoughness, '(fxaa', bench.temporal.fxaa311.excessRoughness + ', noaa', bench.temporal.noaa.excessRoughness + ')',
			'gpuD', bench.perf[meth].gpuDeltaMin16x, 'wallD', bench.perf[meth].wallDelta16x,
			'(fxaa gpuD', bench.perf.fxaa311.gpuDeltaMin16x, 'wallD', bench.perf.fxaa311.wallDelta16x + ')');
	}
}

fs.writeFileSync(path.join(OUT, 'sweep.json'), JSON.stringify(all, null, 2));
await browser.close();
console.log('DONE');
