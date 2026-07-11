import * as THREE from 'three/webgpu';
import { texture, uv, vec2, vec3, vec4, Fn, select, uniform, abs, sRGBTransferEOTF, sRGBTransferOETF, mrt, output, velocity } from 'three/tsl';
import { fxaa } from 'three/addons/tsl/display/FXAANode.js';
import { smaa } from 'three/addons/tsl/display/SMAANode.js';
import { traaPass } from 'three/addons/tsl/display/TRAAPassNode.js';
import { ssaaPass } from 'three/addons/tsl/display/SSAAPassNode.js';
import { fxaa311 } from './FXAA311Node.js';
import { icaa } from './ICAANode.js';

// ---------------------------------------------------------------------------
// ICAA test bench: NoAA vs NVIDIA FXAA 3.11 (faithful port) vs three.js FXAA
// vs ICAA, with a 4x4 supersampled reference used ONLY for evaluation.
// The whole pipeline is value-preserving: ColorManagement is disabled, so the
// scene render target holds display-referred values and every AA method sees
// exactly what would be presented on screen.
// ---------------------------------------------------------------------------

THREE.ColorManagement.enabled = false;

const W = 1152, H = 768, SS = 4;

// panel rect in buffer/screen coordinates (y-symmetric, so flip-invariant)
const PANEL = { x0: 752, x1: 1136, y0: 64, y1: 704 };
const PANEL_MARGIN = 10;
const BORDER = 6;

const state = {
	mode: 'icaa',
	animating: false,
	benchRunning: false,
	debug: 0,
};

// ---------------------------------------------------------------- utilities

function mulberry32( seed ) {

	let a = seed >>> 0;
	return function () {

		a |= 0; a = a + 0x6D2B79F5 | 0;
		let t = Math.imul( a ^ a >>> 15, 1 | a );
		t = t + Math.imul( t ^ t >>> 7, 61 | t ) ^ t;
		return ( ( t ^ t >>> 14 ) >>> 0 ) / 4294967296;

	};

}

// ------------------------------------------------------------ panel texture

function makePanelTexture() {

	const w = 384, h = 640;
	const cv = document.createElement( 'canvas' );
	cv.width = w; cv.height = h;
	const ctx = cv.getContext( '2d' );
	const rand = mulberry32( 1234 );

	ctx.fillStyle = '#ffffff';
	ctx.fillRect( 0, 0, w, h );

	// --- text block (dark on light) ---
	ctx.fillStyle = '#101010';
	ctx.textBaseline = 'top';
	const lines = [
		[ '8px', '8px monospace', 'Sphinx of black quartz judge my vow 0123456789 il1I|' ],
		[ '10px', '10px monospace', 'The quick brown fox jumps over the lazy dog 0123456789' ],
		[ '12px', '12px sans-serif', 'Texture fidelity must survive anti-aliasing. €§µ@#%&*' ],
		[ '14px', '14px serif', 'Waltz, bad nymph, for quick jigs vex! 3.14159265358979' ],
		[ '18px', 'bold 18px sans-serif', 'SHARPNESS ImWjy 1lI0O8B rn/m' ],
	];
	let ty = 8;
	for ( const [ , font, s ] of lines ) {

		ctx.font = font;
		ctx.fillText( s, 8, ty );
		ty += parseInt( font.match( /(\d+)px/ )[ 1 ] ) + 7;

	}

	ctx.font = '11px monospace';
	for ( let r = 0; r < 4; r ++ ) {

		ctx.fillText( 'if (coverage > 0.5) { blend(edge, ' + ( r * 7 ) + '); } // 0xFF', 8, ty );
		ty += 15;

	}

	// --- patch helpers ---
	const checker = ( x0, y0, size, cell, colA, colB ) => {

		for ( let y = 0; y < size; y += cell ) {

			for ( let x = 0; x < size; x += cell ) {

				ctx.fillStyle = ( ( x / cell + y / cell ) % 2 === 0 ) ? colA : colB;
				ctx.fillRect( x0 + x, y0 + y, cell, cell );

			}

		}

	};

	const stripes = ( x0, y0, size, period, vertical, colA, colB ) => {

		for ( let i = 0; i < size; i += period ) {

			ctx.fillStyle = ( ( i / period ) % 2 === 0 ) ? colA : colB;
			if ( vertical ) ctx.fillRect( x0 + i, y0, period, size );
			else ctx.fillRect( x0, y0 + i, size, period );

		}

	};

	const py = 210;
	checker( 8, py, 88, 1, '#000', '#fff' );
	checker( 104, py, 88, 2, '#000', '#fff' );
	stripes( 200, py, 88, 1, true, '#000', '#fff' );
	stripes( 296, py, 88, 1, false, '#000', '#fff' );

	const py2 = 310;
	// diagonal 2px stripes
	for ( let y = 0; y < 88; y ++ ) {

		for ( let x = 0; x < 88; x ++ ) {

			ctx.fillStyle = ( ( ( x + y ) >> 1 ) % 2 === 0 ) ? '#000' : '#fff';
			ctx.fillRect( 8 + x, py2 + y, 1, 1 );

		}

	}

	// white noise
	for ( let y = 0; y < 88; y ++ ) {

		for ( let x = 0; x < 88; x ++ ) {

			const v = Math.floor( rand() * 256 );
			ctx.fillStyle = `rgb(${v},${v},${v})`;
			ctx.fillRect( 104 + x, py2 + y, 1, 1 );

		}

	}

	checker( 200, py2, 88, 3, '#202020', '#e0e0e0' );

	// dot grid
	ctx.fillStyle = '#d8d8d8';
	ctx.fillRect( 296, py2, 88, 88 );
	ctx.fillStyle = '#161616';
	for ( let y = 2; y < 88; y += 4 ) {

		for ( let x = 2; x < 88; x += 4 ) {

			ctx.fillRect( 296 + x, py2 + y, 1, 1 );

		}

	}

	// subtle low-contrast detail on midtone
	ctx.fillStyle = '#808080';
	ctx.fillRect( 0, 408, w, 50 );
	checker( 8, 416, 34, 1, '#787878', '#888888' );
	stripes( 56, 416, 34, 1, true, '#747474', '#8c8c8c' );
	ctx.fillStyle = '#6a6a6a';
	ctx.font = '11px monospace';
	ctx.fillText( 'low contrast detail 12345 iIl1', 104, 428 );

	// inverse text (light on dark)
	ctx.fillStyle = '#080808';
	ctx.fillRect( 0, 458, w, 84 );
	ctx.fillStyle = '#f2f2f2';
	ctx.font = '10px monospace';
	ctx.fillText( 'Inverse polarity text: grid 0123456789 :;.,il1I|', 8, 466 );
	ctx.font = '13px sans-serif';
	ctx.fillText( 'Bright glyphs on dark. WymV// 8B0O', 8, 484 );
	ctx.font = 'bold 17px serif';
	ctx.fillText( 'CONTRAST 4:1 mixed', 8, 506 );

	// chroma detail: r/g 1px checker + colored text + ramp with gridlines
	checker( 8, 550, 80, 1, '#d02020', '#20b020' );
	ctx.fillStyle = '#103080';
	ctx.font = 'bold 13px sans-serif';
	ctx.fillText( 'Chroma edges', 100, 556 );
	ctx.fillStyle = '#a04010';
	ctx.font = '10px monospace';
	ctx.fillText( 'red/green single-pixel checker at left', 100, 574 );

	for ( let x = 0; x < 368; x ++ ) {

		const v = Math.round( x / 367 * 255 );
		ctx.fillStyle = `rgb(${v},${v},${v})`;
		ctx.fillRect( 8 + x, 600, 1, 32 );

	}

	ctx.fillStyle = '#282828';
	for ( let x = 8; x < 376; x += 8 ) ctx.fillRect( x, 600, 1, 32 );

	const tex = new THREE.CanvasTexture( cv );
	tex.colorSpace = THREE.NoColorSpace;
	tex.minFilter = THREE.LinearFilter;
	tex.magFilter = THREE.LinearFilter;
	tex.generateMipmaps = false;
	return tex;

}

function makeCutoutTexture() {

	const s = 256;
	const cv = document.createElement( 'canvas' );
	cv.width = s; cv.height = s;
	const ctx = cv.getContext( '2d' );
	ctx.clearRect( 0, 0, s, s );

	// 7-point star / leaf hybrid with interior vein detail
	const cx = s / 2, cy = s / 2, points = 7, rOut = 120, rIn = 52;
	ctx.beginPath();
	for ( let i = 0; i < points * 2; i ++ ) {

		const r = ( i % 2 === 0 ) ? rOut : rIn;
		const a = i / ( points * 2 ) * Math.PI * 2 - Math.PI / 2;
		const x = cx + Math.cos( a ) * r, y = cy + Math.sin( a ) * r;
		if ( i === 0 ) ctx.moveTo( x, y ); else ctx.lineTo( x, y );

	}

	ctx.closePath();
	ctx.fillStyle = '#4a9b3f';
	ctx.fill();

	// interior detail (must not be blurred by AA)
	ctx.strokeStyle = '#245c1e';
	ctx.lineWidth = 1;
	for ( let i = 0; i < points; i ++ ) {

		const a = i / points * Math.PI * 2 - Math.PI / 2;
		ctx.beginPath();
		ctx.moveTo( cx, cy );
		ctx.lineTo( cx + Math.cos( a ) * ( rOut - 6 ), cy + Math.sin( a ) * ( rOut - 6 ) );
		ctx.stroke();

	}

	ctx.fillStyle = '#8fd046';
	for ( let y = - 20; y <= 20; y += 4 ) ctx.fillRect( cx - 20, cy + y, 40, 1 );

	const tex = new THREE.CanvasTexture( cv );
	tex.colorSpace = THREE.NoColorSpace;
	tex.minFilter = THREE.LinearFilter;
	tex.magFilter = THREE.LinearFilter;
	tex.generateMipmaps = false;
	return tex;

}

// ------------------------------------------------------------------- scene

function buildScene() {

	const scene = new THREE.Scene();
	scene.background = new THREE.Color( 0x0e0e12 );

	const flat = ( color, extra = {} ) => new THREE.MeshBasicMaterial( { color, side: THREE.DoubleSide, ...extra } );

	const add = ( geo, mat, x, y, z, rz = 0, rx = 0, ry = 0 ) => {

		const m = new THREE.Mesh( geo, mat );
		m.position.set( x, y, z );
		m.rotation.set( rx, ry, rz );
		scene.add( m );
		return m;

	};

	// gray backdrop (creates dark-on-light edge polarity region)
	add( new THREE.PlaneGeometry( 620, 250 ), flat( 0x6f6f74 ), - 266, - 255, - 30 );

	// spoke wheel: all orientations
	const spokes = new THREE.Group();
	for ( let k = 0; k < 24; k ++ ) {

		const a = k / 24 * Math.PI * 2 + Math.PI / 48;
		const spoke = new THREE.Mesh( new THREE.PlaneGeometry( 130, 5 ), flat( 0xececec ) );
		spoke.position.set( Math.cos( a ) * 110, Math.sin( a ) * 110, 0 );
		spoke.rotation.z = a;
		spokes.add( spoke );

	}

	spokes.position.set( - 330, 130, 0 );
	scene.add( spokes );

	// long near-horizontal bars (worst case for AA edge search)
	add( new THREE.PlaneGeometry( 660, 6 ), flat( 0xf2f2f2 ), - 246, - 290, 5, 0.6 * Math.PI / 180 );
	add( new THREE.PlaneGeometry( 660, 6 ), flat( 0xf2f2f2 ), - 246, - 320, 5, 1.5 * Math.PI / 180 );
	add( new THREE.PlaneGeometry( 660, 6 ), flat( 0x17171b ), - 246, - 350, 5, 3.0 * Math.PI / 180 );

	// near-vertical bars
	add( new THREE.PlaneGeometry( 6, 300 ), flat( 0xf2f2f2 ), - 555, 100, 5, 0.9 * Math.PI / 180 );
	add( new THREE.PlaneGeometry( 6, 300 ), flat( 0xdadade ), - 520, 100, 5, 2.5 * Math.PI / 180 );

	// curved silhouettes + interior creases
	const knot = add(
		new THREE.TorusKnotGeometry( 70, 22, 220, 32 ),
		new THREE.MeshNormalMaterial(), - 60, 200, 20, 0, 0.4, 0.3 );

	const icosa = add(
		new THREE.IcosahedronGeometry( 85, 0 ),
		new THREE.MeshNormalMaterial( { flatShading: true } ), 30, - 170, 20, 0.1, 0.2, 0.5 );

	// star polygon (corner preservation test)
	const starShape = new THREE.Shape();
	for ( let i = 0; i < 10; i ++ ) {

		const r = ( i % 2 === 0 ) ? 75 : 32;
		const a = i / 10 * Math.PI * 2 - Math.PI / 2;
		const x = Math.cos( a ) * r, y = Math.sin( a ) * r;
		if ( i === 0 ) starShape.moveTo( x, y ); else starShape.lineTo( x, y );

	}

	starShape.closePath();
	add( new THREE.ShapeGeometry( starShape ), flat( 0xffc36b ), - 140, - 20, 10, 0.2 );

	// circles
	add( new THREE.CircleGeometry( 46, 96 ), flat( 0x9fd7ff ), 95, 320, 5 );
	add( new THREE.CircleGeometry( 28, 96 ), flat( 0xffffff ), 130, - 320, 5 );

	// -------- transparency (image-space AA test, no alpha-to-coverage) -------

	// alpha-blended glass quad
	add( new THREE.PlaneGeometry( 170, 170 ),
		flat( 0x5fc8ff, { transparent: true, opacity: 0.5 } ), - 440, - 130, 40, 20 * Math.PI / 180 );

	// alpha-blended disk overlapping geometry
	add( new THREE.CircleGeometry( 75, 96 ),
		flat( 0xffb060, { transparent: true, opacity: 0.42 } ), - 15, 15, 50 );

	// alpha-TESTED cutout (the classic case where MSAA needs alpha-to-coverage)
	add( new THREE.PlaneGeometry( 170, 170 ),
		new THREE.MeshBasicMaterial( { map: makeCutoutTexture(), alphaTest: 0.5, side: THREE.DoubleSide } ),
		70, 60, 45, 12 * Math.PI / 180 );

	// -------- texture-fidelity panel (must NOT be altered by AA) -------------

	add( new THREE.PlaneGeometry( 384, 640 ),
		new THREE.MeshBasicMaterial( { map: makePanelTexture() } ), 368, 0, 0 );

	return { scene, knot, icosa, spokes };

}

// -------------------------------------------------------------------- init

const statusEl = document.getElementById( 'status' );
const resultsEl = document.getElementById( 'results' );

function status( msg ) {

	statusEl.textContent = msg;

}

async function init() {

	if ( ! navigator.gpu ) {

		status( 'WebGPU is not available in this browser.' );
		throw new Error( 'WebGPU unavailable' );

	}

	const renderer = new THREE.WebGPURenderer( { antialias: false, trackTimestamp: true } );
	renderer.outputColorSpace = THREE.LinearSRGBColorSpace; // value-preserving output
	renderer.toneMapping = THREE.NoToneMapping;
	renderer.setPixelRatio( 1 );
	renderer.setSize( W, H, false );
	document.getElementById( 'view' ).appendChild( renderer.domElement );
	// map 1 canvas pixel to exactly 1 device pixel
	renderer.domElement.style.width = ( W / window.devicePixelRatio ) + 'px';
	renderer.domElement.style.height = ( H / window.devicePixelRatio ) + 'px';

	await renderer.init();

	const backend = renderer.backend.isWebGPUBackend ? 'WebGPU' : 'WebGL2 (fallback!)';

	const { scene, knot, icosa, spokes } = buildScene();

	const camera = new THREE.PerspectiveCamera( 0, W / H, 500, 3000 );
	const DIST = 1200;
	camera.fov = THREE.MathUtils.radToDeg( 2 * Math.atan( ( H / 2 ) / DIST ) ); // 1 world unit = 1 px at z=0
	camera.position.set( 0, 0, DIST );
	camera.lookAt( 0, 0, 0 );
	camera.updateProjectionMatrix();

	// ------------------------------------------------------- render targets

	const makeRT = ( w, h, depth ) => {

		const rt = new THREE.RenderTarget( w, h, { depthBuffer: depth, samples: 0 } );
		rt.texture.minFilter = THREE.LinearFilter;
		rt.texture.magFilter = THREE.LinearFilter;
		rt.texture.generateMipmaps = false;
		rt.texture.colorSpace = THREE.NoColorSpace;
		return rt;

	};

	const rtScene = makeRT( W, H, true );
	const rtHi = makeRT( W * SS, H * SS, true );
	const rtCapture = makeRT( W, H, false );
	const rtPerf = makeRT( W * 4, H * 4, false ); // 16x pixels: shader cost dominates the fixed pass overhead
	const rtPerfB = makeRT( W * 4, H * 4, false ); // ping-pong twin: busts write-cache residency
	const rtPerf1080 = makeRT( 1920, 1080, false ); // direct 1080p measurement
	const rtPerf1080B = makeRT( 1920, 1080, false );

	// ------------------------------------------------------------ AA graphs

	const sceneTex = () => texture( rtScene.texture );

	const noaaNode = sceneTex();
	const fxaa311NodeObj = fxaa311( sceneTex() );
	const fxaaThreeNode = fxaa( sceneTex() );
	const icaaNodeObj = icaa( sceneTex() );
	const icaaFastNodeObj = icaa( sceneTex(), { preset: 'fast' } );
	// SMAA 1x Medium (three's port). Header says it prefers linear input, so
	// benchmark it both ways: fed the display-referred image like every other
	// method, and wrapped linearize -> SMAA -> re-encode.
	const smaaNodeObj = smaa( sceneTex() );
	const smaaLinNode = sRGBTransferOETF( smaa( sRGBTransferEOTF( sceneTex() ) ) );
	// pass-based methods: render the scene themselves (TRAA composes its jitter
	// with the camera's existing view offset, so the pan test stays valid).
	// Each gets its OWN scene instance: r178 reuses a material's non-MRT shader
	// variant for the velocity-MRT pass if the material was already compiled
	// for a plain target, which yields invalid pipelines. Fresh materials
	// compile the correct variants.
	const traaScene = buildScene().scene;
	const traaNodeObj = traaPass( traaScene, camera );
	traaNodeObj.setMRT( mrt( { output: output, velocity: velocity } ) );
	const ssaaScene = buildScene().scene;
	const ssaaNodeObj = ssaaPass( ssaaScene, camera );
	ssaaNodeObj.sampleLevel = 2; // 2^2 = 4 jittered samples ("SSAA 4x" class)

	// evaluation-only reference: exact 4x4 box downsample in LINEAR light
	const hiTex = texture( rtHi.texture ).level( 0 );
	const refNode = Fn( () => {

		const base = uv();
		const acc = vec3( 0.0 ).toVar();
		for ( let j = 0; j < SS; j ++ ) {

			for ( let i = 0; i < SS; i ++ ) {

				const off = vec2( ( ( i + 0.5 ) / SS - 0.5 ) / W, ( ( j + 0.5 ) / SS - 0.5 ) / H );
				acc.addAssign( sRGBTransferEOTF( hiTex.sample( base.add( off ) ).rgb ) );

			}

		}

		return vec4( sRGBTransferOETF( acc.div( SS * SS ) ), 1.0 );

	} )();

	const splitPos = uniform( 0.5 );
	const splitNode = Fn( () => {

		const x = uv().x;
		const line = abs( x.sub( splitPos ) ).lessThan( 1.0 / W );
		return select( line, vec4( 1.0, 0.45, 0.1, 1.0 ),
			select( x.lessThan( splitPos ), icaa( sceneTex() ), fxaa311( sceneTex() ) ) );

	} )();

	const makeMat = ( node ) => {

		const m = new THREE.NodeMaterial();
		m.fragmentNode = node;
		m.depthTest = false;
		m.depthWrite = false;
		return m;

	};

	const mats = {
		noaa: makeMat( noaaNode ),
		fxaa311: makeMat( fxaa311NodeObj ),
		fxaathree: makeMat( fxaaThreeNode ),
		smaa: makeMat( smaaNodeObj ),
		smaalin: makeMat( smaaLinNode ),
		icaa: makeMat( icaaNodeObj ),
		icaafast: makeMat( icaaFastNodeObj ),
		traa: makeMat( traaNodeObj ),
		ssaa: makeMat( ssaaNodeObj ),
		split: makeMat( splitNode ),
		ref: makeMat( refNode ),
	};

	const quad = new THREE.QuadMesh( mats.noaa );

	// ------------------------------------------------------- render helpers

	function renderScenePass( ox, oy, includeHi ) {

		camera.setViewOffset( W, H, ox, oy, W, H );
		renderer.setRenderTarget( rtScene );
		renderer.render( scene, camera );
		if ( includeHi ) {

			renderer.setRenderTarget( rtHi );
			renderer.render( scene, camera );

		}

		renderer.setRenderTarget( null );

	}

	async function capture( matKey ) {

		ensureCompiled( matKey );
		quad.material = mats[ matKey ];
		renderer.setRenderTarget( rtCapture );
		quad.render( renderer );
		renderer.setRenderTarget( null );
		const buf = await renderer.readRenderTargetPixelsAsync( rtCapture, 0, 0, W, H );
		return new Uint8Array( buf );

	}

	// --------------------------------------------------------------- bench

	function buildMasks( ref, noaa ) {

		const inPanel = ( x, y ) =>
			x >= PANEL.x0 + PANEL_MARGIN && x < PANEL.x1 - PANEL_MARGIN &&
			y >= PANEL.y0 + PANEL_MARGIN && y < PANEL.y1 - PANEL_MARGIN;
		const nearPanel = ( x, y ) =>
			x >= PANEL.x0 - PANEL_MARGIN && x < PANEL.x1 + PANEL_MARGIN &&
			y >= PANEL.y0 - PANEL_MARGIN && y < PANEL.y1 + PANEL_MARGIN;

		const edgeMask = new Uint8Array( W * H );
		const texMask = new Uint8Array( W * H );
		const allMask = new Uint8Array( W * H );
		let edgeCount = 0, texCount = 0;

		for ( let y = BORDER; y < H - BORDER; y ++ ) {

			for ( let x = BORDER; x < W - BORDER; x ++ ) {

				const i = y * W + x, o = i * 4;
				allMask[ i ] = 1;
				if ( inPanel( x, y ) ) {

					texMask[ i ] = 1; texCount ++;
					continue;

				}

				if ( nearPanel( x, y ) ) continue;
				const d = Math.max(
					Math.abs( ref[ o ] - noaa[ o ] ),
					Math.abs( ref[ o + 1 ] - noaa[ o + 1 ] ),
					Math.abs( ref[ o + 2 ] - noaa[ o + 2 ] ) );
				if ( d >= 12 ) {

					edgeMask[ i ] = 1; edgeCount ++;

				}

			}

		}

		// dilated activity mask for the temporal test
		const act = new Uint8Array( W * H );
		const R = 3;
		for ( let y = BORDER; y < H - BORDER; y ++ ) {

			for ( let x = BORDER; x < W - BORDER; x ++ ) {

				if ( ! edgeMask[ y * W + x ] ) continue;
				for ( let dy = - R; dy <= R; dy ++ ) {

					const yy = y + dy;
					if ( yy < 0 || yy >= H ) continue;
					for ( let dx = - R; dx <= R; dx ++ ) {

						const xx = x + dx;
						if ( xx >= 0 && xx < W ) act[ yy * W + xx ] = 1;

					}

				}

			}

		}

		return { edgeMask, texMask, allMask, act, edgeCount, texCount };

	}

	function mseMasked( a, b, mask ) {

		let se = 0, n = 0;
		for ( let i = 0; i < mask.length; i ++ ) {

			if ( ! mask[ i ] ) continue;
			const o = i * 4;
			for ( let k = 0; k < 3; k ++ ) {

				const d = a[ o + k ] - b[ o + k ];
				se += d * d;

			}

			n += 3;

		}

		return n ? se / n : 0;

	}

	const psnr = ( mse ) => mse > 0 ? 10 * Math.log10( 255 * 255 / mse ) : Infinity;

	function meanAbsMasked( a, b, mask ) {

		let s = 0, n = 0;
		for ( let i = 0; i < mask.length; i ++ ) {

			if ( ! mask[ i ] ) continue;
			const o = i * 4;
			s += Math.abs( a[ o ] - b[ o ] ) + Math.abs( a[ o + 1 ] - b[ o + 1 ] ) + Math.abs( a[ o + 2 ] - b[ o + 2 ] );
			n += 3;

		}

		return n ? s / n : 0;

	}

	// error of the frame-to-frame CHANGE vs the reference's change:
	// mean |(m1-m0) - (r1-r0)|. Punishes both popping and freezing.
	function deltaErrMasked( m1, m0, r1, r0, mask ) {

		let s = 0, n = 0;
		for ( let i = 0; i < mask.length; i ++ ) {

			if ( ! mask[ i ] ) continue;
			const o = i * 4;
			for ( let k = 0; k < 3; k ++ ) {

				s += Math.abs( ( m1[ o + k ] - m0[ o + k ] ) - ( r1[ o + k ] - r0[ o + k ] ) );

			}

			n += 3;

		}

		return n ? s / n : 0;

	}

	// temporal roughness: mean |second difference| = flicker/judder energy.
	// Smooth tracking and static content score 0; popping/oscillation score high.
	function roughnessMasked( m2, m1, m0, mask ) {

		let s = 0, n = 0;
		for ( let i = 0; i < mask.length; i ++ ) {

			if ( ! mask[ i ] ) continue;
			const o = i * 4;
			for ( let k = 0; k < 3; k ++ ) {

				s += Math.abs( m2[ o + k ] - 2 * m1[ o + k ] + m0[ o + k ] );

			}

			n += 3;

		}

		return n ? s / n : 0;

	}

	function alteredPct( a, b, mask, tol ) {

		let c = 0, n = 0;
		for ( let i = 0; i < mask.length; i ++ ) {

			if ( ! mask[ i ] ) continue;
			n ++;
			const o = i * 4;
			const d = Math.max(
				Math.abs( a[ o ] - b[ o ] ),
				Math.abs( a[ o + 1 ] - b[ o + 1 ] ),
				Math.abs( a[ o + 2 ] - b[ o + 2 ] ) );
			if ( d > tol ) c ++;

		}

		return n ? 100 * c / n : 0;

	}

	// GPU cost of the AA pass alone, at 16x pixel count (4608x3072) so shader
	// work dominates the fixed pass overhead. Every method is timed within each
	// round against the No-AA blit of the SAME round (round-local delta), which
	// cancels both the fixed overhead and slow GPU clock drift; the reported
	// value is the median of the round deltas. Timestamp minima are kept as a
	// secondary signal.
	async function measurePerf( onProgress = () => {}, opts = {} ) {

		const at1080 = opts.target === '1080';
		const ping = !! opts.pingpong;
		const tgtA = at1080 ? rtPerf1080 : rtPerf;
		const tgtB = ping ? ( at1080 ? rtPerf1080B : rtPerfB ) : tgtA;

		// pass-based methods (SMAA internals, TRAA, SSAA) size themselves from
		// the renderer's drawing buffer: match it to the measurement target
		renderer.setSize( tgtA.width, tgtA.height, false );

		if ( at1080 ) {

			// true 1080p: input texture at 1080p too
			rtScene.setSize( 1920, 1080 );
			renderer.setRenderTarget( rtScene );
			renderer.render( scene, camera );
			renderer.setRenderTarget( null );

		} else {

			renderScenePass( 0, 0, false );

		}

		const supportsTS = renderer.hasFeature( 'timestamp-query' );
		for ( const m of METHODS ) ensureCompiled( m );

		const WPASS = opts.passes || 48, ROUNDS = opts.rounds || 12;
		const wallRounds = {}, tsMin = {};
		for ( const m of METHODS ) {

			wallRounds[ m ] = [];
			tsMin[ m ] = Infinity;

		}

		// three advances NodeFrame.frameId only in its rAF animation loop, so
		// FRAME-scoped node work (SMAA's internal passes, TRAA/SSAA scene
		// renders) would execute once per synchronous batch instead of once per
		// pass. Bump the frame id manually so every timed pass does real work.
		const nodeFrame = renderer._nodes && renderer._nodes.nodeFrame;

		const timeBatch = async ( m ) => {

			quad.material = mats[ m ];
			renderer.setRenderTarget( tgtA );
			if ( nodeFrame ) nodeFrame.frameId ++;
			quad.render( renderer );
			await renderer.readRenderTargetPixelsAsync( tgtA, 0, 0, 1, 1 ); // sync
			const t0 = performance.now();
			for ( let i = 0; i < WPASS; i ++ ) {

				renderer.setRenderTarget( i % 2 ? tgtB : tgtA );
				if ( nodeFrame ) nodeFrame.frameId ++;
				quad.render( renderer );

			}

			await renderer.readRenderTargetPixelsAsync( tgtA, 0, 0, 1, 1 ); // sync
			const wall = ( performance.now() - t0 ) / WPASS;
			if ( supportsTS ) {

				await renderer.resolveTimestampsAsync( 'render' );
				tsMin[ m ] = Math.min( tsMin[ m ], renderer.info.render.timestamp );

			}

			return wall;

		};

		for ( let r = 0; r < ROUNDS; r ++ ) {

			for ( const m of METHODS ) {

				const wall = await timeBatch( m );
				if ( r > 0 ) wallRounds[ m ].push( wall );

			}

			onProgress( `benchmark: GPU timings ${r + 1}/${ROUNDS}` );

		}

		renderer.setRenderTarget( null );
		renderer.setSize( W, H, false );
		renderer.domElement.style.width = ( W / window.devicePixelRatio ) + 'px';
		renderer.domElement.style.height = ( H / window.devicePixelRatio ) + 'px';

		if ( at1080 ) {

			// restore the evaluation-size scene input
			rtScene.setSize( W, H );
			renderScenePass( 0, 0, false );

		}

		const median = ( a ) => {

			const s = [ ...a ].sort( ( x, y ) => x - y );
			return s.length ? s[ s.length >> 1 ] : 0;

		};

		const perf = { target: at1080 ? '1920x1080' : '4608x3072', pingpong: ping };
		for ( const m of METHODS ) {

			// round-local deltas vs the No-AA batch of the same round
			const deltas = wallRounds[ m ].map( ( v, i ) => v - wallRounds.noaa[ i ] );
			perf[ m ] = {
				wallMs16x: + median( wallRounds[ m ] ).toFixed( 4 ) ,
				wallDelta16x: + median( deltas ).toFixed( 4 ),
				gpuMsMin16x: supportsTS ? + tsMin[ m ].toFixed( 4 ) : null,
				gpuDeltaMin16x: supportsTS ? + ( tsMin[ m ] - tsMin.noaa ).toFixed( 4 ) : null,
			};

		}

		return perf;

	}

	const METHODS = [ 'noaa', 'fxaa311', 'fxaathree', 'smaa', 'smaalin', 'icaa', 'icaafast', 'traa', 'ssaa' ];
	const NAME = {
		noaa: 'No AA',
		fxaa311: 'FXAA 3.11',
		fxaathree: 'FXAA (three)',
		smaa: 'SMAA (three)',
		smaalin: 'SMAA (linear)',
		icaa: 'ICAA HQ',
		icaafast: 'ICAA Fast',
		traa: 'TRAA (three)',
		ssaa: 'SSAA 4s',
	};

	async function benchmark() {

		if ( state.benchRunning ) return;
		state.benchRunning = true;
		const out = { resolution: `${W}x${H}`, reference: `${SS}x${SS} supersample (evaluation only)`, backend };

		try {

			status( 'benchmark: settling pipelines…' );
			renderScenePass( 0, 0, true );
			// settle: compile everything, give SMAA's async LUT textures time to
			// load, and converge TRAA's history at the base pose
			for ( const m of METHODS ) ensureCompiled( m );
			await new Promise( ( r ) => setTimeout( r, 500 ) );
			for ( let i = 0; i < 12; i ++ ) {

				for ( const m of METHODS ) {

					quad.material = mats[ m ];
					renderer.setRenderTarget( rtCapture );
					quad.render( renderer );

				}

			}

			renderer.setRenderTarget( null );

			status( 'benchmark: capturing static frame…' );
			renderScenePass( 0, 0, true );
			const bufs = {};
			for ( const m of METHODS ) bufs[ m ] = await capture( m );
			const ref = await capture( 'ref' );

			const { edgeMask, texMask, allMask, act, edgeCount, texCount } = buildMasks( ref, bufs.noaa );
			out.edgePixels = edgeCount;
			out.texturePixels = texCount;

			status( 'benchmark: spatial metrics…' );
			out.spatial = {};
			for ( const m of METHODS ) {

				out.spatial[ m ] = {
					edgePSNR: + psnr( mseMasked( bufs[ m ], ref, edgeMask ) ).toFixed( 3 ),
					globalPSNR: + psnr( mseMasked( bufs[ m ], ref, allMask ) ).toFixed( 3 ),
					textureRMSE: + Math.sqrt( mseMasked( bufs[ m ], bufs.noaa, texMask ) ).toFixed( 4 ),
					textureAlteredPct: + alteredPct( bufs[ m ], bufs.noaa, texMask, 2 ).toFixed( 3 ),
				};

			}

			// ------------------------- temporal stability (sub-pixel pan) ----

			status( 'benchmark: temporal stability (sub-pixel pan)…' );
			const F = 16;
			const prev = {};
			const prev2 = {};
			const flick = {};
			const dErr = {};
			const rough = {};
			for ( const m of [ ...METHODS, 'ref' ] ) {

				flick[ m ] = 0;
				dErr[ m ] = 0;
				rough[ m ] = 0;

			}

			for ( let f = 0; f < F; f ++ ) {

				const ox = f / F, oy = 0.5 * f / F;
				renderScenePass( ox, oy, true );
				const curRef = await capture( 'ref' );
				for ( const m of METHODS ) {

					const cur = await capture( m );
					if ( f > 0 ) {

						flick[ m ] += meanAbsMasked( cur, prev[ m ], act );
						dErr[ m ] += deltaErrMasked( cur, prev[ m ], curRef, prev.ref, act );

					}

					if ( f > 1 ) rough[ m ] += roughnessMasked( cur, prev[ m ], prev2[ m ], act );
					prev2[ m ] = prev[ m ];
					prev[ m ] = cur;

				}

				if ( f > 0 ) flick.ref += meanAbsMasked( curRef, prev.ref, act );
				if ( f > 1 ) rough.ref += roughnessMasked( curRef, prev.ref, prev2.ref, act );
				prev2.ref = prev.ref;
				prev.ref = curRef;

				status( `benchmark: temporal ${f + 1}/${F}` );

			}

			camera.setViewOffset( W, H, 0, 0, W, H );
			out.temporal = {};
			const refFlick = flick.ref / ( F - 1 );
			const refRough = rough.ref / ( F - 2 );
			out.temporal.reference = + refFlick.toFixed( 4 );
			out.temporal.referenceRoughness = + refRough.toFixed( 4 );
			for ( const m of METHODS ) {

				const v = flick[ m ] / ( F - 1 );
				out.temporal[ m ] = {
					flicker: + v.toFixed( 4 ),
					excessVsRef: + ( v - refFlick ).toFixed( 4 ),
					deltaErr: + ( dErr[ m ] / ( F - 1 ) ).toFixed( 4 ),
					roughness: + ( rough[ m ] / ( F - 2 ) ).toFixed( 4 ),
					excessRoughness: + ( rough[ m ] / ( F - 2 ) - refRough ).toFixed( 4 ),
				};

			}

			// ----------------------------------------- performance (AA pass) --

			status( 'benchmark: GPU timings…' );
			out.perf = await measurePerf( ( msg ) => status( msg ), { target: '1080' } );
			out.perf16x = await measurePerf( ( msg ) => status( msg ) );
			out.perfNote = 'delta = cost over the No-AA blit, round-local, sustained batches. '
				+ 'traa/ssaa include their internal scene render(s): traa renders the scene once '
				+ 'with a velocity MRT, ssaa renders it 4x — their deltas are full-frame costs, '
				+ 'not post-pass costs.';

			// ------------------------------------------------------- report --

			window.__BENCH = out;
			console.log( 'BENCH_JSON ' + JSON.stringify( out ) );
			renderReport( out );
			status( 'benchmark done — backend: ' + backend );

		} catch ( e ) {

			console.error( 'BENCH_ERROR', e );
			status( 'benchmark error: ' + e.message );

		} finally {

			state.benchRunning = false;

		}

	}

	function renderReport( o ) {

		const rows = [];
		rows.push( 'ICAA benchmark  —  ' + o.resolution + '  —  backend: ' + o.backend );
		rows.push( 'reference: ' + o.reference + '   edge px: ' + o.edgePixels + '   texture px: ' + o.texturePixels );
		rows.push( '' );
		rows.push( 'method        edgePSNR   gPSNR   texRMSE  texAlt%  excess   dErr  xRough  gpuD@1080  wallD@1080' );
		for ( const m of METHODS ) {

			const s = o.spatial[ m ], t = o.temporal[ m ], p = o.perf[ m ];
			rows.push(
				NAME[ m ].padEnd( 13 ) +
				String( s.edgePSNR ).padStart( 8 ) +
				String( s.globalPSNR ).padStart( 8 ) +
				String( s.textureRMSE ).padStart( 10 ) +
				String( s.textureAlteredPct ).padStart( 8 ) +
				String( t.excessVsRef ).padStart( 8 ) +
				String( t.deltaErr ).padStart( 7 ) +
				String( t.excessRoughness ).padStart( 8 ) +
				String( p.gpuDeltaMin16x ?? '-' ).padStart( 9 ) +
				String( p.wallDelta16x ).padStart( 10 )
			);

		}

		rows.push( '' );
		rows.push( 'AA-pass GPU cost, ms (sustained batches, timestamp-min delta over No-AA blit)' );
		rows.push( 'method         Δ@1920x1080  raw@1080  Δ@4608x3072  raw@16x' );
		for ( const m of METHODS ) {

			const a = o.perf[ m ], b = o.perf16x ? o.perf16x[ m ] : null;
			rows.push(
				NAME[ m ].padEnd( 14 ) +
				String( a.gpuDeltaMin16x ?? '-' ).padStart( 11 ) +
				String( a.gpuMsMin16x ?? '-' ).padStart( 10 ) +
				String( b ? b.gpuDeltaMin16x ?? '-' : '-' ).padStart( 13 ) +
				String( b ? b.gpuMsMin16x ?? '-' : '-' ).padStart( 9 )
			);

		}

		rows.push( '' );
		rows.push( 'reference flicker (legitimate motion): ' + o.temporal.reference );
		rows.push( 'edgePSNR: higher=better | texRMSE/texAlt%: lower=better (0 = bit-exact textures)' );
		rows.push( 'flicker/excess: lower=better (excess = shimmer beyond true content motion)' );
		rows.push( 'dErr = |Δframe − Δref| (tracking error) | rough/xRough = |2nd difference| (shimmer energy)' );
		rows.push( 'traa/ssaa deltas include their internal scene render(s) — full-frame, not post-pass, cost' );
		resultsEl.textContent = rows.join( '\n' );
		resultsEl.style.display = 'block';

	}

	// ------------------------------------------------------------------ UI

	const MODES = [ 'noaa', 'fxaa311', 'fxaathree', 'smaa', 'icaa', 'icaafast', 'traa', 'ssaa', 'split', 'ref' ];
	const MODE_LABEL = {
		noaa: '1 No AA', fxaa311: '2 FXAA 3.11', fxaathree: '3 FXAA(three)', smaa: '4 SMAA',
		icaa: '5 ICAA HQ', icaafast: '6 ICAA Fast', traa: '7 TRAA', ssaa: '8 SSAA 4s',
		split: '9 Split ICAA|FXAA', ref: '0 Reference 4x4',
	};

	const bar = document.getElementById( 'modes' );
	const btns = {};
	for ( const m of MODES ) {

		const b = document.createElement( 'button' );
		b.textContent = MODE_LABEL[ m ];
		b.onclick = () => setMode( m );
		bar.appendChild( b );
		btns[ m ] = b;

	}

	const benchBtn = document.createElement( 'button' );
	benchBtn.textContent = 'B Run benchmark';
	benchBtn.className = 'accent';
	benchBtn.onclick = () => benchmark();
	bar.appendChild( benchBtn );

	function setMode( m ) {

		for ( const k of MODES ) btns[ k ].classList.toggle( 'active', k === m );
		const activate = () => {

			state.mode = m;
			status( 'mode: ' + MODE_LABEL[ m ] + '  —  backend: ' + backend );

		};

		if ( compiled.has( m ) ) {

			activate();

		} else {

			status( 'compiling ' + MODE_LABEL[ m ] + ' pipeline… (first use)' );
			setTimeout( () => {

				ensureCompiled( m );
				activate();

			}, 30 );

		}

	}

	window.addEventListener( 'keydown', ( e ) => {

		const i = e.key === '0' ? 9 : parseInt( e.key ) - 1;
		if ( i >= 0 && i < MODES.length ) setMode( MODES[ i ] );
		else if ( e.key === 'b' || e.key === 'B' ) benchmark();
		else if ( e.key === 'a' || e.key === 'A' ) state.animating = ! state.animating;
		else if ( e.key === 'd' || e.key === 'D' ) {

			state.debug = ( state.debug + 1 ) % 6;
			icaaNodeObj.debug.value = state.debug;
			status( 'ICAA debug view: ' + [ 'off', 'confidence', 'coverage', 'distance', 'orientation', 'residual' ][ state.debug ] );

		} else if ( e.key === ',' ) splitPos.value = Math.max( 0, splitPos.value - 0.05 );
		else if ( e.key === '.' ) splitPos.value = Math.min( 1, splitPos.value + 0.05 );

	} );

	// per-pixel temporal-excess heatmap for a method (diagnostic):
	// heat = mean over frame pairs of (|d method| - |d ref|) per pixel, and an
	// exact decomposition of the benchmark excess into ICAA-processed vs
	// gated pixels (inside the same activity mask the benchmark uses)
	async function flickerMap( method, frames = 12 ) {

		// masks identical to the benchmark's
		renderScenePass( 0, 0, true );
		const noaa0 = await capture( 'noaa' );
		const ref0 = await capture( 'ref' );
		const { act } = buildMasks( ref0, noaa0 );

		// ICAA conf map -> processed mask
		icaaNodeObj.debug.value = 1;
		const confBuf = await capture( 'icaa' );
		icaaNodeObj.debug.value = state.debug === 1 ? 1 : 0;
		const proc = new Uint8Array( W * H );
		for ( let i = 0; i < W * H; i ++ ) proc[ i ] = confBuf[ i * 4 ] > 8 ? 1 : 0;

		const heat = new Float32Array( W * H );
		let sProc = 0, sGate = 0, nProc = 0, nGate = 0;
		for ( let i = 0; i < W * H; i ++ ) {

			if ( ! act[ i ] ) continue;
			if ( proc[ i ] ) nProc ++; else nGate ++;

		}

		let prevM = null, prevR = null;
		for ( let f = 0; f < frames; f ++ ) {

			renderScenePass( f / frames, 0.5 * f / frames, true );
			const curM = await capture( method );
			const curR = await capture( 'ref' );
			if ( f > 0 ) {

				for ( let i = 0; i < W * H; i ++ ) {

					const o = i * 4;
					const dm = Math.abs( curM[ o ] - prevM[ o ] ) + Math.abs( curM[ o + 1 ] - prevM[ o + 1 ] ) + Math.abs( curM[ o + 2 ] - prevM[ o + 2 ] );
					const dr = Math.abs( curR[ o ] - prevR[ o ] ) + Math.abs( curR[ o + 1 ] - prevR[ o + 1 ] ) + Math.abs( curR[ o + 2 ] - prevR[ o + 2 ] );
					heat[ i ] += Math.max( dm - dr, 0 );
					if ( act[ i ] ) {

						if ( proc[ i ] ) sProc += dm - dr; else sGate += dm - dr;

					}

				}

			}

			prevM = curM; prevR = curR;

		}

		camera.setViewOffset( W, H, 0, 0, W, H );

		const pairs = frames - 1;
		const nAct = nProc + nGate;
		const decomp = {
			method,
			// contributions to the benchmark 'excess' number (they sum to it)
			excessFromProcessed: + ( sProc / ( 3 * nAct * pairs ) ).toFixed( 4 ),
			excessFromGated: + ( sGate / ( 3 * nAct * pairs ) ).toFixed( 4 ),
			processedShareOfMask: + ( nProc / nAct ).toFixed( 3 ),
			perPixelProcessed: + ( sProc / ( 3 * Math.max( nProc, 1 ) * pairs ) ).toFixed( 4 ),
			perPixelGated: + ( sGate / ( 3 * Math.max( nGate, 1 ) * pairs ) ).toFixed( 4 ),
		};
		console.log( 'FLICKER_DECOMP ' + JSON.stringify( decomp ) );
		window.__DECOMP = decomp;

		// draw heatmap (note: buffer row 0 is bottom -> flip for display)
		let cv = document.getElementById( 'heatmap' );
		if ( ! cv ) {

			cv = document.createElement( 'canvas' );
			cv.id = 'heatmap';
			cv.width = W; cv.height = H;
			cv.style.cssText = 'position:fixed;top:44px;left:0;z-index:50;background:#000';
			document.body.appendChild( cv );

		}

		const ctx = cv.getContext( '2d' );
		const img = ctx.createImageData( W, H );
		const scale = 255 / ( 3 * ( frames - 1 ) * 0.5 ); // heat of 0.5 avg |d| -> full red
		for ( let y = 0; y < H; y ++ ) {

			for ( let x = 0; x < W; x ++ ) {

				const v = Math.min( heat[ ( H - 1 - y ) * W + x ] * scale, 255 );
				const o = ( y * W + x ) * 4;
				img.data[ o ] = v;
				img.data[ o + 1 ] = v > 128 ? ( v - 128 ) * 2 : 0;
				img.data[ o + 2 ] = 24;
				img.data[ o + 3 ] = 255;

			}

		}

		ctx.putImageData( img, 0, 0 );
		return decomp;

	}

	function hideHeatmap() {

		const cv = document.getElementById( 'heatmap' );
		if ( cv ) cv.remove();

	}

	// expose for automation / console tuning
	window.__app = { renderer, scene, camera, mats, quad, benchmark, measurePerf, setMode, state, icaaNode: icaaNodeObj, icaaFastNode: icaaFastNodeObj, splitPos, flickerMap, hideHeatmap, rtCapture, rtPerf };

	// lazy pipeline compile: only the visible mode is compiled at startup so
	// first pixels appear in seconds; other modes compile on first use
	const compiled = new Set();

	function ensureCompiled( m ) {

		if ( compiled.has( m ) ) return;
		console.log( 'COMPILE', m, performance.now().toFixed( 0 ) );
		quad.material = mats[ m ];
		renderer.setRenderTarget( rtCapture );
		quad.render( renderer );
		renderer.setRenderTarget( null );
		compiled.add( m );
		console.log( 'COMPILE done', m, performance.now().toFixed( 0 ) );

	}

	console.log( 'PREWARM scene', performance.now().toFixed( 0 ) );
	renderScenePass( 0, 0, false );
	ensureCompiled( 'icaafast' );
	setMode( 'icaafast' );

	// ------------------------------------------------------------ main loop

	let last = performance.now(), ema = 0;

	function frame( now ) {

		requestAnimationFrame( frame );
		if ( state.benchRunning ) return;

		const dt = now - last;
		last = now;
		ema = ema * 0.95 + dt * 0.05;

		if ( state.animating ) {

			knot.rotation.y += 0.003;
			knot.rotation.x += 0.0013;
			icosa.rotation.y -= 0.002;
			spokes.rotation.z += 0.0006;

		}

		renderScenePass( 0, 0, state.mode === 'ref' );
		quad.material = mats[ state.mode ];
		renderer.setRenderTarget( null );
		quad.render( renderer );

		// drain the timestamp query pool (fire-and-forget) so it never overflows
		if ( renderer.hasFeature( 'timestamp-query' ) ) renderer.resolveTimestampsAsync( 'render' ).catch( () => {} );

		document.getElementById( 'fps' ).textContent = ema > 0 ? ( 1000 / ema ).toFixed( 0 ) + ' fps' : '';

	}

	requestAnimationFrame( frame );

	if ( new URLSearchParams( location.search ).get( 'bench' ) === '1' ) {

		setTimeout( () => benchmark(), 800 );

	}

}

init().catch( ( e ) => {

	console.error( 'INIT_ERROR', e );
	status( 'init error: ' + e.message );

} );
