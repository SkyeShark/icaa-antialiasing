// Runs only the perf phase N times to validate measurement stability.
import puppeteer from 'puppeteer-core';

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const N = parseInt(process.argv[2] || '3', 10);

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

const CONFIGS = [
	{ name: '1080p sustained x240', target: '1080', passes: 240, rounds: 8 },
	{ name: '16x sustained x240', target: '16x', passes: 240, rounds: 8 },
];

for (let i = 0; i < N; i++) {
	console.log(`===== run ${i + 1} =====`);
	for (const cfg of CONFIGS) {
		const perf = await page.evaluate((c) => window.__app.measurePerf(undefined, c), cfg);
		const row = (m) => `${m.padEnd(10)} gpuDmin ${String(perf[m].gpuDeltaMin16x).padStart(7)}  wallD ${String(perf[m].wallDelta16x).padStart(7)}  raw ${perf[m].gpuMsMin16x}`;
		console.log(`--- ${cfg.name} ---`);
		for (const m of ['noaa', 'fxaa311', 'fxaathree', 'icaa', 'icaafast']) console.log(row(m));
	}
}

await browser.close();
console.log('DONE');
