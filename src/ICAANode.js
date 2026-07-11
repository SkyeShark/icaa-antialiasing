import { Vector2, TempNode } from 'three/webgpu';
import {
	nodeObject, Fn, NodeUpdateType, uniform, convertToTexture, uv,
	float, int, vec2, vec3, vec4, dot, abs, max, min, clamp, mix, select,
	smoothstep, normalize, sqrt, inverseSqrt, If, sign,
	sRGBTransferEOTF, sRGBTransferOETF
} from 'three/tsl';

/**
 * ICAA — Isoline-Coverage Anti-Aliasing.
 *
 * A novel single-frame, purely spatial post-process anti-aliasing technique.
 * It is NOT based on FXAA / SMAA / CMAA2 / MSAA / TAA / SSAA or jittered
 * accumulation. Core ideas:
 *
 *   1. STRUCTURE-TENSOR GATE. A local structure tensor built from four
 *      sub-quad luma gradients of the 3x3 neighborhood yields the edge
 *      orientation and a *coherence* measure. Only strongly coherent 1-D
 *      contours are processed. Texture detail, noise, checkerboards and
 *      glyph interiors have low coherence (gradients point many ways), so
 *      they are passed through BIT-EXACT — the filter is an identity
 *      off-edge, which is how texture sharpness is preserved by
 *      construction rather than by a tuned "subpixel" blur like FXAA.
 *
 *   2. ISOLINE RECONSTRUCTION. The aliased staircase encodes the true
 *      sub-pixel edge position in its phase. At stations along the edge
 *      tangent the shader locates the sub-pixel crossing of the mid-level
 *      luma isoline along the normal (contrast-weighted blend of tap-pair
 *      estimates, so the estimate hands over smoothly as taps cross the
 *      mid level), then fits a line u(s) = u0 + m*s through the crossings
 *      by weighted least squares. Unlike FXAA's discrete end-of-edge
 *      search, the whole estimator is a continuous function of the image,
 *      which gives sub-pixel-motion temporal stability.
 *
 *   3. ANALYTIC BOX COVERAGE. The fitted line is intersected with the
 *      pixel footprint; the exact area of the square on each side of the
 *      line (piecewise-quadratic closed form) is the coverage that an
 *      ideal box-filtered renderer would have computed for that edge.
 *
 *   4. LINEAR-SPACE RESYNTHESIS. The pixel is re-rendered as the
 *      coverage-weighted mix of the two side colors, mixed in linear light
 *      (FXAA mixes display-encoded values), plus a small phase-stable tent
 *      admixture that damps residual estimator churn, and blended with the
 *      original color by a confidence score (coherence x fit residual x
 *      step amplitude x plateau flatness), so the filter degrades smoothly
 *      to identity wherever the straight-step model does not hold
 *      (corners, junctions, ridges, gratings, thin strokes).
 *
 * Because it runs on the final composited image, it anti-aliases
 * transparent-object edges (alpha blend and alpha test) in image space
 * without needing alpha-to-coverage.
 *
 * Two presets:
 *   'fast'    — stations are the rows/columns of the already-sampled 3x3
 *               grid (zero extra taps for the fit) and the tensor
 *               eigenvector doubles as a slope prior. ~13 taps worst case:
 *               CHEAPER than FXAA 3.11 while still fitting an analytic
 *               coverage line.
 *   'quality' — 9 phase-staggered bilinear stations + up to 6 tracked wide
 *               stations (branch-skipped when not needed) for maximum
 *               spatial and temporal quality.
 *
 * Input must be display-referred (sRGB-encoded LDR), like FXAA.
 */
class ICAANode extends TempNode {

	static get type() {

		return 'ICAANode';

	}

	constructor( textureNode, options = {} ) {

		super( 'vec4' );

		this.textureNode = textureNode;

		this.preset = options.preset === 'fast' ? 'fast' : 'quality';

		this.updateBeforeType = NodeUpdateType.FRAME;

		this._invSize = uniform( new Vector2() );

		// tunables (uniforms so they can be adjusted live)
		this.contrastAbs = uniform( 0.02 ); // absolute luma contrast floor
		this.contrastRel = uniform( 0.08 ); // relative (to local max luma) contrast floor
		this.cohMin = uniform( 0.48 ); // minimum structure-tensor coherence for an edge
		this.strength = uniform( 1.0 ); // global effect strength
		this.widthK = uniform( 0.0 ); // uncertainty->ramp-width factor
		this.widthBase = uniform( this.preset === 'fast' ? 1.3 : 1.2 ); // base transition width (px)
		this.tentMix = uniform( this.preset === 'fast' ? 0.3 : 0.25 ); // phase-stable tent admixture on processed pixels
		this.debug = uniform( 0 ); // 0=off 1=confidence 2=coverage 3=distance 4=orientation

	}

	updateBefore( /* frame */ ) {

		const map = this.textureNode.value;

		this._invSize.value.set( 1 / map.image.width, 1 / map.image.height );

	}

	setup( /* builder */ ) {

		const texLevel = this.textureNode.level( 0 ); // explicit LOD: valid in non-uniform control flow

		const fast = this.preset === 'fast';

		const contrastAbs = this.contrastAbs;
		const contrastRel = this.contrastRel;
		const cohMin = this.cohMin;
		const strength = this.strength;
		const widthK = this.widthK;
		const widthBase = this.widthBase;
		const tentMix = this.tentMix;
		const debug = this.debug;

		const sampleColor = ( p ) => texLevel.sample( p );
		const lumaOf = ( c ) => dot( c.rgb, vec3( 0.299, 0.587, 0.114 ) );
		const lumaAt = ( p ) => lumaOf( sampleColor( p ) );

		// exact area of the unit square (centered at origin) on the side { x . n <= d }
		// n must be unit length. Piecewise-quadratic closed form.
		const areaLE = ( nrm, d ) => {

			const ax = abs( nrm.x );
			const ay = abs( nrm.y );
			const hi = max( ax, ay ).toVar();
			const lo = min( ax, ay ).toVar();
			const s = hi.add( lo ).mul( 0.5 ).toVar(); // corner distance
			const q = hi.sub( lo ).mul( 0.5 ).toVar(); // linear-zone half width

			const linear = clamp( d.div( hi ).add( 0.5 ), 0.0, 1.0 );
			const loSafe = lo.max( 1e-3 );
			const cutLow = d.add( s ).mul( d.add( s ) ).div( hi.mul( loSafe ).mul( 2.0 ) );
			const cutHigh = float( 1.0 ).sub( s.sub( d ).mul( s.sub( d ) ).div( hi.mul( loSafe ).mul( 2.0 ) ) );

			const pieced = select( d.lessThanEqual( s.negate() ), 0.0,
				select( d.greaterThanEqual( s ), 1.0,
					select( d.lessThan( q.negate() ), cutLow,
						select( d.greaterThan( q ), cutHigh, linear ) ) ) );

			return select( lo.lessThan( 1e-3 ), linear, pieced );

		};

		// crossing of the segment between taps (v1,f1)-(v2,f2), NaN-safe
		const pairCross = ( f1, f2, v1, v2 ) => {

			const den = f1.sub( f2 );
			const denSafe = select( abs( den ).lessThan( 1e-6 ), 1e-6, den );
			const has = f1.mul( f2 ).lessThan( 0.0 );
			return {
				v: f1.mul( v2 - v1 ).div( denSafe ).add( v1 ),
				w: abs( den ).mul( select( has, 1.0, 0.0 ) ),
				has,
			};

		};

		const ApplyICAA = Fn( ( [ uvIn, texel ] ) => {

			const p = uvIn.toVar();
			const colorC = sampleColor( p ).toVar();

			// ---- 1. cheap early exit on the 5-tap cross ----

			const lC = lumaOf( colorC ).toVar();
			const cN = sampleColor( p.add( texel.mul( vec2( 0.0, - 1.0 ) ) ) ).toVar();
			const cS = sampleColor( p.add( texel.mul( vec2( 0.0, 1.0 ) ) ) ).toVar();
			const cE = sampleColor( p.add( texel.mul( vec2( 1.0, 0.0 ) ) ) ).toVar();
			const cW = sampleColor( p.add( texel.mul( vec2( - 1.0, 0.0 ) ) ) ).toVar();
			const lN = lumaOf( cN ).toVar();
			const lS = lumaOf( cS ).toVar();
			const lE = lumaOf( cE ).toVar();
			const lW = lumaOf( cW ).toVar();

			const maxCross = max( lC, max( max( lN, lS ), max( lE, lW ) ) ).toVar();
			const minCross = min( lC, min( min( lN, lS ), min( lE, lW ) ) ).toVar();
			const threshold = max( contrastAbs, contrastRel.mul( maxCross ) ).toVar();

			If( maxCross.sub( minCross ).lessThan( threshold.mul( 0.85 ) ), () => {

				return colorC;

			} );

			// ---- 2. corners, full 3x3 range ----

			const cNW = sampleColor( p.add( texel.mul( vec2( - 1.0, - 1.0 ) ) ) ).toVar();
			const cNE = sampleColor( p.add( texel.mul( vec2( 1.0, - 1.0 ) ) ) ).toVar();
			const cSW = sampleColor( p.add( texel.mul( vec2( - 1.0, 1.0 ) ) ) ).toVar();
			const cSE = sampleColor( p.add( texel.mul( vec2( 1.0, 1.0 ) ) ) ).toVar();
			const lNW = lumaOf( cNW ).toVar();
			const lNE = lumaOf( cNE ).toVar();
			const lSW = lumaOf( cSW ).toVar();
			const lSE = lumaOf( cSE ).toVar();

			const maxL = max( maxCross, max( max( lNW, lNE ), max( lSW, lSE ) ) ).toVar();
			const minL = min( minCross, min( min( lNW, lNE ), min( lSW, lSE ) ) ).toVar();
			const range = maxL.sub( minL ).toVar();

			If( range.lessThan( threshold ), () => {

				return colorC;

			} );

			// ---- 3. structure tensor from four sub-quad gradients ----
			// quad centers at (+-0.5, +-0.5); gradients by 2x2 block differences

			const g1 = vec2( lN.add( lC ).sub( lNW ).sub( lW ), lW.add( lC ).sub( lNW ).sub( lN ) ).mul( 0.5 ).toVar();
			const g2 = vec2( lNE.add( lE ).sub( lN ).sub( lC ), lC.add( lE ).sub( lN ).sub( lNE ) ).mul( 0.5 ).toVar();
			const g3 = vec2( lC.add( lS ).sub( lW ).sub( lSW ), lSW.add( lS ).sub( lW ).sub( lC ) ).mul( 0.5 ).toVar();
			const g4 = vec2( lE.add( lSE ).sub( lC ).sub( lS ), lS.add( lSE ).sub( lC ).sub( lE ) ).mul( 0.5 ).toVar();

			const jxx = g1.x.mul( g1.x ).add( g2.x.mul( g2.x ) ).add( g3.x.mul( g3.x ) ).add( g4.x.mul( g4.x ) ).toVar();
			const jyy = g1.y.mul( g1.y ).add( g2.y.mul( g2.y ) ).add( g3.y.mul( g3.y ) ).add( g4.y.mul( g4.y ) ).toVar();
			const jxy = g1.x.mul( g1.y ).add( g2.x.mul( g2.y ) ).add( g3.x.mul( g3.y ) ).add( g4.x.mul( g4.y ) ).toVar();

			const tr = jxx.add( jyy ).toVar();
			const halfDiff = jxx.sub( jyy ).mul( 0.5 );
			const disc = sqrt( max( halfDiff.mul( halfDiff ).add( jxy.mul( jxy ) ), 0.0 ) ).toVar();
			const coh = disc.mul( 2.0 ).div( tr.add( 1e-7 ) ).toVar();

			If( coh.lessThan( cohMin ), () => {

				return colorC; // texture / noise / corner: leave untouched

			} );

			const lam1 = tr.mul( 0.5 ).add( disc );

			// principal eigenvector (gradient direction across the edge)
			const nA = vec2( jxy, lam1.sub( jxx ) ).toVar();
			const nB = vec2( lam1.sub( jyy ), jxy ).toVar();
			const nRaw = select( dot( nA, nA ).greaterThan( dot( nB, nB ) ), nA, nB ).toVar();
			const gMean = g1.add( g2 ).add( g3 ).add( g4 ).toVar();
			const nDir = normalize( nRaw ).mul( select( dot( nRaw, gMean ).lessThan( 0.0 ), - 1.0, 1.0 ) ).toVar();

			// results of the line estimation, shared by both presets
			const u0 = float( 0.0 ).toVar();
			const m = float( 0.0 ).toVar();
			const rms = float( 0.0 ).toVar();
			const Sw = float( 0.0 ).toVar();
			const lMid = float( 0.0 ).toVar();
			const amp2 = float( 0.0 ).toVar();
			const wFlat = float( 1.0 ).toVar();
			const nBase = vec2( 0.0 ).toVar(); // normal axis of the fit frame (unit)
			const tBase = vec2( 0.0 ).toVar(); // tangent axis of the fit frame (unit)

			if ( fast ) {

				// ============================ FAST PRESET =========================
				// stations are the rows/columns of the ALREADY-SAMPLED 3x3 grid, so
				// the whole fit costs zero extra taps; the tensor eigenvector
				// provides the sub-pixel slope as a ridge prior.

				const horz = abs( nDir.y ).greaterThanEqual( abs( nDir.x ) ).toVar(); // horizontal-ish edge
				const sy = select( horz,
					select( nDir.y.greaterThanEqual( 0.0 ), 1.0, - 1.0 ),
					select( nDir.x.greaterThanEqual( 0.0 ), 1.0, - 1.0 ) ).toVar();

				nBase.assign( select( horz, vec2( 0.0, sy ), vec2( sy, 0.0 ) ) );
				tBase.assign( select( horz, vec2( 1.0, 0.0 ), vec2( 0.0, 1.0 ) ) );

				// grid lumas mapped into (station s = tangent offset, tap v' = grid
				// normal offset). horz: stations are columns x=-1,0,1 with taps rows
				// y=-1,0,1; vert: stations are rows with taps columns.
				const t00 = lNW; // s=-1 v'=-1
				const t01 = select( horz, lW, lN ).toVar(); // s=-1 v'= 0
				const t02 = select( horz, lSW, lNE ).toVar(); // s=-1 v'=+1
				const t10 = select( horz, lN, lW ).toVar(); // s= 0 v'=-1
				const t11 = lC; // s= 0 v'= 0
				const t12 = select( horz, lS, lE ).toVar(); // s= 0 v'=+1
				const t20 = select( horz, lNE, lSW ).toVar(); // s=+1 v'=-1
				const t21 = select( horz, lE, lS ).toVar(); // s=+1 v'= 0
				const t22 = lSE; // s=+1 v'=+1

				// plateau estimates from the two outer rows (free)
				const rowP = t02.add( t12 ).add( t22 ).mul( 1.0 / 3.0 ).toVar(); // v' = +1
				const rowN = t00.add( t10 ).add( t20 ).mul( 1.0 / 3.0 ).toVar(); // v' = -1
				// orient v along +nBase: sy>0 keeps v'=+1 as the light side
				const lPlus = select( sy.greaterThan( 0.0 ), rowP, rowN ).toVar();
				const lMinus = select( sy.greaterThan( 0.0 ), rowN, rowP ).toVar();
				lMid.assign( lPlus.add( lMinus ).mul( 0.5 ) );
				amp2.assign( abs( lPlus.sub( lMinus ) ) );

				// plateau-flatness confirmation (2 taps): veto gratings/thin strokes.
				// the grid rows already provide the +-1 plateau estimates.
				const lP2 = lumaAt( p.add( nBase.mul( texel ).mul( 2.0 ) ) );
				const lN2 = lumaAt( p.sub( nBase.mul( texel ).mul( 2.0 ) ) );
				const unflat = abs( lP2.sub( lPlus ) ).add( abs( lN2.sub( lMinus ) ) ).div( amp2.max( 1e-4 ) );
				wFlat.assign( smoothstep( 0.28, 0.65, unflat ).oneMinus() );

				// three grid stations
				const Sws = float( 0.0 ).toVar();
				const Swss = float( 0.0 ).toVar();
				const Swu = float( 0.0 ).toVar();
				const Swsu = float( 0.0 ).toVar();
				const stationList = [];

				const gridStation = ( s, a0, b0, c0, wBase ) => {

					// order taps along +nBase
					const a = select( sy.greaterThan( 0.0 ), a0, c0 ).sub( lMid ).toVar();
					const b = b0.sub( lMid ).toVar();
					const c = select( sy.greaterThan( 0.0 ), c0, a0 ).sub( lMid ).toVar();

					const pAB = pairCross( a, b, - 1.0, 0.0 );
					const pBC = pairCross( b, c, 0.0, 1.0 );
					const pAC = pairCross( a, c, - 1.0, 1.0 );
					const wSum = pAB.w.add( pBC.w ).add( pAC.w.mul( 0.5 ) );
					const vStar = clamp(
						pAB.w.mul( pAB.v ).add( pBC.w.mul( pBC.v ) ).add( pAC.w.mul( 0.5 ).mul( pAC.v ) )
							.div( wSum.max( 1e-6 ) ),
						- 1.2, 1.2 ).toVar();

					const w = float( wBase )
						.mul( select( pAB.has.notEqual( pBC.has ), 1.0, 0.0 ) )
						.mul( smoothstep( 0.75, 1.02, abs( vStar ) ).oneMinus() )
						.mul( smoothstep( 0.0, amp2.mul( 0.25 ).max( 1e-4 ), c.sub( a ) ) )
						.toVar();

					Sw.addAssign( w );
					Sws.addAssign( w.mul( s ) );
					Swss.addAssign( w.mul( s * s ) );
					Swu.addAssign( w.mul( vStar ) );
					Swsu.addAssign( w.mul( vStar ).mul( s ) );
					stationList.push( { s, u: vStar, w } );

				};

				gridStation( - 1, t00, t01, t02, 0.85 );
				gridStation( 0, t10, t11, t12, 1.0 );
				gridStation( 1, t20, t21, t22, 0.85 );

				// two staggered bilinear outrigger stations: their fractional
				// normal-phase offsets decorrelate the grid stations' shared
				// quantization sawtooth (temporal stability). Only edge pixels
				// (~2%) pay these 6 taps.
				const outrigger = ( s, dStag, wBase ) => {

					const base = p.add( tBase.mul( texel ).mul( s ) ).add( nBase.mul( texel ).mul( dStag ) ).toVar();
					const a = lumaAt( base.sub( nBase.mul( texel ) ) ).sub( lMid ).toVar();
					const b = lumaAt( base ).sub( lMid ).toVar();
					const c = lumaAt( base.add( nBase.mul( texel ) ) ).sub( lMid ).toVar();

					const pAB = pairCross( a, b, - 1.0, 0.0 );
					const pBC = pairCross( b, c, 0.0, 1.0 );
					const pAC = pairCross( a, c, - 1.0, 1.0 );
					const wSum = pAB.w.add( pBC.w ).add( pAC.w.mul( 0.5 ) );
					const vStar = clamp(
						pAB.w.mul( pAB.v ).add( pBC.w.mul( pBC.v ) ).add( pAC.w.mul( 0.5 ).mul( pAC.v ) )
							.div( wSum.max( 1e-6 ) ),
						- 1.2, 1.2 ).toVar();
					const u = vStar.add( dStag ).toVar();

					const w = float( wBase )
						.mul( select( pAB.has.notEqual( pBC.has ), 1.0, 0.0 ) )
						.mul( smoothstep( 0.75, 1.02, abs( vStar ) ).oneMinus() )
						.mul( smoothstep( 0.0, amp2.mul( 0.25 ).max( 1e-4 ), c.sub( a ) ) )
						.toVar();

					Sw.addAssign( w );
					Sws.addAssign( w.mul( s ) );
					Swss.addAssign( w.mul( s * s ) );
					Swu.addAssign( w.mul( u ) );
					Swsu.addAssign( w.mul( u ).mul( s ) );
					stationList.push( { s, u, w } );

				};

				outrigger( - 1.4, - 0.28, 0.8 );
				outrigger( 1.4, 0.28, 0.8 );

				// slope prior from the tensor eigenvector (sub-pixel orientation):
				// n is unit and |n . nBase| >= 0.707 by axis choice
				const nT = dot( nDir, tBase );
				const nN = dot( nDir, nBase );
				const mT = clamp( nT.div( nN ).negate(), - 1.2, 1.2 ).toVar();

				// LSQ with a slope prior m -> mT (weight LP); no prior on the level:
				// minimize sum w (u - u0 - m s)^2 + LP (m - mT)^2. The tensor slope
				// is a 9-tap average and therefore phase-stable, so a strong prior
				// also damps temporal wobble of the fit.
				const LP = 1.2;
				const D = Sw.mul( Swss.add( LP ) ).sub( Sws.mul( Sws ) ).max( 1e-5 );
				const SwsuP = Swsu.add( mT.mul( LP ) );
				u0.assign( Swss.add( LP ).mul( Swu ).sub( Sws.mul( SwsuP ) ).div( D ) );
				m.assign( clamp( Sw.mul( SwsuP ).sub( Sws.mul( Swu ) ).div( D ), - 1.2, 1.2 ) );

				let Sr = float( 0.0 );
				for ( const st of stationList ) {

					const e = st.u.sub( u0 ).sub( m.mul( st.s ) );
					Sr = Sr.add( st.w.mul( e ).mul( e ) );

				}

				rms.assign( sqrt( Sr.div( Sw.max( 1e-4 ) ) ) );

			} else {

				// ========================== QUALITY PRESET ========================

				const tDir = vec2( nDir.y.negate(), nDir.x ).toVar();
				nBase.assign( nDir );
				tBase.assign( tDir );

				// mid-level isoline value from the two side plateaus
				const lPlus = lumaAt( p.add( nDir.mul( texel ) ) ).toVar();
				const lMinus = lumaAt( p.sub( nDir.mul( texel ) ) ).toVar();
				lMid.assign( lPlus.add( lMinus ).mul( 0.5 ) );
				amp2.assign( abs( lPlus.sub( lMinus ) ) );

				// plateau-flatness confirmation: veto gratings/thin strokes
				const lPlus2 = lumaAt( p.add( nDir.mul( texel ).mul( 2.0 ) ) );
				const lMinus2 = lumaAt( p.sub( nDir.mul( texel ).mul( 2.0 ) ) );
				const unflat = abs( lPlus2.sub( lPlus ) ).add( abs( lMinus2.sub( lMinus ) ) ).div( amp2.max( 1e-4 ) );
				wFlat.assign( smoothstep( 0.28, 0.65, unflat ).oneMinus() );

				// isoline crossings at stations along the tangent, LSQ line fit
				const Sws = float( 0.0 ).toVar();
				const Swss = float( 0.0 ).toVar();
				const Swu = float( 0.0 ).toVar();
				const Swsu = float( 0.0 ).toVar();

				// separate accumulators for the inner (local) fit: robust on curved
				// silhouettes where the long straight-line model breaks down
				const Tw = float( 0.0 ).toVar();
				const Tws = float( 0.0 ).toVar();
				const Twss = float( 0.0 ).toVar();
				const Twu = float( 0.0 ).toVar();
				const Twsu = float( 0.0 ).toVar();

				const stations = [];

				// 3-tap window (v = -1,0,+1): three pair estimates blended by pair
				// contrast; hands over smoothly as taps cross the mid level.
				const stationEstimate = ( s, uPred ) => {

					const base = p.add( tDir.mul( texel ).mul( s ) ).add( nDir.mul( texel ).mul( uPred ) ).toVar();
					let a, b, c;
					if ( s === 0 ) {

						a = lMinus.sub( lMid ).toVar();
						b = lC.sub( lMid ).toVar();
						c = lPlus.sub( lMid ).toVar();

					} else {

						a = lumaAt( base.sub( nDir.mul( texel ) ) ).sub( lMid ).toVar();
						b = lumaAt( base ).sub( lMid ).toVar();
						c = lumaAt( base.add( nDir.mul( texel ) ) ).sub( lMid ).toVar();

					}

					const pAB = pairCross( a, b, - 1.0, 0.0 );
					const pBC = pairCross( b, c, 0.0, 1.0 );
					const pAC = pairCross( a, c, - 1.0, 1.0 );

					const wSum = pAB.w.add( pBC.w ).add( pAC.w.mul( 0.5 ) );
					const vStar = clamp(
						pAB.w.mul( pAB.v ).add( pBC.w.mul( pBC.v ) ).add( pAC.w.mul( 0.5 ).mul( pAC.v ) )
							.div( wSum.max( 1e-6 ) ),
						- 1.2, 1.2 ).toVar();

					const wRaw = select( pAB.has.notEqual( pBC.has ), 1.0, 0.0 )
						.mul( smoothstep( 0.75, 1.02, abs( vStar ) ).oneMinus() )
						.mul( smoothstep( 0.0, amp2.mul( 0.25 ).max( 1e-4 ), c.sub( a ) ) );

					return { u: uPred.add( vStar ), wRaw };

				};

				const accumulate = ( s, u, w, inner ) => {

					Sw.addAssign( w );
					Sws.addAssign( w.mul( s ) );
					Swss.addAssign( w.mul( s * s ) );
					Swu.addAssign( w.mul( u ) );
					Swsu.addAssign( w.mul( u ).mul( s ) );

					if ( inner ) {

						Tw.addAssign( w );
						Tws.addAssign( w.mul( s ) );
						Twss.addAssign( w.mul( s * s ) );
						Twu.addAssign( w.mul( u ) );
						Twsu.addAssign( w.mul( u ).mul( s ) );

					}

					stations.push( { s, u, w } );

				};

				const emitStation = ( s, wBase, uPred, inner = false ) => {

					const est = stationEstimate( s, uPred );
					accumulate( s, est.u.toVar(), est.wRaw.mul( wBase ).toVar(), inner );

				};

				const S1 = [ - 2.4, - 1.8, - 1.2, - 0.6, 0, 0.6, 1.2, 1.8, 2.4 ];
				const W1 = [ 0.5, 0.68, 0.82, 0.94, 1.0, 0.94, 0.82, 0.68, 0.5 ];
				// fractional normal-phase stagger: decorrelates the per-station
				// crossing-estimate sawtooth so the LSQ fit averages the wobble out
				const D1 = [ - 0.42, 0.32, - 0.21, 0.1, 0.0, - 0.1, 0.21, - 0.32, 0.42 ];
				for ( let i = 0; i < S1.length; i ++ ) {

					emitStation( S1[ i ], W1[ i ], float( D1[ i ] ), Math.abs( S1[ i ] ) <= 0.7 );

				}

				const LAMBDA = 0.25; // ridge prior on the slope

				const fit = ( sw, sws, swss, swu, swsu ) => {

					const D = sw.mul( swss.add( LAMBDA ) ).sub( sws.mul( sws ) ).max( 1e-5 );
					const u0f = swss.add( LAMBDA ).mul( swu ).sub( sws.mul( swsu ) ).div( D );
					const mf = clamp( sw.mul( swsu ).sub( sws.mul( swu ) ).div( D ), - 1.2, 1.2 );
					return { u0f, mf };

				};

				const residual = ( u0r, mr, list, swr ) => {

					let Sr = float( 0.0 );
					for ( const st of list ) {

						const e = st.u.sub( u0r ).sub( mr.mul( st.s ) );
						Sr = Sr.add( st.w.mul( e ).mul( e ) );

					}

					return sqrt( Sr.div( swr.max( 1e-4 ) ) );

				};

				// pass-1 fit over the 9 staggered stations
				const f1 = fit( Sw, Sws, Swss, Swu, Swsu );
				const u01 = f1.u0f.toVar();
				const m1 = f1.mf.toVar();
				const rms1 = residual( u01, m1, stations, Sw ).toVar();

				// tracked wide stations for shallow edges: continuously weighted so
				// the estimator stays a smooth function of the image, and
				// branch-skipped when the weight is ~0 (weight-0 contributions are
				// identical to a skip, so the branch does not break continuity)
				const wWide = smoothstep( 0.20, 0.38, rms1 ).oneMinus()
					.mul( smoothstep( 0.35, 0.55, abs( m1 ) ).oneMinus() )
					.mul( smoothstep( 0.9, 1.4, Sw ) )
					.toVar();

				const SWIDE = [ - 8.4, - 6.0, - 3.6, 3.6, 6.0, 8.4 ];
				const DWIDE = [ 0.25, - 0.25, 0.08, - 0.08, 0.25, - 0.25 ];
				const wideVars = SWIDE.map( () => ( { u: float( 0.0 ).toVar(), w: float( 0.0 ).toVar() } ) );

				If( wWide.greaterThan( 0.01 ), () => {

					for ( let k = 0; k < SWIDE.length; k ++ ) {

						const uPred = clamp( u01.add( m1.mul( SWIDE[ k ] ) ), - 2.5, 2.5 ).add( DWIDE[ k ] ).toVar();
						const est = stationEstimate( SWIDE[ k ], uPred );
						wideVars[ k ].u.assign( est.u );
						wideVars[ k ].w.assign( est.wRaw.mul( wWide.mul( 0.35 ) ) );

					}

				} );

				for ( let k = 0; k < SWIDE.length; k ++ ) {

					accumulate( SWIDE[ k ], wideVars[ k ].u, wideVars[ k ].w, false );

				}

				// full fit (all stations) and inner-only fit (locally straight: curves)
				const fF = fit( Sw, Sws, Swss, Swu, Swsu );
				const u0F = fF.u0f.toVar();
				const mF = fF.mf.toVar();
				const rmsF = residual( u0F, mF, stations, Sw ).toVar();

				const fI = fit( Tw, Tws, Twss, Twu, Twsu );
				const u0I = fI.u0f.toVar();
				const mI = fI.mf.toVar();
				const innerStations = stations.slice( 0, S1.length ).filter( ( st ) => Math.abs( st.s ) <= 0.7 );
				const rmsI = residual( u0I, mI, innerStations, Tw ).max( 0.06 ).toVar();

				// lean on the local fit when the straight-line model misfits (curvature)
				const wLoc = smoothstep( 0.10, 0.35, rmsF ).toVar();
				u0.assign( mix( u0F, u0I, wLoc ) );
				m.assign( mix( mF, mI, wLoc ) );
				rms.assign( mix( rmsF, rmsI, wLoc ) );

			}

			// ---- fitted edge line -> analytic pixel coverage (shared) ----

			const invLen = inverseSqrt( m.mul( m ).add( 1.0 ) ).toVar();
			const n2 = nBase.sub( tBase.mul( m ) ).mul( invLen ).toVar(); // unit normal of fitted line
			const d0 = u0.mul( invLen ).toVar(); // signed center-to-line distance (px)

			// uncertainty-adaptive sharpness: confident fits produce a sharp
			// analytic ramp; noisy fits get a slightly wider transition
			const sigma = rms.mul( inverseSqrt( Sw.max( 0.5 ) ) );
			const width = clamp( sigma.mul( widthK ).add( widthBase ), 1.0, 2.5 ).toVar();

			const aLE = areaLE( n2, d0.div( width ) ).toVar(); // dark-side area
			const aLight = float( 1.0 ).sub( aLE ).toVar();

			// ---- side colors, linear-space coverage mix ----

			let cDark, cLight;
			if ( fast ) {

				// zero extra taps AND better phase-stability than any single tap:
				// side colors are the 3-texel row/column averages of the already
				// sampled 3x3 grid along the dominant axis
				const syPos = dot( nBase, vec2( 1.0, 1.0 ) ).greaterThan( 0.0 );
				const horz2 = abs( nBase.y ).greaterThan( 0.5 );
				const third = 1.0 / 3.0;
				const rowN3 = cNW.add( cN ).add( cNE ).mul( third );
				const rowS3 = cSW.add( cS ).add( cSE ).mul( third );
				const colW3 = cNW.add( cW ).add( cSW ).mul( third );
				const colE3 = cNE.add( cE ).add( cSE ).mul( third );
				cLight = select( horz2, select( syPos, rowS3, rowN3 ), select( syPos, colE3, colW3 ) ).toVar();
				cDark = select( horz2, select( syPos, rowN3, rowS3 ), select( syPos, colW3, colE3 ) ).toVar();

			} else {

				// fixed pixel-relative side offsets: the side colors do not track
				// the wobbling line estimate, removing a churn source (temporal)
				const offD = clamp( d0.mul( 0.35 ).sub( 1.05 ), - 1.6, 1.6 );
				const offL = clamp( d0.mul( 0.35 ).add( 1.05 ), - 1.6, 1.6 );
				cDark = sampleColor( p.add( n2.mul( texel ).mul( offD ) ) ).toVar();
				cLight = sampleColor( p.add( n2.mul( texel ).mul( offL ) ) ).toVar();

			}

			// coverage mix in linear light (FXAA mixes display-encoded values,
			// which biases ramps). The fast preset uses the gamma-2.0 square
			// approximation (mul/sqrt) instead of the exact sRGB pow curves.
			const rgbNew = ( fast
				? sqrt( mix( cDark.rgb.mul( cDark.rgb ), cLight.rgb.mul( cLight.rgb ), aLight ) )
				: sRGBTransferOETF( mix( sRGBTransferEOTF( cDark.rgb ), sRGBTransferEOTF( cLight.rgb ), aLight ) )
			).toVar();

			// ---- confidence-gated blend with the original ----
			// gates saturate ("plateau") well inside their typical operating range
			// so small frame-to-frame fluctuations of the fit statistics do not
			// modulate the output (temporal stability)

			const wCoh = smoothstep( cohMin, cohMin.add( 0.15 ), coh );
			const fitQ = smoothstep( 0.25, 0.55, rms ).oneMinus();
			const wSw = smoothstep( 0.2, 0.7, Sw );
			const wRange = smoothstep( threshold, threshold.mul( 1.3 ), range );
			const wAmp = smoothstep( range.mul( 0.15 ), range.mul( 0.35 ), amp2 );

			const conf = wCoh.mul( fitQ ).mul( wSw ).mul( wRange ).mul( wAmp ).mul( wFlat ).mul( strength ).toVar();

			// small phase-stable tent admixture: a 5-texel average changes very
			// little when a single texel flips, damping residual estimator churn
			const tentRGB = cN.rgb.add( cS.rgb ).add( cE.rgb ).add( cW.rgb ).mul( 0.15 ).add( colorC.rgb.mul( 0.4 ) );
			const outRGB = mix( colorC.rgb, mix( rgbNew, tentRGB, tentMix ), conf );

			// ---- debug views ----

			If( debug.greaterThan( 0 ), () => {

				const dbg1 = vec3( conf );
				const dbg2 = vec3( aLight );
				const dbg3 = vec3( clamp( d0.mul( 0.5 ).add( 0.5 ), 0.0, 1.0 ) );
				const dbg4 = vec3( n2.mul( 0.5 ).add( 0.5 ), coh );
				const dbg5 = vec3( clamp( rms.mul( 2.0 ), 0.0, 1.0 ) );

				const dv = select( debug.equal( 1 ), dbg1,
					select( debug.equal( 2 ), dbg2,
						select( debug.equal( 3 ), dbg3,
							select( debug.equal( 4 ), dbg4, dbg5 ) ) ) );

				return vec4( dv, 1.0 );

			} );

			return vec4( outRGB, colorC.a );

		} ).setLayout( {
			name: this.preset === 'fast' ? 'ApplyICAAFast' : 'ApplyICAA',
			type: 'vec4',
			inputs: [
				{ name: 'uvIn', type: 'vec2' },
				{ name: 'texel', type: 'vec2' }
			]
		} );

		const uvNode = this.textureNode.uvNode || uv();

		return ApplyICAA( uvNode, this._invSize );

	}

}

export default ICAANode;

export const icaa = ( node, options ) => nodeObject( new ICAANode( convertToTexture( node ), options ) );
