# Magic Circle WebGL2 fork

This branch builds `@magiccircle/rive-webgl2-advanced`. It starts from
`rive-wasm` master at `06e5d34c` (the `2.54.0` tag plus two commits) and the
`rive-runtime` commit that master pins, `5b2e10d0`. Both repositories carry
the Magic Circle changes as one commit per area on these bases; the runtime
submodule points to the Magic Circle mirror. The previous fork, `2.42.2-mc.8`,
defines the API and behavior this one keeps.

The fork adds only what Magic Garden calls:

- **A WebGL context shared with PixiJS:** `bindContext`, `invalidateGLState`,
  `unbindGLInternalResources`, and `beginOverlayFrame`, which draws over the
  target's existing pixels. `makeRenderer` skips upstream's offscreen-context
  probe unless an offscreen renderer is requested: the probe only chooses
  antialiasing for a canvas that has no context yet, and costs an extra
  context and its program links.
- **Caller-owned textures:** `setTargetTexture` / `clearTargetTexture` render
  into a WebGL texture, and `makeImageFromGLTexture` wraps one as a Rive
  image. A texture target never inkbleeds; it draws with pixel local storage
  where available and with MSAA otherwise (4x by default, configurable via
  `setMsaaSampleCount`).
- **Gold and Rainbow surface materials** on vector paths, selected with the
  renderer's `setSurfaceMaterial`. Each path keeps the mapping it had when
  first drawn, so the material follows animated parts. Raster images draw
  plain. Materials reuse the HSL blend-mode shader feature on WebGL, and each
  path record carries two more uint32x4s for the material's matrix, mode and
  time. `surface_material_shader.mjs` exports the same shader source for the
  game's own renderer.
- **Image decoding:** images decode into a premultiplied `ImageBitmap` before
  their first upload, and the bitmap is closed after upload or deletion. An
  `HTMLImageElement` remains for other contexts and decode fallbacks.
  `decodeImage` calls back only once the browser has decoded the pixels, or
  with `null` on failure.
- **A lean renderer:** ubershaders only. Rive draws with pixel local storage
  where the context exposes `WEBGL_shader_pixel_local_storage` (Chrome turns
  it on by default from M158), and in depth-stencil (MSAA) mode elsewhere.
  Intel GPUs older than Gen 9 on ANGLE's Direct3D 11 backend also draw with
  MSAA: their drivers advertise coherent pixel local storage, but the GPU
  process dies within seconds of the first frames.
  Depth-stencil programs leave clip rects, modulated images, HSL blend modes
  (and so materials) and angular gradients out unless a draw requests them,
  and images draw as cached image quads, sharing the image-mesh programs.
- **Pipeline warm-ups:** `linkDrawPrograms()` starts linking every program
  the warm-ups draw, in the background with `KHR_parallel_shader_compile`.
  `drawPipelineWarmup()` draws the next warm-up into the target, alone in its
  own frame, and returns how many are left. Each warm-up is one paint the art
  uses (opaque, translucent, screen blend, gradient or image mesh), plain or
  Gold, under a clip rect, plus clip paths and a clip reset, a fill large
  enough to draw its interior as triangles, a clockwise fill, and Gold and
  translucent strokes, which depth-stencil frames now draw with their own
  program (see below). On Safari a program's first draw in each GPU state
  builds a pipeline, so drawing these before the art builds them all. A warm-up whose programs are still linking
  draws nothing and stays next. The runtime supports this with
  `RenderContext::flush(resources, PendingPrograms)`, and the blit-as-draw
  program that overlay frames use links in the background like the others.
  Upstream's own `tryStartAsyncUbershaderCreation` queues every permutation
  and is left unused. The game's `pipelineWarmup.webgl.test.ts` checks
  shipped art against the warm-ups.

Upstream defaults stay as upstream ships them: deferred decoding and inkbleed
(with its new shrinkbleed inset) are off unless a caller asks.

### Added in 2.54.0-mc.2

- **`setLayerAccumulatorEnabled(enabled)`** on the module sets
  `StateMachineInstance::sm_layerAccumulatorEnabled` for state machine
  instances made from then on. Upstream's layer accumulator (#15302) has each
  new instance track every property two of its layers key. That makes an
  avatar instance about 1.5x to 6x slower to create (more for the first one
  per file, which also scans the machine) and buys Magic Garden's art no
  advance time. Off draws identical pixels. On by default, as upstream ships
  it; the game turns it off.
- **One depth-stencil stroke program.** Upstream draws depth-stencil strokes
  with their own `DS_POLAR_STROKE` program, so plain and Gold strokes would
  each link one. Strokes keep the material (HSL) feature in their
  ubershader, so both share one program: one link fewer before the loading
  animation where every link blocks. Plain strokes run the material code
  with no material, one path-record fetch per vertex and a branch per
  fragment.

### Added in 2.54.0-mc.3

- **Standard `GL_LESS` depth ordering on GL.** Upstream switched depth-stencil
  (MSAA) rendering to reversed depth (`GL_GREATER` with `glClearDepthf(0)`). On
  Adreno 6xx native GLES drivers (such as Adreno 618/619 under Android
  WebView), `GL_GREATER` paired with end-of-pass
  `glInvalidateFramebuffer(DEPTH, STENCIL)` leaves stale LRZ across bin row
  wraps when `align32(width) % 160 != 0`, culling vertical strips in bin column
  0 on Frame 2+. GL now tests with `GL_LESS` against `glClearDepthf(1)` and
  packs normalized depth as `-(depth + 0.5) * 2^-23` in `(-1, 0)`, keeping all
  2^23 D24 payloads bit-exact and keeping GMEM invalidation enabled.
- **Pre-Gen 9 Intel MSAA fallback** (carried from `2.42.2-mc.9`, described
  above under *A lean renderer*).

### Added in 2.54.0-mc.4

- **Constant-width shifts/masks in `draw_depthstencil_path.glsl`.** Intel Gen 7
  and Gen 7.5 D3D11 drivers (Ivy Bridge `0x0152`, Haswell `0x0412` / `0x0A16` /
  `0x0416`, `igd10iumd64.dll`) miscompile FXC's dynamic-width `ubfe` emitted for
  `vertexIdxNoFlags & ((1 << patchStrideLog2) - 1)` paired with the
  self-aliasing `isFillMidpointVertex` `movc` chain, corrupting both midpoint
  vertex positions and `colorWriteDisabled` (`v_paint = 0`) on MSAA fills.
  Replacing the dynamic stride/lane shifts and masks with compile-time constant
  shifts/masks (`DS_OUTER_CUBIC_STRIDE_LOG2`, `DS_MIDPOINT_FAN_STRIDE_LOG2`,
  `DS_AA_STROKE_STRIDE_LOG2`, `DS_STROKE_STRIDE_LOG2`) and an explicit
  `if (isOuterCubicPatch)` branch eliminates dynamic `ubfe` and restores MSAA
  fills on Gen 7 / 7.5 Intel hardware.

### Added in 2.54.0-mc.5

- **Restore `isStroke()` decode in `draw_depthstencil_path.glsl`.** The
  `2.54.0-mc.4` refactor also replaced `DS_POLAR_STROKE`'s dynamic
  `patchStrideLog2`/`lanesPerSpokeLog2` decode with a chain of `isAAPolarStroke`
  ternaries. On Intel Gen 7/7.5 D3D11 drivers, that ternary chain miscompiled
  `patchIdx` into the `>> 6` AA-stroke stride instead of `>> 5`, indexing fill
  patches as strokes and stretching them into 45-degree bands. Keeping
  upstream's stroke decode under `#if defined(@DS_POLAR_STROKE) ||
  defined(@DS_HAIRLINE_STROKE)` while keeping the constant-width
  `if (isOuterCubicPatch)` fill decode gives Gen 7/7.5 clean fills and clean
  strokes.

### Added in 2.54.0-mc.6

- **Sample a blitted copy of the tessellation texture on Intel D3D11.** On
  Intel D3D11 (reproduced in telemetry on Tiger Lake
  `0x9A49`/`0x9A60`/`0x9A68`/`0x9A78`, and reported on Iris Xe `0xA7A0`),
  vector paths can streak diagonally or go missing under both PLS and heavy
  MSAA draws, apparently because the vertex shader reads zeroed or stale
  `RGBA32UI` texels right after the tessellation pass renders them. When the
  renderer string names Intel and `Direct3D11`, `RenderContextGLImpl` renders
  tessellation into `m_tessellateRenderTexture` and blits the active
  `desc.tessDataHeight` rows into `m_tessVertexTexture`, so the texture vertex
  shaders sample is never drawn into.
- **Reuse `setTargetTexture()`'s Emscripten `GL.textures` slot in place.**
  Alternating cohort atlas sheets call `setTargetTexture()` on every active
  frame, and sheet resizes call `clearTargetTexture()` then
  `setTargetTexture()`. Keeping the renderer's slot reserved until `delete()`
  and swapping the texture in place keeps `GL.textures` from growing without
  bound.
- **Configurable MSAA sample count via `setMsaaSampleCount(count)`.** Without
  pixel local storage or atomics, frames default to 4 samples; `<= 1` selects
  single-sample depth-stencil (when targeting a texture or a depth+stencil
  canvas), and larger counts round up to one both `GL_RGBA8` and
  `GL_DEPTH24_STENCIL8` support (clamped to `GL_MAX_SAMPLES`), else down to
  the largest. With PLS or atomics, it returns `0` and changes nothing.
  Changing the resolved count resets `drawPipelineWarmup()`, and
  `TextureRenderTargetGL` reallocates its MSAA renderbuffers on the next frame.
  Nested cached-artboard canvas passes (both immediate and deferred) share one
  `canvasFrameDescriptor()` helper, follow the resolved sample count, and skip
  inkbleed while a texture target is active.

### Added in 2.54.0-mc.7

- **WebGL2 command-buffer batching across the WASM→JS boundary.**
  Single-threaded standalone WebGL2 builds route hot scalar `void` GLES3 calls
  (plus `glInvalidateFramebuffer`, `glDrawBuffers`, `glProvokingVertexANGLE`,
  and the `WEBGL_shader_pixel_local_storage` draw/clear/attachment calls)
  through `-Wl,--wrap=` from a single declarative table (`wasm/src/gl_cmd_ops.def`)
  into a 128 KiB buffer in WASM linear memory (`wasm/src/gl_cmd_buffer.cpp`).
  `wasm/js/gl_cmd_buffer_lib.js` generates the JS replay switch from the same
  table at link time, wraps every remaining Emscripten `libwebgl` / `libwebgl2`
  / `libhtml5_webgl` function with an inline drain preamble so unbatched GL
  calls flush queued commands in a single WASM→JS crossing, and patches
  `GL.makeContextCurrent` and `GL.deleteContext` to drain before switching or
  tearing down contexts while mirroring the active handle into WASM memory (so
  `emscripten_webgl_get_current_context` runs with zero crossings). The three
  non-batched GL-touching `EM_JS` functions keep C++ flush barriers, and
  `ScopedGLContextMakeCurrent` / `beginScreenFrame` / `makeWebGL2Renderer`
  flush before returning to JS so PixiJS never observes queued GL state.
  `verify_fallback_abi.py` explicitly classifies every WASM import of both SIMD
  and fallback binaries so no unguarded GL import can slip past the barrier.
  Steady-state WASM→JS crossings per renderer cycle drop from ~5,650–22,200/frame
  down to ~8–13/frame on the measured vector, image, and multi-pet scenes (up to
  the 128 KiB staging buffer limit; frames that exceed 32,768 queued words emit
  one additional flush per chunk), eliminating >99.8% of per-import wrapper
  overhead such as Discord's Activity shim while keeping single-context
  zero-copy rendering on all platforms.

## Build

Initialize the source tree, then build only the package Magic Circle ships:

```sh
git submodule update --init --recursive
cd wasm
./build_all_wasm.sh -r webgl2
```

`get_emcc.sh` installs the pinned Emscripten `4.0.23` toolchain when needed,
and `build_wasm.sh` downloads the pinned Premake `5.0.0-beta7` executable.
On Nix systems whose shell exports host compiler variables, use:

```sh
env -u CC -u CXX -u AR -u LD \
  nix shell nixpkgs#python3 nixpkgs#gnumake nixpkgs#nodejs \
  -c bash ./build_all_wasm.sh -r webgl2
```

The output is staged in `js/npm/webgl2_advanced`.

The WebGL2 target builds both SIMD and scalar fallback binaries, and
`verify_fallback_abi.py` checks that they share one JavaScript loader. Like
mc.8, the WebGL2 flavors build the Luau scripting VM only: upstream's `-w`
(wasm script modules) is left out.

## Validate the publishable artifact

From the repository root, run:

```sh
npm --prefix js run test:webgl2-package
```

The test packs the package, installs that tarball into a temporary project and
drives WebGL2 in headless Chrome, with both WASM variants behind the same JS
loader. It covers the APIs above. Chrome runs on SwiftShader through ANGLE
with Vulkan disabled, and the test stands in for
`KHR_parallel_shader_compile`, which that configuration lacks. Set
`CHROME_BIN` if Chrome is not on PATH.

## Publish

Push the runtime mirror commit first and the parent `rive-wasm` commit second.
Publish the package by hand with `npm publish --tag mc`. Don't use
`js/package.json`'s release scripts: they bump the version themselves.
