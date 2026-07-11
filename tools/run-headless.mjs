// Headless Chrome driver: verifies the demo boots on WebGPU, captures
// per-mode screenshots and zoomed crops, runs the in-page benchmark and
// saves the JSON results. Usage: node tools/run-headless.mjs [--no-bench]
import puppeteer from 'puppeteer-core';
import fs from 'node:fs';
import path from 'node:path';

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const URL = process.env.APP_URL || 'http://localhost:5199/';
const OUT = path.resolve('artifacts');
fs.mkdirSync(OUT, { recursive: true });

const noBench = process.argv.includes('--no-bench');

const FLAG_SETS = [
	['--enable-unsafe-webgpu'],
	['--enable-unsafe-webgpu', '--use-webgpu-adapter=swiftshader', '--enable-unsafe-swiftshader'],
];

async function tryLaunch(flags) {
	const browser = await puppeteer.launch({
		executablePath: CHROME,
		headless: true,
		args: [...flags, '--window-size=1500,1000', '--disable-extensions'],
	});
	const page = await browser.newPage();
	await page.setViewport({ width: 1400, height: 940, deviceScaleFactor: 1 });
	await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
	const gpu = await page.evaluate(async () => {
		if (!navigator.gpu) return null;
		const adapter = await navigator.gpu.requestAdapter();
		if (!adapter) return null;
		const info = adapter.info || {};
		return { vendor: info.vendor, architecture: info.architecture, device: info.device, description: info.description };
	});
	if (!gpu) {
		await browser.close();
		return null;
	}
	return { browser, page, gpu };
}

let session = null;
for (const flags of FLAG_SETS) {
	console.log('trying flags:', flags.join(' '));
	session = await tryLaunch(flags);
	if (session) {
		console.log('WebGPU adapter:', JSON.stringify(session.gpu));
		break;
	}
}
if (!session) {
	console.error('FATAL: no WebGPU adapter available under any flag set');
	process.exit(2);
}

const { browser, page } = session;
page.on('console', (m) => {
	const t = m.text();
	if (/BENCH_|INIT_|error|Error|warning/i.test(t)) console.log('[page]', t.slice(0, 2000));
});
page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 2000)));

// wait for app init (poll; robust across reloads/context churn)
{
	const t0 = Date.now();
	let ok = false, lastErr = null;
	while (Date.now() - t0 < 120000) {
		try {
			ok = await page.evaluate(() => window.__app !== undefined);
		} catch (e) {
			lastErr = e;
		}
		if (ok) break;
		await new Promise((r) => setTimeout(r, 1000));
	}
	if (!ok) {
		const status = await page.$eval('#status', (el) => el.textContent).catch(() => 'n/a');
		console.error('FATAL: app did not initialize. status =', status, 'lastErr =', String(lastErr));
		await page.screenshot({ path: path.join(OUT, 'init-failure.png') });
		await browser.close();
		process.exit(3);
	}
}

const statusText = await page.$eval('#status', (el) => el.textContent);
console.log('app status:', statusText);

const canvas = await page.$('canvas');
const box = await canvas.boundingBox();
console.log('canvas box:', JSON.stringify(box));

async function shotMode(mode, name) {
	await page.evaluate((m) => window.__app.setMode(m), mode);
	await new Promise((r) => setTimeout(r, 350));
	await canvas.screenshot({ path: path.join(OUT, `${name}.png`) });
	console.log('saved', `${name}.png`);
}

for (const m of ['noaa', 'fxaa311', 'smaa', 'icaa', 'icaafast', 'traa', 'ssaa', 'ref']) await shotMode(m, `mode-${m}`);

// zoomed crops of interesting regions (canvas-relative px -> page coords)
const crops = [
	{ name: 'crop-shallow-bars', x: 120, y: 600, w: 420, h: 130 },
	{ name: 'crop-wheel', x: 120, y: 130, w: 320, h: 300 },
	{ name: 'crop-text-panel', x: 760, y: 70, w: 380, h: 320 },
	{ name: 'crop-transparents', x: 480, y: 250, w: 320, h: 320 },
];
for (const m of ['noaa', 'fxaa311', 'icaa', 'ref']) {
	await page.evaluate((mm) => window.__app.setMode(mm), m);
	await new Promise((r) => setTimeout(r, 250));
	for (const c of crops) {
		await page.screenshot({
			path: path.join(OUT, `${c.name}-${m}.png`),
			clip: { x: box.x + c.x, y: box.y + c.y, width: c.w, height: c.h },
		});
	}
}
console.log('crops saved');

if (!noBench) {
	console.log('running benchmark…');
	await page.evaluate(() => { window.__BENCH = undefined; window.__app.benchmark(); });
	const t0 = Date.now();
	while (Date.now() - t0 < 300000) {
		const done = await page.evaluate(() => window.__BENCH !== undefined);
		if (done) break;
		const st = await page.$eval('#status', (el) => el.textContent).catch(() => '');
		process.stdout.write(`\r${st.padEnd(70).slice(0, 70)}`);
		await new Promise((r) => setTimeout(r, 1500));
	}
	console.log();
	const bench = await page.evaluate(() => window.__BENCH);
	if (!bench) {
		console.error('FATAL: benchmark did not complete in time');
		await browser.close();
		process.exit(4);
	}
	fs.writeFileSync(path.join(OUT, 'bench.json'), JSON.stringify(bench, null, 2));
	console.log('BENCH RESULTS:');
	console.log(JSON.stringify(bench, null, 2));
	const overlay = await page.$('#results');
	if (overlay) await overlay.screenshot({ path: path.join(OUT, 'bench-overlay.png') });
}

await browser.close();
console.log('DONE');
