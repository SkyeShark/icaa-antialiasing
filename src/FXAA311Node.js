import { Vector2, TempNode } from 'three/webgpu';
import {
	nodeObject, Fn, NodeUpdateType, uniform, convertToTexture, uv,
	float, vec2, vec3, vec4, dot, abs, max, min, clamp, select, If, bool
} from 'three/tsl';

/**
 * Faithful TSL port of NVIDIA FXAA 3.11 (FXAA3_11.h, FXAA_PC quality path,
 * FXAA_QUALITY__PRESET 12 — the preset the classic three.js FXAAShader used).
 *
 * The statement order, variable names and constants follow the original
 * FxaaPixelShader by Timothy Lottes. Luma is computed as dot(rgb, luma
 * weights) on the display-referred (sRGB-encoded) input, equivalent to the
 * "luma in alpha" convention of the original.
 *
 * Quality knobs default to the HIGH-QUALITY values recommended in the
 * original header (favorable to FXAA in any comparison):
 *   fxaaQualitySubpix           0.75
 *   fxaaQualityEdgeThreshold    0.125
 *   fxaaQualityEdgeThresholdMin 0.0625
 */
class FXAA311Node extends TempNode {

	static get type() {

		return 'FXAA311Node';

	}

	constructor( textureNode ) {

		super( 'vec4' );

		this.textureNode = textureNode;

		this.updateBeforeType = NodeUpdateType.FRAME;

		this._invSize = uniform( new Vector2() );

		this.fxaaQualitySubpix = uniform( 0.75 );
		this.fxaaQualityEdgeThreshold = uniform( 0.125 );
		this.fxaaQualityEdgeThresholdMin = uniform( 0.0625 );

	}

	updateBefore( /* frame */ ) {

		const map = this.textureNode.value;

		this._invSize.value.set( 1 / map.image.width, 1 / map.image.height );

	}

	setup( /* builder */ ) {

		const texLevel = this.textureNode.level( 0 );

		const fxaaQualitySubpix = this.fxaaQualitySubpix;
		const fxaaQualityEdgeThreshold = this.fxaaQualityEdgeThreshold;
		const fxaaQualityEdgeThresholdMin = this.fxaaQualityEdgeThresholdMin;

		// FXAA_QUALITY__PRESET 12
		const P = [ 1.0, 1.5, 2.0, 4.0, 12.0 ];

		const FxaaTexTop = ( pos ) => texLevel.sample( pos );
		const FxaaLuma = ( rgba ) => dot( rgba.rgb, vec3( 0.299, 0.587, 0.114 ) );
		const FxaaTexOff = ( pos, ox, oy, rcpFrame ) => texLevel.sample( pos.add( vec2( ox, oy ).mul( rcpFrame ) ) );

		const FxaaPixelShader = Fn( ( [ pos, fxaaQualityRcpFrame ] ) => {

			const posM = pos.toVar();
			const rgbyM = FxaaTexTop( posM ).toVar();
			const lumaM = FxaaLuma( rgbyM ).toVar();
			const lumaS = FxaaLuma( FxaaTexOff( posM, 0.0, 1.0, fxaaQualityRcpFrame ) ).toVar();
			const lumaE = FxaaLuma( FxaaTexOff( posM, 1.0, 0.0, fxaaQualityRcpFrame ) ).toVar();
			const lumaN = FxaaLuma( FxaaTexOff( posM, 0.0, - 1.0, fxaaQualityRcpFrame ) ).toVar();
			const lumaW = FxaaLuma( FxaaTexOff( posM, - 1.0, 0.0, fxaaQualityRcpFrame ) ).toVar();

			const maxSM = max( lumaS, lumaM );
			const minSM = min( lumaS, lumaM );
			const maxESM = max( lumaE, maxSM );
			const minESM = min( lumaE, minSM );
			const maxWN = max( lumaN, lumaW );
			const minWN = min( lumaN, lumaW );
			const rangeMax = max( maxWN, maxESM ).toVar();
			const rangeMin = min( minWN, minESM ).toVar();
			const rangeMaxScaled = rangeMax.mul( fxaaQualityEdgeThreshold );
			const range = rangeMax.sub( rangeMin ).toVar();
			const rangeMaxClamped = max( fxaaQualityEdgeThresholdMin, rangeMaxScaled );

			If( range.lessThan( rangeMaxClamped ), () => {

				return rgbyM;

			} );

			const lumaNW = FxaaLuma( FxaaTexOff( posM, - 1.0, - 1.0, fxaaQualityRcpFrame ) ).toVar();
			const lumaSE = FxaaLuma( FxaaTexOff( posM, 1.0, 1.0, fxaaQualityRcpFrame ) ).toVar();
			const lumaNE = FxaaLuma( FxaaTexOff( posM, 1.0, - 1.0, fxaaQualityRcpFrame ) ).toVar();
			const lumaSW = FxaaLuma( FxaaTexOff( posM, - 1.0, 1.0, fxaaQualityRcpFrame ) ).toVar();

			const lumaNS = lumaN.add( lumaS ).toVar();
			const lumaWE = lumaW.add( lumaE ).toVar();
			const subpixRcpRange = float( 1.0 ).div( range ).toVar();
			const subpixNSWE = lumaNS.add( lumaWE );
			const edgeHorz1 = lumaM.mul( - 2.0 ).add( lumaNS );
			const edgeVert1 = lumaM.mul( - 2.0 ).add( lumaWE );

			const lumaNESE = lumaNE.add( lumaSE );
			const lumaNWNE = lumaNW.add( lumaNE );
			const edgeHorz2 = lumaE.mul( - 2.0 ).add( lumaNESE );
			const edgeVert2 = lumaN.mul( - 2.0 ).add( lumaNWNE );

			const lumaNWSW = lumaNW.add( lumaSW );
			const lumaSWSE = lumaSW.add( lumaSE );
			const edgeHorz4 = abs( edgeHorz1 ).mul( 2.0 ).add( abs( edgeHorz2 ) );
			const edgeVert4 = abs( edgeVert1 ).mul( 2.0 ).add( abs( edgeVert2 ) );
			const edgeHorz3 = lumaW.mul( - 2.0 ).add( lumaNWSW );
			const edgeVert3 = lumaS.mul( - 2.0 ).add( lumaSWSE );
			const edgeHorz = abs( edgeHorz3 ).add( edgeHorz4 );
			const edgeVert = abs( edgeVert3 ).add( edgeVert4 );

			const subpixNWSWNESE = lumaNWSW.add( lumaNESE );
			const lengthSign = float( fxaaQualityRcpFrame.x ).toVar();
			const horzSpan = edgeHorz.greaterThanEqual( edgeVert ).toVar();
			const subpixA = subpixNSWE.mul( 2.0 ).add( subpixNWSWNESE );

			const lumaNvar = lumaN.toVar();
			const lumaSvar = lumaS.toVar();
			If( horzSpan.not(), () => {

				lumaNvar.assign( lumaW );
				lumaSvar.assign( lumaE );

			} ).Else( () => {

				lengthSign.assign( fxaaQualityRcpFrame.y );

			} );

			const subpixB = subpixA.mul( 1.0 / 12.0 ).sub( lumaM );

			const gradientN = lumaNvar.sub( lumaM ).toVar();
			const gradientS = lumaSvar.sub( lumaM ).toVar();
			const lumaNN = lumaNvar.add( lumaM ).toVar();
			const lumaSS = lumaSvar.add( lumaM ).toVar();
			const pairN = abs( gradientN ).greaterThanEqual( abs( gradientS ) ).toVar();
			const gradient = max( abs( gradientN ), abs( gradientS ) ).toVar();
			If( pairN, () => {

				lengthSign.assign( lengthSign.negate() );

			} );
			const subpixC = clamp( abs( subpixB ).mul( subpixRcpRange ), 0.0, 1.0 ).toVar();

			const posB = posM.toVar();
			const offNP = vec2(
				select( horzSpan, fxaaQualityRcpFrame.x, 0.0 ),
				select( horzSpan, 0.0, fxaaQualityRcpFrame.y )
			).toVar();
			If( horzSpan.not(), () => {

				posB.x.addAssign( lengthSign.mul( 0.5 ) );

			} ).Else( () => {

				posB.y.addAssign( lengthSign.mul( 0.5 ) );

			} );

			const posN = posB.sub( offNP.mul( P[ 0 ] ) ).toVar();
			const posP = posB.add( offNP.mul( P[ 0 ] ) ).toVar();
			const subpixD = subpixC.mul( - 2.0 ).add( 3.0 );
			const lumaEndN = FxaaLuma( FxaaTexTop( posN ) ).toVar();
			const subpixE = subpixC.mul( subpixC );
			const lumaEndP = FxaaLuma( FxaaTexTop( posP ) ).toVar();

			If( pairN.not(), () => {

				lumaNN.assign( lumaSS );

			} );
			const gradientScaled = gradient.mul( 1.0 / 4.0 ).toVar();
			const lumaMM = lumaM.sub( lumaNN.mul( 0.5 ) ).toVar();
			const subpixF = subpixD.mul( subpixE ).toVar();
			const lumaMLTZero = lumaMM.lessThan( 0.0 ).toVar();

			lumaEndN.assign( lumaEndN.sub( lumaNN.mul( 0.5 ) ) );
			lumaEndP.assign( lumaEndP.sub( lumaNN.mul( 0.5 ) ) );
			const doneN = abs( lumaEndN ).greaterThanEqual( gradientScaled ).toVar();
			const doneP = abs( lumaEndP ).greaterThanEqual( gradientScaled ).toVar();
			If( doneN.not(), () => {

				posN.assign( posN.sub( offNP.mul( P[ 1 ] ) ) );

			} );
			const doneNP = doneN.not().or( doneP.not() ).toVar();
			If( doneP.not(), () => {

				posP.assign( posP.add( offNP.mul( P[ 1 ] ) ) );

			} );

			// search iterations for P2..P4 (preset 12: FXAA_QUALITY__PS = 5)
			for ( let k = 2; k < P.length; k ++ ) {

				If( doneNP, () => {

					If( doneN.not(), () => {

						lumaEndN.assign( FxaaLuma( FxaaTexTop( posN ) ) );
						lumaEndN.assign( lumaEndN.sub( lumaNN.mul( 0.5 ) ) );

					} );
					If( doneP.not(), () => {

						lumaEndP.assign( FxaaLuma( FxaaTexTop( posP ) ) );
						lumaEndP.assign( lumaEndP.sub( lumaNN.mul( 0.5 ) ) );

					} );
					doneN.assign( abs( lumaEndN ).greaterThanEqual( gradientScaled ) );
					doneP.assign( abs( lumaEndP ).greaterThanEqual( gradientScaled ) );
					If( doneN.not(), () => {

						posN.assign( posN.sub( offNP.mul( P[ k ] ) ) );

					} );
					doneNP.assign( doneN.not().or( doneP.not() ) );
					If( doneP.not(), () => {

						posP.assign( posP.add( offNP.mul( P[ k ] ) ) );

					} );

				} );

			}

			const dstN = select( horzSpan, posM.x.sub( posN.x ), posM.y.sub( posN.y ) ).toVar();
			const dstP = select( horzSpan, posP.x.sub( posM.x ), posP.y.sub( posM.y ) ).toVar();

			const goodSpanN = lumaEndN.lessThan( 0.0 ).notEqual( lumaMLTZero );
			const spanLength = dstP.add( dstN );
			const goodSpanP = lumaEndP.lessThan( 0.0 ).notEqual( lumaMLTZero );
			const spanLengthRcp = float( 1.0 ).div( spanLength );

			const directionN = dstN.lessThan( dstP );
			const dst = min( dstN, dstP );
			const goodSpan = select( directionN, goodSpanN, goodSpanP );
			const pixelOffset = dst.mul( spanLengthRcp.negate() ).add( 0.5 );
			const pixelOffsetGood = select( goodSpan, pixelOffset, 0.0 );
			const subpixG = subpixF.mul( subpixF );
			const subpixH = subpixG.mul( fxaaQualitySubpix );
			const pixelOffsetSubpix = max( pixelOffsetGood, subpixH ).toVar();

			If( horzSpan.not(), () => {

				posM.x.addAssign( pixelOffsetSubpix.mul( lengthSign ) );

			} ).Else( () => {

				posM.y.addAssign( pixelOffsetSubpix.mul( lengthSign ) );

			} );

			return vec4( FxaaTexTop( posM ).rgb, rgbyM.a );

		} ).setLayout( {
			name: 'FxaaPixelShader311',
			type: 'vec4',
			inputs: [
				{ name: 'pos', type: 'vec2' },
				{ name: 'fxaaQualityRcpFrame', type: 'vec2' }
			]
		} );

		const uvNode = this.textureNode.uvNode || uv();

		return FxaaPixelShader( uvNode, this._invSize );

	}

}

export default FXAA311Node;

export const fxaa311 = ( node ) => nodeObject( new FXAA311Node( convertToTexture( node ) ) );
