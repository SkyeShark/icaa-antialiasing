# ICAA — Isoline-Coverage Anti-Aliasing

**▶ [Live demo & in-browser benchmark](https://skyeshark.github.io/icaa-antialiasing/)** —
needs WebGPU (Chrome/Edge). Keys `1–0` switch between all nine AA methods, `9` is a
draggable ICAA|FXAA split view, `B` runs the full benchmark on *your* GPU (~3 min),
`D` cycles ICAA's debug views. First visit compiles shaders — give it a few seconds
to a minute; every later load is instant.

A **novel single-frame, purely spatial post-process anti-aliasing** technique
implemented for **Three.js WebGPU** (TSL node), benchmarked head-to-head against a
port of **NVIDIA FXAA 3.11** and every AA method three.js ships. ICAA is not based on
FXAA, SMAA, CMAA2, MSAA, TAA, SSAA, or any jittered-accumulation scheme.

**On novelty, precisely:** the mechanism — phase-staggered isoline crossings fit by
weighted least squares, gated by structure-tensor coherence, resolved to closed-form
box coverage — appears in no prior AA technique we or two independent adversarial
searches could find. The *family* it belongs to — infer a sub-pixel edge from the
aliased image, compute coverage, resynthesize — was founded by Bloomenthal 1983
("Edge Inference with Applications to Antialiasing"), the same ancestor behind the
entire morphological line (MLAA 2009 → SMAA 2012 → CMAA2). ICAA is novel in the same
sense SMAA was: a new machine inside a distinguished lineage. Other relatives worth
citing: Jensen–Anastassiou 1995 (step-edge fitting), Lau 2003 (image-domain
fit-and-reshade), Trujillo-Pino 2013 (partial-area-effect sub-pixel edges), Nasonov
2016 (structure-tensor edge/texture separation).

Measured results (details and caveats below):

1. **Best edge accuracy in the field measured** — +3.6 to +5.6 dB over FXAA 3.11 on
   aliased-edge pixels vs a 4×4 supersampled reference (evaluation only).
2. **Least texture alteration in the field** — ~4× lower alteration RMSE and ~5–6×
   fewer altered texture pixels than FXAA 3.11; identity off-edge by construction.
3. **Temporal stability is mixed, honestly**: ICAA HQ edges out FXAA 3.11 on shimmer
   energy (0.347 vs 0.370) but both presets lose to it on Δ-tracking error, and
   three's SMAA beats everything single-frame temporally (0.113). An earlier version
   of this README claimed a clean temporal win over FXAA 3.11 — that was an artifact
   of a bug in our FXAA port (see "Corrections", below).
4. **Transparency handled in image space** — alpha-blended and alpha-*tested* edges
   are anti-aliased with no alpha-to-coverage, because ICAA runs on the final
   composite.

## Results (laptop RTX 4090, Chrome WebGPU, this repo's benchmark at 1152×768)

Two presets of the same algorithm: **ICAA HQ** (maximum quality) and **ICAA Fast**
(the 3×3 grid needed for the tensor gate doubles as free fit stations). Every AA
method three.js ships is measured alongside (`artifacts/bench-overlay.png` is a
screenshot-ready table of everything below).

| method | edge PSNR ↑ | global PSNR ↑ | tex RMSE ↓ | tex alt % ↓ | Δ-err ↓ | shimmer ↓ | GPU Δms @1080p ↓ |
|---|---|---|---|---|---|---|---|
| No AA | 11.55 | 22.28 | 0 | 0 | 1.883 | 0.591 | 0 |
| FXAA 3.11 (our port, fixed) | 15.73 | 28.70 | 39.8 | 36.0 | **1.645** | 0.370 | **0.015** |
| FXAA (three r178) | 16.08 | 25.45 | 52.3 | 37.6 | 1.645 | 0.331 | 0.115 |
| SMAA (three, as shipped) | 15.75 | 23.74 | 12.9 | 12.2 | 1.558 | **0.113** | 0.02–0.24† |
| SMAA (three, linear-fed) | 19.91 | 23.91 | 21.7 | 12.2 | 1.547 | 0.123 | 0.04–0.36† |
| **ICAA HQ** | **21.33** | 22.65 | **10.8** | 6.7 | 1.700 | 0.347 | 0.11–0.15 |
| **ICAA Fast** | 19.36 | 22.63 | 10.9 | **5.8** | 1.764 | 0.385 | 0.038 |
| TRAA (three r178, temporal) | 14.71 | 30.13 | 37.7 | 43.1 | 1.408‡ | −0.87‡ | 0.12–0.41† |
| SSAA 4-sample (three) | 17.07 | 33.73 | 33.4§ | 42.6§ | 1.102 | 0.484 | 0.04†–1.59 |

† Pass-based methods (SMAA internals, TRAA, SSAA) run extra internal passes; three's
timestamp pool under-counts those (it keys queries per render context), so their cost
is given as a range: timestamp delta (lower bound) to sustained wall-clock delta
(upper bound, CPU-inclusive). SSAA's wall figure (its 4 scene renders) is the real one.
‡ TRAA's below-reference roughness/flicker is the ghosting signature of three's TRAA
(output smoother than ground-truth motion — history not rejected).
§ The "tex" metrics measure *intervention* vs the no-AA image, by design (the question
they answer is "does the filter touch texture that needed no fixing"). SSAA/TRAA/SMAA
legitimately filter the panel; for them read these columns as "how much they change
texture", not "damage". Global PSNR vs the supersampled reference is reported for the
opposite view: it rewards prefiltering 1:1 texture toward the box-filtered ideal
(hence SSAA/TRAA lead it) and confirms ICAA introduces no off-edge damage (≥ No AA).

Notable: three's SMAA node fed the display-referred image (as-shipped wiring) loses
to FXAA on edge accuracy; fed linearized input per its own header comment it reaches
19.9 dB. SMAA is decisively the most temporally stable single-frame method. ICAA HQ
holds the best aliased-edge accuracy and the least texture intervention of everything
measured. SSAA-4 is scored under a color-space handicap on edge PSNR (three's SSAA
accumulates display-encoded values while the reference averages in linear light), so
"ICAA beats SSAA on edges" should NOT be concluded from this table.

**Corrections from independent review.** An adversarial review (GPT-5.6-Sol via
Codex CLI) of an earlier revision found: (1) our FXAA 3.11 port dropped the
`subpixG/subpixH` lines, over-applying the subpixel blur (f instead of 0.75·f²) —
fixed; FXAA's texture alteration halved and its temporal scores improved, which
flipped the temporal comparison (earlier claim retracted above); (2) frame-scoped
node updates (SMAA/TRAA/SSAA internals) executed once per timing batch instead of
per pass — fixed by advancing the node frame id per pass; their costs are now
reported as ranges; (3) the temporal metrics are gameable by a frozen frame (a
static image scores a perfect Δ-err of 0.974 and zero roughness) — they are only
meaningful between methods that actually track content, and are reported with that
caveat; (4) prior art: the inference→coverage→resynthesis framework dates to
Bloomenthal 1983 (see "On novelty" above).

**Performance, honestly stated.** Measuring sub-0.1 ms GPU passes in a browser is
treacherous, and two artifacts had to be found and removed before these numbers were
trustworthy: three's timestamp pool keys queries by render context, so a resolve
after N same-target passes reports only the *last* pass; and per-pass resolves let
the GPU downclock between passes, inflating heavy shaders up to ~3×. The final
protocol (see `measurePerf()`): sustained back-to-back batches, methods interleaved
per round, timestamp minima as deltas over the No-AA blit, verified to scale linearly
with pixel count and reproduced at both 1080p and 16× pixels. FXAA 3.11 and ICAA Fast
are stable across every load regime tested; ICAA HQ and three's shipped FXAA are
clock/occupancy-sensitive (the ranges above — under continuous full-utilization load
they converge onto the same memory-bandwidth ceiling as ICAA Fast). Bottom line:
ICAA Fast costs **~2.5× FXAA 3.11** (0.038 vs 0.015 ms at 1080p on a laptop RTX 4090),
is ~3× cheaper than the FXAA node three.js actually ships, and sits far below 1% of a
60 fps frame budget at 4K — but NVIDIA's FXAA 3.11 itself remains cheaper in raw
microseconds: a method that fits sub-pixel edge geometry does more work per edge
pixel than a directional blur. What ICAA buys for that ~2.5×: +3.6 to +5.6 dB edge
accuracy and ~5–6× fewer altered texture pixels, at FXAA-grade deployability
(single pass, no LUTs, no history, no extra buffers).

- **Edge quality**: ICAA reconstructs near-reference coverage ramps; on shallow (≈1°)
  edges its output is visually indistinguishable from the supersampled reference where
  FXAA still shows stair bumps (`artifacts/strip-shallow.png`).
- **Texture fidelity**: FXAA smears text and dissolves 1-px checkers into gray;
  ICAA leaves them essentially untouched (`artifacts/strip-text.png`). The residual
  ICAA "alteration" is dominated by *genuinely aliased* diagonal texture edges, which an
  ideal AA *should* touch.
- **Temporal stability** (16-frame sub-pixel pan, no history): three metrics are
  reported — excess activity (|Δframe| beyond the reference's), Δ-error
  (|Δframe − Δreference|, i.e. tracking error) and excess roughness (mean |second
  difference| = shimmer/crawl energy). After the FXAA-port fix the comparison is
  honest but mixed: ICAA HQ edges out FXAA 3.11 on shimmer (0.347 vs 0.370), FXAA
  wins Δ-error against both presets, and SMAA beats all of them decisively. All
  three metrics reward stillness to some degree (a frozen frame would score a
  "perfect" Δ-error and zero roughness), so they are comparisons between methods
  that actually track content, not absolute quality scores.
- **Transparents**: the scene contains alpha-blended quads/disks and an alpha-tested
  cutout with interior texture detail. ICAA smooths their silhouettes in image space
  (no A2C) while preserving the interior detail (`artifacts/strip-cutout.png`).
- FXAA 3.11 runs at its *high-quality* settings (subpix 0.75, edgeThreshold 0.125,
  edgeThresholdMin 0.0625, preset 12) — the comparison is deliberately favorable to it.

## How it works

ICAA replaces FXAA's "detect a direction, search for the edge end, blend toward a
neighbor" heuristic with an explicit *estimation → geometry → resynthesis* pipeline:

### 1. Structure-tensor gate (what makes it not blur textures)
A 2×2-quadrant gradient field of the 3×3 luma neighborhood feeds a structure tensor.
Its eigen-decomposition gives edge orientation **and coherence** — how 1-dimensional the
local signal is. Real silhouettes are coherent; checkers, noise, glyph interiors, and
junctions are not, and exit immediately **bit-exact**. A plateau-flatness test (the two
texels beyond ±1 along the normal must match the near plateaus) additionally vetoes
gratings and thin strokes. Everything that is not a clean isolated step edge passes
through *unchanged* — texture preservation is structural, not a tuning accident.

### 2. Isoline reconstruction (what replaces the edge search)
The staircase of an aliased edge encodes the true sub-pixel edge line in its phase.
At 9 stations along the edge tangent (spacing 0.6 px), the shader finds the sub-pixel
crossing of the mid-level luma isoline along the normal. Each crossing is a
contrast-weighted blend of three tap-pair estimates, so it hands over smoothly as taps
cross the mid level; each station's tap grid carries a fractional normal offset
("phase stagger") that decorrelates the per-station quantization sawtooth. A weighted
least-squares line fit u(s) = u₀ + m·s (ridge prior on the slope) yields the edge line.
Six *tracked* wide stations (out to ±8.4 px), continuously weighted by the quality of
the first fit, extend the reach on very shallow edges; a parallel inner-station fit
takes over continuously on curved silhouettes. Every gate in the pipeline is a
saturating smoothstep — there is **no branch, search, or threshold that can pop** as
the image moves sub-pixel, which is where the temporal stability comes from.

### 3. Analytic box coverage (what replaces the blend heuristic)
The fitted line is intersected with the pixel footprint. The exact area of a unit
square on each side of a line is a closed-form piecewise-quadratic function — this is
the coverage an infinite-sample box-filtered renderer would compute for that edge.

### 4. Linear-light resynthesis (why its ramps match the reference)
The pixel is re-rendered as the coverage-weighted mix of the two side colors,
mixed in **linear light** (FXAA mixes display-encoded values, which biases ramps),
plus a small phase-stable tent admixture that damps residual estimator churn. The
result is blended with the original pixel by a confidence score
(coherence × fit residual × step amplitude × plateau flatness), so the filter decays
smoothly to identity wherever its model doesn't hold — corners stay sharp.

## Run it

```bash
npm install
npm run dev          # http://localhost:5199  (Chrome with WebGPU)
```

Startup compiles only the visible pipeline: expect first pixels in ~5–15 s on a warm
shader cache, up to a minute or two on the very first ever load of a machine (Chrome
caches compiled shaders; every later load is seconds). Other modes compile on first
switch (the status line says "compiling…").

Keys: `1–7` switch modes (No AA / FXAA 3.11 / FXAA three / ICAA HQ / ICAA Fast /
split view / 4×4 reference), `B` run the full benchmark (results overlay +
`window.__BENCH` + console `BENCH_JSON`), `A` animate, `D` cycle ICAA debug views
(confidence / coverage / distance / orientation / residual), `,` `.` move the split.

Headless verification (uses system Chrome):

```bash
node tools/run-headless.mjs     # screenshots + crops + full benchmark -> artifacts/
node tools/make-strips.mjs      # zoomed NoAA|FXAA|ICAA|Ref comparison strips
node tools/flicker-map.mjs      # temporal-excess heatmaps + decomposition
node tools/sweep.mjs '[{"name":"x","cohMin":0.5}]'   # parameter sweeps
```

## Using the node in your own Three.js WebGPU app

```js
import { icaa } from './src/ICAANode.js';
import { pass } from 'three/tsl';

const postProcessing = new THREE.PostProcessing( renderer );
postProcessing.outputColorTransform = false;
const scenePass = pass( scene, camera );
// ICAA (like FXAA) expects display-referred sRGB input:
postProcessing.outputNode = icaa( scenePass.getTextureNode().renderOutput() );
// or the cheap preset:
// postProcessing.outputNode = icaa( ..., { preset: 'fast' } );
```

Tunables (uniforms on the node): `contrastAbs`, `contrastRel`, `cohMin`, `strength`,
`widthBase`, `tentMix`, `debug`.

## Benchmark methodology

- **Reference**: same frame rendered at 4× resolution per axis and box-downsampled in
  linear light (16 taps, exact). Used only to *score* methods.
- **Edge PSNR**: PSNR vs reference over pixels where |reference − NoAA| ≥ 12/255
  (i.e. actually-aliased pixels), excluding the texture panel.
- **Texture do-no-harm**: RMSE and %-altered (>2/255) vs the *NoAA* image over a
  384×640 screen-aligned 1:1 texture panel (text at 8–18 px, 1/2/3-px checkers,
  stripes, noise, low-contrast detail, inverse-polarity text, chroma edges).
- **Temporal**: 16-frame diagonal sub-pixel pan (1.0, 0.5) px via fractional
  `camera.setViewOffset`, identical for methods and reference. Three statistics over a
  dilated edge band: excess activity (mean |Δframe| − reference's), Δ-error
  (mean |Δmethod − Δreference|), and excess roughness (mean |second difference| −
  reference's). No method uses any frame history.
- **Performance**: GPU timestamp queries (`trackTimestamp`), 300 iterations of the AA
  pass alone at 1152×768.

## Honest limitations

- NVIDIA FXAA 3.11 itself is still ~2.5× cheaper than ICAA Fast (and up to ~7×
  vs ICAA HQ under unfavorable clock regimes) in raw microseconds; both presets beat
  the FXAA node three.js ships, and both are far below 1% of a 60 fps frame budget at
  4K, but a sub-pixel geometric estimator cannot match a 5-tap-early-exit blur on pure
  arithmetic. See "Performance, honestly stated".
- On the magnitude-only temporal "excess activity" metric FXAA's quasi-static blur
  scores better; ICAA's edges genuinely move with the content (see methodology above).
- Sub-pixel-thin features (< 2 px) are deliberately left untouched (ridge veto) rather
  than smoothed; FXAA softens them, which reads as blur but can look calmer on
  isolated 1-px wires.
- The unrolled WGSL is large; the very first pipeline compile on a machine can take
  tens of seconds to minutes in Chrome (Dawn caches it — every later load is fast).
  The demo lazy-compiles pipelines per mode to keep startup quick.

## License

MIT — see [LICENSE](LICENSE). Do whatever you like with it; a link back is appreciated.
