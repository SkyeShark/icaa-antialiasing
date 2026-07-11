import puppeteer from 'puppeteer-core';

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

const SETS = [
	{ headless: true, args: [] },
	{ headless: true, args: ['--enable-unsafe-webgpu'] },
	{ headless: true, args: ['--enable-unsafe-webgpu', '--no-sandbox', '--ignore-gpu-blocklist'] },
	{ headless: true, args: ['--enable-unsafe-webgpu', '--use-angle=d3d11', '--ignore-gpu-blocklist', '--enable-gpu-rasterization'] },
	{ headless: true, args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan'] },
	{ headless: true, args: ['--enable-unsafe-webgpu', '--use-webgpu-adapter=swiftshader', '--enable-unsafe-swiftshader'] },
	{ headless: true, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-webgpu', '--enable-unsafe-swiftshader'] },
];

for (const s of SETS) {
	let browser;
	try {
		browser = await puppeteer.launch({ executablePath: CHROME, headless: s.headless, args: s.args });
		const page = await browser.newPage();
		await page.goto('http://localhost:5199/blank.html', { waitUntil: 'domcontentloaded' }).catch(() => {});
		const res = await page.evaluate(async () => {
			const out = { hasGpu: !!navigator.gpu, adapter: null, fallback: null };
			if (navigator.gpu) {
				const a = await navigator.gpu.requestAdapter().catch((e) => null);
				if (a) out.adapter = { info: a.info ? { vendor: a.info.vendor, description: a.info.description, architecture: a.info.architecture } : 'n/a', isFallback: a.isFallbackAdapter };
				const f = await navigator.gpu.requestAdapter({ forceFallbackAdapter: true }).catch(() => null);
				if (f) out.fallback = { info: f.info ? { vendor: f.info.vendor, description: f.info.description } : 'n/a' };
			}
			return out;
		});
		console.log(JSON.stringify(s.args), '=>', JSON.stringify(res));
	} catch (e) {
		console.log(JSON.stringify(s.args), '=> LAUNCH FAIL', String(e).slice(0, 200));
	} finally {
		if (browser) await browser.close();
	}
}
