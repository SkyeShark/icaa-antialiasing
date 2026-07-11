// Builds zoomed (nearest-neighbor) side-by-side comparison strips from the
// captured crops: NoAA | FXAA 3.11 | ICAA | Reference.
import fs from 'node:fs';
import path from 'node:path';
import { PNG } from 'pngjs';

const OUT = path.resolve('artifacts');
const ZOOM = 3;
const GAP = 6;
const METHODS = ['noaa', 'fxaa311', 'icaa', 'ref'];

const read = (f) => PNG.sync.read(fs.readFileSync(path.join(OUT, f)));

function magnify(src, z) {
	const dst = new PNG({ width: src.width * z, height: src.height * z });
	for (let y = 0; y < dst.height; y++) {
		for (let x = 0; x < dst.width; x++) {
			const so = ((y / z | 0) * src.width + (x / z | 0)) << 2;
			const doff = (y * dst.width + x) << 2;
			dst.data[doff] = src.data[so];
			dst.data[doff + 1] = src.data[so + 1];
			dst.data[doff + 2] = src.data[so + 2];
			dst.data[doff + 3] = 255;
		}
	}
	return dst;
}

function hstack(imgs, gap) {
	const h = Math.max(...imgs.map((i) => i.height));
	const w = imgs.reduce((a, i) => a + i.width, 0) + gap * (imgs.length - 1);
	const dst = new PNG({ width: w, height: h });
	dst.data.fill(30);
	for (let i = 3; i < dst.data.length; i += 4) dst.data[i] = 255;
	let x0 = 0;
	for (const img of imgs) {
		PNG.bitblt(img, dst, 0, 0, img.width, img.height, x0, 0);
		x0 += img.width + gap;
	}
	return dst;
}

// crop region within an existing crop png: [file crop name, x, y, w, h, zoom]
const REGIONS = [
	{ name: 'strip-shallow', crop: 'crop-shallow-bars', x: 60, y: 55, w: 170, h: 42, zoom: 4 },
	{ name: 'strip-spokes', crop: 'crop-wheel', x: 60, y: 60, w: 130, h: 110, zoom: 3 },
	{ name: 'strip-text', crop: 'crop-text-panel', x: 0, y: 0, w: 200, h: 110, zoom: 3 },
	{ name: 'strip-cutout', crop: 'crop-transparents', x: 100, y: 60, w: 150, h: 130, zoom: 3 },
];

function subrect(src, x, y, w, h) {
	const dst = new PNG({ width: w, height: h });
	PNG.bitblt(src, dst, x, y, w, h, 0, 0);
	return dst;
}

for (const r of REGIONS) {
	const panels = METHODS.map((m) => magnify(subrect(read(`${r.crop}-${m}.png`), r.x, r.y, r.w, r.h), r.zoom));
	const strip = hstack(panels, GAP);
	fs.writeFileSync(path.join(OUT, `${r.name}.png`), PNG.sync.write(strip));
	console.log('wrote', r.name, `${strip.width}x${strip.height}`, '(NoAA | FXAA3.11 | ICAA | Ref)');
}
console.log('DONE');
