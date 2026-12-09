// Packs js/npm/webgl2_advanced, installs the tarball into a temporary project,
// and drives each binary through the package's shared JavaScript loader in
// headless Chrome on real WebGL2, so a file missing from the package or a
// regression in an API Magic Garden calls fails the check. RIVE_TEST_WASM picks
// one binary.
import { spawn } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findChrome, parseShaderMacros } from "./webgl2_test_support.mjs";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = resolve(scriptDirectory, "../..");
const packageDirectory = join(repositoryRoot, "js/npm/webgl2_advanced");
const shaderMacros = parseShaderMacros(await readFile(join(repositoryRoot,
  "wasm/build/webgl2_advanced/bin/release/include/generated/shaders/glsl.glsl.exports.h"), "utf8"));
const resultMarker = "RIVE_PACKAGE_TEST_RESULT";
const wasmFilenames = process.env.RIVE_TEST_WASM
  ? [process.env.RIVE_TEST_WASM]
  : ["rive.wasm", "rive_fallback.wasm"];

const mimeTypes = new Map([
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".wasm", "application/wasm"],
]);

/** Runs a child process and returns its captured output. */
function run(command, args, options = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      ...options,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", rejectPromise);
    child.on("close", (status) => {
      resolvePromise({ status, stdout, stderr });
    });
  });
}

/** Serves the temporary packed-package fixture over HTTP. */
async function startServer(rootDirectory) {
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://localhost");
      if (url.pathname === "/next-frame") {
        // Yield real time to the driver even when Chrome advances virtual time.
        setTimeout(() => response.writeHead(204).end(), 16);
        return;
      }
      if (url.pathname === "/keepalive") {
        // Holds --dump-dom's virtual-time idle detector open while V8 compiles
        // WASM off the main thread; aborted as soon as instantiation settles so
        // later setTimeout() checks are not paused.
        response.writeHead(200, { "Content-Type": "text/plain" });
        response.flushHeaders();
        const timer = setTimeout(() => response.end(), 15000);
        timer.unref();
        request.on("close", () => {
          clearTimeout(timer);
          response.end();
        });
        return;
      }
      const relativePath = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
      const path = resolve(rootDirectory, relativePath);
      if (path !== rootDirectory && !path.startsWith(`${rootDirectory}/`)) {
        response.writeHead(403).end();
        return;
      }
      const contents = await readFile(path);
      response.writeHead(200, {
        "Content-Type": mimeTypes.get(extname(path)) ?? "application/octet-stream",
      });
      response.end(contents);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("The package test HTTP server did not bind a TCP port.");
  }
  return {
    close: () => new Promise((resolvePromise) => server.close(resolvePromise)),
    url: `http://127.0.0.1:${address.port}`,
  };
}

/** Exercises the binary named by ?wasm= through the shared JavaScript loader. */
const testPage = String.raw`<!doctype html>
<html>
  <body>
    <pre id="result">pending</pre>
    <script type="module">
      import { pathFixture } from "/webgl2_test_support.mjs";
      const result = document.querySelector("#result");
      const browserMessages = [];
      for (const method of ["error", "warn"]) {
        const original = console[method];
        console[method] = (...values) => {
          browserMessages.push(values.map(String).join(" "));
          original.apply(console, values);
        };
      }
      function finish(payload) {
        result.textContent = ${JSON.stringify(resultMarker)} + JSON.stringify(payload);
      }

      // Holds --dump-dom's virtual-time idle detector open while off-thread
      // work (WASM compilation, image decode, PNG encode) settles, without
      // keeping a fetch open across setTimeout() or rAF checks.
      async function holdWhile(promise) {
        const ac = new AbortController();
        fetch("/keepalive", { signal: ac.signal }).catch(() => {});
        try {
          return await promise;
        } finally {
          ac.abort();
        }
      }

      function assert(condition, message) {
        if (!condition) throw new Error(message);
      }

      function makeTexture(gl, width, height) {
        const texture = gl.createTexture();
        assert(texture, "Unable to create a WebGL texture.");
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, width, height);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.bindTexture(gl.TEXTURE_2D, null);
        return texture;
      }

      function readTexturePixels(gl, texture, width, height) {
        const framebuffer = gl.createFramebuffer();
        assert(framebuffer, "Unable to create a readback framebuffer.");
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        gl.framebufferTexture2D(
          gl.FRAMEBUFFER,
          gl.COLOR_ATTACHMENT0,
          gl.TEXTURE_2D,
          texture,
          0,
        );
        assert(
          gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE,
          "The external texture framebuffer is incomplete.",
        );
        const pixels = new Uint8Array(width * height * 4);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.deleteFramebuffer(framebuffer);
        return pixels;
      }

      function countOpaquePixels(pixels) {
        let opaquePixels = 0;
        for (let index = 3; index < pixels.length; index += 4) {
          if (pixels[index] !== 0) opaquePixels++;
        }
        return opaquePixels;
      }

      function countDifferentPixels(left, right) {
        assert(left.length === right.length, "Pixel buffers have different sizes.");
        let differentPixels = 0;
        for (let index = 0; index < left.length; index += 4) {
          if (
            Math.abs(left[index] - right[index]) > 2 ||
            Math.abs(left[index + 1] - right[index + 1]) > 2 ||
            Math.abs(left[index + 2] - right[index + 2]) > 2 ||
            Math.abs(left[index + 3] - right[index + 3]) > 2
          ) {
            differentPixels++;
          }
        }
        return differentPixels;
      }

      // decodeImage() answers only once the browser has decoded pixels, keeps
      // the ImageBitmap on the runtime's image entry until upload or deletion
      // closes it, and revokes every Blob URL it creates.
      async function testDecode(rive, png) {
        const originalCreateImageBitmap = globalThis.createImageBitmap;
        const originalCreateObjectURL = URL.createObjectURL;
        const originalRevokeObjectURL = URL.revokeObjectURL;
        const imageUrls = [];
        const revokedUrls = new Set();
        URL.createObjectURL = function(blob) {
          const url = originalCreateObjectURL.call(URL, blob);
          imageUrls.push(url);
          return url;
        };
        URL.revokeObjectURL = function(url) {
          revokedUrls.add(url);
          originalRevokeObjectURL.call(URL, url);
        };
        try {
          const gate = Promise.withResolvers();
          globalThis.createImageBitmap = async (...args) => {
            await gate.promise;
            return originalCreateImageBitmap(...args);
          };
          let callbackRan = false;
          const delayedImage = new Promise((resolve) => rive.decodeImage(png, (image) => {
            callbackRan = true;
            resolve(image);
          }));
          await new Promise((resolve) => setTimeout(resolve, 20));
          assert(!callbackRan, "decodeImage completed before bitmap decoding.");
          gate.resolve();
          (await delayedImage).unref();

          for (const mode of ["bitmap", "unavailable", "rejected"]) {
            globalThis.createImageBitmap = mode === "bitmap"
              ? originalCreateImageBitmap
              : mode === "unavailable"
                ? undefined
                : () => Promise.reject(new Error("Test bitmap decode failure"));
            const previous = new Set(rive.images.values());
            const decoded = await new Promise((resolve) => rive.decodeImage(png, resolve));
            assert(decoded, "decodeImage failed: " + mode);
            const added = Array.from(rive.images.values()).filter((image) => !previous.has(image));
            assert(added.length === 1, "Expected one new runtime image: " + mode);
            const bitmap = added[0].bitmap;
            assert(mode === "bitmap" ? bitmap?.width === 32 : !bitmap,
              "Unexpected pending bitmap: " + mode);
            decoded.unref();
            assert(!Array.from(rive.images.values()).includes(added[0]),
              "Deleted image retained its runtime entry.");
            assert(!bitmap || bitmap.width === 0, "Deleting an unused image leaked its bitmap.");
          }
          globalThis.createImageBitmap = originalCreateImageBitmap;
          const imageCount = rive.images.size;
          const invalidImage = await new Promise((resolve) =>
            rive.decodeImage(new Uint8Array([0, 1, 2, 3]), resolve),
          );
          assert(invalidImage === null, "Invalid image decode did not report failure.");
          assert(rive.images.size === imageCount, "Invalid image leaked its native decode ref.");
          assert(imageUrls.length > 0 && imageUrls.every((url) => revokedUrls.has(url)),
            "Image decode leaked a Blob URL.");
        } finally {
          globalThis.createImageBitmap = originalCreateImageBitmap;
          URL.createObjectURL = originalCreateObjectURL;
          URL.revokeObjectURL = originalRevokeObjectURL;
        }
      }

      // Draws synthetic fixtures (see pathFixture) into texture targets as the
      // game draws atlas slots: under a clip rect, one plain flush() per frame.
      async function testDrawing(rive, png) {
        const macros = ${JSON.stringify(shaderMacros)};
        const hasDefine = (source, name) => source.includes("#define " + macros[name] + " true\n");
        const report = { passed: [], browserParallelCompile: false, pipelineWarmups: {} };
        // dump-dom's virtual clock can withhold rAF on an idle page. Keep a
        // timer watchdog so frame-paced checks also complete in CI.
        const nextFrame = async () => {
          await fetch("/next-frame");
          return new Promise((resolve) => {
            const frame = requestAnimationFrame(() => {
              clearTimeout(timer); resolve();
            });
            const timer = setTimeout(() => {
              cancelAnimationFrame(frame); resolve();
            }, 25);
          });
        };
        const files = [];
        const boards = [];
        const targets = [];
        async function boardFor(options) {
          const file = await rive.load(pathFixture(options));
          assert(file, "Synthetic fixture failed to load.");
          // In-band images decode after import; make them drawable first.
          await Promise.all(Array.from(rive.images?.values() ?? [], (image) => image.decodePromise));
          const board = file.defaultArtboard();
          assert(board, "Synthetic fixture has no artboard.");
          board.advance(0);
          files.push(file); boards.push(board);
          return board;
        }
        const normal = await boardFor();
        // Artboard stencil clips otherwise prevent merging on hosts without clip planes.
        const batchPaths = await boardFor({ clip: false });
        const screen = await boardFor({ screen: true });
        const mesh = await boardFor({ meshPNG: png });
        const imageQuad = await boardFor({ imagePNG: png });
        const halfImageQuad = await boardFor({ imagePNG: png, opacity: 0.5 });
        const halfPaintedQuad = await boardFor({ imagePNG: png, pathReference: true, opacity: 0.5 });
        const decodedBitmaps = Array.from(rive.images.values(), (image) => image.bitmap).filter(Boolean);
        const mixed = (renderer) => {
          screen.draw(renderer);
          renderer.save(); renderer.align(rive.Fit.fill, rive.Alignment.center,
            { minX: 80, minY: 0, maxX: 336, maxY: 256 }, normal.bounds);
          normal.draw(renderer); renderer.restore();
          mesh.draw(renderer);
        };
        const mixedMaterials = (renderer) => {
          batchPaths.draw(renderer);
          renderer.save();
          const offset = new rive.Mat2D();
          offset.tx = 80;
          renderer.transform(offset); offset.delete();
          renderer.setSurfaceMaterial(1, 0, 0, 256, 256, -1);
          batchPaths.draw(renderer);
          renderer.restore();
        };

        // Headless SwiftShader may not expose KHR_parallel_shader_compile, so a
        // parallel target stands in for it where needed. Either way its links
        // report incomplete until completeLinks(), as slow background links
        // would. A synchronous target hides the extension.
        function makeTarget({ parallel }) {
          const canvas = document.createElement("canvas");
          canvas.width = canvas.height = 256;
          const gl = canvas.getContext("webgl2", {
            alpha: true, depth: true, stencil: true, antialias: true,
            premultipliedAlpha: true, preserveDrawingBuffer: true,
          });
          assert(gl, "Drawing test has no WebGL2 context.");
          const parallelCompile = gl.getExtension("KHR_parallel_shader_compile");
          report.browserParallelCompile ||= !!parallelCompile;
          const COMPLETION_STATUS_KHR = 0x91b1;
          let linksComplete = false;
          const sources = new Map();
          const attached = new Map();
          const linked = new Map();
          const usedPrograms = [];
          const blitRects = [];
          const rbAllocs = [];
          let activeProgram = null;
          function wrap(name, fn) {
            const original = gl[name].bind(gl);
            gl[name] = (...args) => fn(original, ...args);
          }
          // Chrome 158+ exposes pixel local storage on SwiftShader by default;
          // hide it here so this contract test exercises the depth-stencil
          // (MSAA) ubershaders, opt-in material programs, and stencil clips.
          wrap("getExtension", (original, name) => name === "WEBGL_shader_pixel_local_storage"
            ? null : name !== "KHR_parallel_shader_compile"
            ? original(name) : parallel ? parallelCompile ?? { COMPLETION_STATUS_KHR } : null);
          wrap("getProgramParameter", (original, program, name) => name !== COMPLETION_STATUS_KHR
            ? original(program, name) : linksComplete && (!parallelCompile || original(program, name)));
          wrap("shaderSource", (original, shader, source) => {
            sources.set(shader, source); return original(shader, source);
          });
          wrap("attachShader", (original, program, shader) => {
            attached.set(program, [...attached.get(program) ?? [], shader]);
            return original(program, shader);
          });
          wrap("linkProgram", (original, program) => {
            linked.set(program, attached.get(program).map((shader) => sources.get(shader)).join("\n"));
            return original(program);
          });
          wrap("useProgram", (original, program) => {
            activeProgram = linked.get(program); return original(program);
          });
          for (const name of ["drawArrays", "drawElements", "drawArraysInstanced", "drawElementsInstanced"]) {
            wrap(name, (original, ...args) => {
              if (activeProgram) usedPrograms.push(activeProgram);
              return original(...args);
            });
          }
          wrap("blitFramebuffer", (original, ...args) => {
            blitRects.push(args.slice(0, 4)); return original(...args);
          });
          wrap("renderbufferStorageMultisample", (original, target, samples, format, width, height) => {
            rbAllocs.push({ samples, format, width, height });
            return original(target, samples, format, width, height);
          });
          // Single-sample storage records 0 samples.
          wrap("renderbufferStorage", (original, target, format, width, height) => {
            rbAllocs.push({ samples: 0, format, width, height });
            return original(target, format, width, height);
          });
          const renderer = rive.makeRenderer(canvas);
          assert(renderer, "Drawing test renderer creation failed.");
          assert(linked.size === 2, "Expected only the color ramp and tessellation programs at creation.");
          const target = makeTexture(gl, 256, 256);
          renderer.setTargetTexture(target, 256, 256);
          const handle = {
            renderer, gl, target, usedPrograms, blitRects, rbAllocs,
            get links() { return linked.size; },
            completeLinks() { linksComplete = true; },
            seed() {
              renderer.bindContext(); renderer.unbindGLInternalResources();
              const fb = gl.createFramebuffer();
              gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
              gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0);
              gl.disable(gl.SCISSOR_TEST); gl.colorMask(true, true, true, true);
              gl.clearColor(0.1, 0.4, 0.7, 1); gl.clear(gl.COLOR_BUFFER_BIT);
              gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.deleteFramebuffer(fb);
            },
            pixels(texture = target) {
              renderer.bindContext(); renderer.unbindGLInternalResources();
              assert(gl.getError() === gl.NO_ERROR, "Rive left a WebGL error.");
              return readTexturePixels(gl, texture, 256, 256);
            },
            // Draws under one clip rect, as the game draws an atlas slot: the
            // whole target, or a box the scene is fit into.
            draw(scene, { material = 0, timeSeconds = -1, overlay = false, box = null, clipRect = true } = {}) {
              renderer.bindContext(); renderer.invalidateGLState();
              overlay ? renderer.beginOverlayFrame() : renderer.clear();
              renderer.setSurfaceMaterial(material, 0, 0, 256, 256, timeSeconds);
              renderer.save();
              if (box) {
                renderer.saveClipRect(...box);
                renderer.align(rive.Fit.fill, rive.Alignment.center,
                  { minX: box[0], minY: box[1], maxX: box[2], maxY: box[3] }, scene.bounds);
              } else if (clipRect) renderer.saveClipRect(0, 0, 256, 256);
              typeof scene === "function" ? scene(renderer) : scene.draw(renderer);
              if (box || clipRect) renderer.restoreClipRect();
              renderer.restore();
              usedPrograms.length = 0; renderer.flush();
            },
            drawPipelineWarmup() {
              renderer.bindContext(); renderer.invalidateGLState();
              return renderer.drawPipelineWarmup();
            },
            destroy() {
              renderer.delete(); gl.deleteTexture(target);
              gl.getExtension("WEBGL_lose_context")?.loseContext();
            },
          };
          targets.push(handle);
          return handle;
        }

        // linkDrawPrograms() only starts links. drawPipelineWarmup() then draws
        // one linked warm-up per call and skips, untouched, one still linking;
        // without KHR_parallel_shader_compile every link is already done.
        // A skipped call returns every warm-up (kPipelineWarmups in
        // wasm/src/bindings_webgl2.cpp), so the first, still-linking call
        // gives the count each target must then draw one by one.
        let pipelineWarmupCount = null;
        let probe = null;
        for (const parallel of [true, false]) {
          const warm = makeTarget({ parallel });
          warm.seed();
          const seeded = warm.pixels();
          const creationLinks = warm.links;
          warm.renderer.bindContext(); warm.renderer.linkDrawPrograms();
          const prelinks = warm.links;
          assert(prelinks > creationLinks, "linkDrawPrograms() linked no draw programs.");
          assert(countDifferentPixels(seeded, warm.pixels()) === 0, "linkDrawPrograms() changed the target.");
          let remaining = pipelineWarmupCount;
          let frames = 0;
          let pendingCalls = 0;
          while (remaining !== 0) {
            assert(++frames <= 180, "Warm-ups did not finish within 180 animation frames.");
            await nextFrame();
            // Parallel links finish after two frames.
            if (frames > 2) warm.completeLinks();
            warm.seed();
            const left = warm.drawPipelineWarmup();
            const changedPixels = countDifferentPixels(seeded, warm.pixels());
            if (remaining === null) {
              assert(Number.isInteger(left) && left > 0, "drawPipelineWarmup() returned " + left + ".");
              pipelineWarmupCount = remaining = left;
            }
            if (left === remaining) {
              assert(parallel, "A warm-up waited without KHR_parallel_shader_compile.");
              assert(changedPixels === 0, "A pending warm-up changed the target.");
              ++pendingCalls;
            } else {
              assert(!parallel || frames > 2, "A warm-up drew while its programs were linking.");
              assert(left === remaining - 1,
                "drawPipelineWarmup() returned " + left + " after " + remaining + ".");
              assert(changedPixels > 0, "Warm-up " + (pipelineWarmupCount - remaining) + " drew nothing.");
            }
            remaining = left;
          }
          for (let call = 0; call < 2; call++) {
            warm.seed();
            assert(warm.drawPipelineWarmup() === 0, "A finished warm-up sequence did not return 0.");
            assert(countDifferentPixels(seeded, warm.pixels()) === 0, "A finished warm-up sequence drew.");
          }
          assert(warm.links === prelinks, "A warm-up linked a program linkDrawPrograms() had not.");
          report.pipelineWarmups[parallel ? "parallel" : "synchronous"] =
            { count: pipelineWarmupCount, prelinkedPrograms: prelinks - creationLinks, frames, pendingCalls };
          if (!probe) probe = warm;
        }
        report.passed.push("draw-pipeline warm-ups");

        // The warm-ups cover the programs these draws need.
        const warmedLinks = probe.links;
        const hasMaterial = (source) => hasDefine(source, "ENABLE_HSL_BLEND_MODES");
        const usedPaths = () => probe.usedPrograms.filter((source) => hasDefine(source, "DRAW_PATH"));
        probe.draw(mixed);
        probe.draw(mixed, { material: 1 });
        probe.draw(normal);
        const plainPixels = probe.pixels();
        assert(usedPaths().length > 0 && !usedPaths().some(hasMaterial), "A plain path used the material program.");
        const [goldPixels, rainbowPixels] = [1, 2].map((material) => {
          probe.draw(normal, { material });
          const pixels = probe.pixels();
          assert(usedPaths().some(hasMaterial) && countDifferentPixels(plainPixels, pixels) > 0,
            "Material " + material + " did not draw its path with the material program.");
          return pixels;
        });
        assert(countDifferentPixels(goldPixels, rainbowPixels) > 0, "Gold and Rainbow drew the same pixels.");
        // Gold's sweep crosses the surface in the first 1.5 s of each 3 s
        // cycle. A negative time draws the static Gold of baked thumbnails,
        // even in the same phase. Rainbow ignores time.
        let swept = false;
        for (let timeSeconds = 0; timeSeconds < 1.5; timeSeconds += 0.25) {
          probe.draw(normal, { material: 1, timeSeconds });
          swept ||= countDifferentPixels(goldPixels, probe.pixels()) > 0;
          probe.draw(normal, { material: 1, timeSeconds: timeSeconds - 3 });
          assert(countDifferentPixels(goldPixels, probe.pixels()) === 0,
            "Gold changed at negative time " + (timeSeconds - 3) + ".");
        }
        assert(swept, "Gold's sweep never crossed the path.");

        // Depth-stencil drawImage draws an image mesh over only its bounds.
        // Materials skip raster images, so these match their plain pixels.
        probe.draw(imageQuad);
        const quadPixels = probe.pixels();
        assert(countOpaquePixels(quadPixels) > 0, "The image quad drew nothing.");
        for (const material of [0, 1, 2]) {
          for (const board of [imageQuad, mesh]) {
            probe.draw(board, { material });
            assert(countDifferentPixels(quadPixels, probe.pixels()) === 0,
              "An image drew differently from the plain image quad under material " + material + ".");
          }
        }
        probe.draw(halfImageQuad);
        const halfPixels = probe.pixels();
        probe.draw(halfPaintedQuad);
        assert(countOpaquePixels(halfPixels) > 0 && countDifferentPixels(quadPixels, halfPixels) > 0 &&
          countDifferentPixels(halfPixels, probe.pixels()) === 0,
          "A translucent image quad differs from its path reference.");
        // beginOverlayFrame() keeps the previous frame and draws over it, so two
        // frames match one frame that draws both, and only the box updates.
        probe.draw((renderer) => {
          renderer.saveClipRect(0, 0, 256, 256);
          normal.draw(renderer); renderer.restoreClipRect();
          renderer.saveClipRect(0, 0, 64, 64);
          renderer.align(rive.Fit.fill, rive.Alignment.center,
            { minX: 0, minY: 0, maxX: 64, maxY: 64 }, imageQuad.bounds);
          imageQuad.draw(renderer); renderer.restoreClipRect();
        }, { clipRect: false });
        const compositePixels = probe.pixels();
        probe.draw(normal);
        probe.blitRects.length = 0;
        probe.draw(imageQuad, { overlay: true, box: [0, 0, 64, 64] });
        assert(countDifferentPixels(compositePixels, probe.pixels()) === 0,
          "An overlay frame did not draw over the previous frame.");
        assert(probe.blitRects.length > 0 &&
          probe.blitRects.every(([x0, y0, x1, y1]) => x1 - x0 <= 64 && y1 - y0 <= 64),
          "An overlay image quad updated beyond its clip: " + JSON.stringify(probe.blitRects));
        assert(decodedBitmaps.length > 0 && decodedBitmaps.every((bitmap) => bitmap.width === 0) &&
          Array.from(rive.images.values()).every((image) => !image.bitmap),
          "Uploading an image did not close its decoded bitmap.");
        report.passed.push("plain image meshes, image opacity, overlay frames, and bitmap upload");
        assert(probe.links === warmedLinks, "Drawing after the warm-ups linked another program.");
        report.passed.push("warm-ups cover plain, Gold, Rainbow, screen, image, and overlay draws");

        // A clip rect without clip planes is a stencil clip, which splits
        // batches, so this draws without one.
        probe.draw(mixedMaterials, { clipRect: false });
        // Compatible plain/material paths share a batch whose features are ORed.
        assert(usedPaths().length > 0 && usedPaths().every(hasMaterial),
          "Compatible plain and material paths did not share the material program.");
        probe.blitRects.length = 0;
        probe.draw(normal);
        assert(!usedPaths().some(hasMaterial) && countDifferentPixels(plainPixels, probe.pixels()) === 0,
          "A plain path retained the material program.");
        assert(!probe.blitRects.some(([x0, , x1]) => x1 - x0 === 2048),
          "Non-Intel renderer performed a tessellation copy blit: " + JSON.stringify(probe.blitRects));
        report.passed.push("opt-in material programs and mixed-path batching");

        // setMsaaSampleCount() on the depth-stencil fallback path.
        {
          const gl = probe.gl;
          const maxSamples = gl.getParameter(gl.MAX_SAMPLES);
          const colorSamples = Array.from(gl.getInternalformatParameter(gl.RENDERBUFFER, gl.RGBA8, gl.SAMPLES));
          const dsSamples = new Set(gl.getInternalformatParameter(gl.RENDERBUFFER, gl.DEPTH24_STENCIL8, gl.SAMPLES));
          const common = colorSamples.filter((s) => s > 1 && s <= maxSamples && dsSamples.has(s)).sort((a, b) => a - b);
          assert(common.length > 0, "WebGL2 context reported no shared MSAA sample counts.");
          const resolveExpected = (req) => req <= 1 ? 1 : (common.find((s) => s >= req) ?? common[common.length - 1]);
          const allocated = (samples, format) => probe.rbAllocs.some((a) =>
            a.samples === samples && a.format === format && a.width === 256 && a.height === 256);
          const allocatedSamples = (samples) =>
            allocated(samples, gl.RGBA8) && allocated(samples, gl.DEPTH24_STENCIL8);
          assert(allocatedSamples(4), "The default MSAA target is not 4x: " + JSON.stringify(probe.rbAllocs));
          // Re-selecting the current count must not reset drawPipelineWarmup().
          assert(probe.renderer.setMsaaSampleCount(4) === resolveExpected(4),
            "setMsaaSampleCount(4) returned an unexpected count.");
          if (resolveExpected(4) === 4) {
            assert(probe.drawPipelineWarmup() === 0,
              "Unchanged setMsaaSampleCount(4) reset drawPipelineWarmup().");
          }
          for (const requested of [2, 99, 0, 1]) {
            const actual = probe.renderer.setMsaaSampleCount(requested);
            assert(actual === resolveExpected(requested),
              "setMsaaSampleCount(" + requested + ") returned " + actual +
              ", expected " + resolveExpected(requested) + ".");
          }
          probe.rbAllocs.length = 0;
          probe.seed();
          probe.draw(normal);
          assert(allocated(0, gl.DEPTH24_STENCIL8) && probe.rbAllocs.every((a) => a.samples === 0),
            "1x did not switch to single-sample depth-stencil: " + JSON.stringify(probe.rbAllocs));
          // The path's edges fall on pixel boundaries, so 1x matches 4x.
          assert(countDifferentPixels(plainPixels, probe.pixels()) === 0, "The 1x frame differs from 4x.");
          probe.rbAllocs.length = 0;
          const restored = probe.renderer.setMsaaSampleCount(4);
          assert(restored === resolveExpected(4),
            "setMsaaSampleCount(4) returned " + restored + ", expected " + resolveExpected(4) + ".");
          probe.draw(imageQuad, { overlay: true, box: [0, 0, 64, 64] });
          assert(countDifferentPixels(compositePixels, probe.pixels()) === 0,
            "The first " + restored + "x overlay frame did not preserve the 1x frame.");
          assert(allocatedSamples(restored),
            "Returning to " + restored + "x did not reallocate: " + JSON.stringify(probe.rbAllocs));
          // Changing the resolved count must reset drawPipelineWarmup().
          assert(probe.drawPipelineWarmup() === pipelineWarmupCount - 1,
            "Changing MSAA sample count did not reset drawPipelineWarmup().");
          report.passed.push("configurable MSAA sample count");
        }

        // A same-size swap keeps the native render target and the GL slot, so
        // it must re-attach the new texture under the same id.
        const swapped = makeTexture(probe.gl, 256, 256);
        probe.draw(normal);
        probe.renderer.setTargetTexture(swapped, 256, 256);
        probe.draw(imageQuad);
        assert(countDifferentPixels(quadPixels, probe.pixels(swapped)) === 0 &&
          countDifferentPixels(plainPixels, probe.pixels()) === 0,
          "Drawing did not follow a swapped target texture.");
        probe.renderer.setTargetTexture(probe.target, 256, 256);
        probe.gl.deleteTexture(swapped);
        report.passed.push("swapped target textures");

        // Context loss must not clobber m_fallbackMsaaSampleCount to 1, and
        // coherent pixel local storage makes setMsaaSampleCount() a no-op.
        {
          const lostCanvas = document.createElement("canvas");
          lostCanvas.width = lostCanvas.height = 4;
          const lostGl = lostCanvas.getContext("webgl2");
          const origExt = lostGl.getExtension.bind(lostGl);
          lostGl.getExtension = (name) => name === "WEBGL_shader_pixel_local_storage" ? null : origExt(name);
          const lostRenderer = rive.makeRenderer(lostCanvas);
          origExt("WEBGL_lose_context")?.loseContext();
          assert(lostGl.isContextLost(), "WEBGL_lose_context did not lose the context.");
          assert(lostRenderer.setMsaaSampleCount(2) === 4,
            "setMsaaSampleCount(2) changed sample count on a lost context.");
          lostRenderer.delete();
        }
        {
          const canvas = document.createElement("canvas");
          const gl = canvas.getContext("webgl2");
          const pls = gl.getExtension("WEBGL_shader_pixel_local_storage");
          // Rive accepts only the draft extension's 5-argument version.
          report.coherentPixelLocalStorage = !!pls?.isCoherent() &&
            pls.framebufferTexturePixelLocalStorageWEBGL.length === 5;
          if (report.coherentPixelLocalStorage) {
            const renderer = rive.makeRenderer(canvas);
            assert(renderer.setMsaaSampleCount(2) === 0,
              "setMsaaSampleCount() did not return 0 with pixel local storage.");
            renderer.delete();
            report.passed.push("setMsaaSampleCount no-op under coherent PLS");
          }
          gl.getExtension("WEBGL_lose_context")?.loseContext();
        }

        // File images keep textures from their last draw context, so release
        // the fixtures before deleting the contexts.
        for (const board of boards) board.delete();
        for (const file of files) file.unref();
        for (const target of targets) target.destroy();
        return { report, plainPixels };
      }

      // Fresh Emscripten module so GL.stringCache doesn't reuse SwiftShader's
      // UNMASKED_RENDERER_WEBGL string. Verifies the Intel D3D11 tessellation
      // blit-to-SRV path, matching the default renderer's pixels, under
      // depth-stencil and, when the browser exposes it, coherent PLS.
      async function testIntelD3D11TessellationBlit(createRive, locateFile, plainPixels, testPls) {
        const intelRive = await holdWhile(createRive({ locateFile }));
        const file = await intelRive.load(pathFixture());
        assert(file, "Intel blit fixture failed to load.");
        const board = file.defaultArtboard();
        board.advance(0);
        const run = (hidePls) => {
          const canvas = document.createElement("canvas");
          canvas.width = canvas.height = 256;
          const gl = canvas.getContext("webgl2", {
            alpha: true, depth: true, stencil: true, antialias: false,
            premultipliedAlpha: true, preserveDrawingBuffer: true,
          });
          assert(gl, "Intel blit test has no WebGL2 context.");
          const origExt = gl.getExtension.bind(gl);
          const origParam = gl.getParameter.bind(gl);
          const origBlit = gl.blitFramebuffer.bind(gl);
          const blits = [];
          gl.getExtension = (name) => {
            if (hidePls && name === "WEBGL_shader_pixel_local_storage") return null;
            if (name === "WEBGL_debug_renderer_info") {
              return origExt(name) ?? { UNMASKED_VENDOR_WEBGL: 0x9245, UNMASKED_RENDERER_WEBGL: 0x9246 };
            }
            return origExt(name);
          };
          gl.getParameter = (pname) => pname === 0x9246
            ? "ANGLE (Intel, Intel(R) UHD Graphics (0x00009A78) Direct3D11 vs_5_0 ps_5_0, D3D11)"
            : origParam(pname);
          gl.blitFramebuffer = (...args) => {
            const destination = gl.getFramebufferAttachmentParameter(gl.DRAW_FRAMEBUFFER,
              gl.COLOR_ATTACHMENT0, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME);
            blits.push(Object.assign(args, { destination }));
            return origBlit(...args);
          };
          const renderer = intelRive.makeRenderer(canvas);
          const target = makeTexture(gl, 256, 256);
          renderer.setTargetTexture(target, 256, 256);
          for (let frame = 0; frame < 2; frame++) {
            blits.length = 0;
            renderer.bindContext();
            renderer.invalidateGLState();
            renderer.clear();
            renderer.save();
            renderer.saveClipRect(0, 0, 256, 256);
            board.draw(renderer);
            renderer.restoreClipRect();
            renderer.restore();
            renderer.flush();
            // What path draws sampled: flush() never rebinds
            // TESS_VERTEX_TEXTURE_IDX (6) after the tessellation pass.
            const activeTexture = gl.getParameter(gl.ACTIVE_TEXTURE);
            gl.activeTexture(gl.TEXTURE0 + 6);
            const sampledTessTexture = gl.getParameter(gl.TEXTURE_BINDING_2D);
            gl.activeTexture(activeTexture);
            renderer.unbindGLInternalResources();
            assert(gl.getError() === gl.NO_ERROR,
              "Intel D3D11 tessellation blit left a WebGL error (hidePls=" + hidePls + ", frame=" + frame + ").");
            const tessBlits = blits.filter(([sx0, sy0, sx1, sy1, dx0, dy0, dx1, dy1, mask, filter]) =>
              sx0 === 0 && sy0 === 0 && sx1 === 2048 && sy1 > 0 &&
              dx0 === 0 && dy0 === 0 && dx1 === 2048 && dy1 === sy1 &&
              mask === gl.COLOR_BUFFER_BIT && filter === gl.NEAREST);
            assert(tessBlits.length === 1,
              "Expected 1 Intel D3D11 tessellation blit on frame " + frame +
              " (hidePls=" + hidePls + "), saw " + JSON.stringify(blits));
            // Only MSAA resolves into the target; pixel local storage draws in place.
            assert(blits.some((blit) => blit.destination === target) === hidePls,
              "Intel D3D11 blit frame " + frame + " drew in the wrong mode (hidePls=" + hidePls + ").");
            assert(sampledTessTexture && sampledTessTexture === tessBlits[0].destination,
              "Path draws did not sample the tessellation copy on frame " + frame +
              " (hidePls=" + hidePls + ").");
            // The fixture's edges fall on pixel boundaries, so PLS matches 4x.
            assert(countDifferentPixels(plainPixels, readTexturePixels(gl, target, 256, 256)) === 0,
              "Intel D3D11 blit frame " + frame + " (hidePls=" + hidePls + ") differed from default renderer.");
          }
          renderer.delete();
          gl.deleteTexture(target);
          origExt("WEBGL_lose_context")?.loseContext();
        };
        run(true);
        if (testPls) run(false);
        board.delete();
        file.unref();
        intelRive.cleanup?.();
      }

      // A texture-backed image owns its texture, setTargetTexture() reuses one
      // Emscripten GL.textures slot across swaps and clearTargetTexture(), and
      // teardown drops external texture references so they can be collected.
      async function testTextureTeardown(rive) {
        const textures = (() => {
          const canvas = document.createElement("canvas");
          canvas.width = canvas.height = 4;
          const renderer = rive.makeRenderer(canvas);
          const gl = canvas.getContext("webgl2");
          const cleared = makeTexture(gl, 4, 4);
          const replaced = makeTexture(gl, 4, 4);
          const target = makeTexture(gl, 4, 4);
          const source = makeTexture(gl, 2, 2);
          const intProps = () => Object.fromEntries(
            Object.entries(renderer).filter(([, value]) => Number.isInteger(value))
          );
          const before = intProps();
          renderer.setTargetTexture(cleared, 4, 4);
          const changedKeys = Object.keys(intProps()).filter((key) => renderer[key] !== before[key]);
          assert(changedKeys.length === 1 && renderer[changedKeys[0]] > 0,
            "Could not identify setTargetTexture() GL slot property: " + JSON.stringify(changedKeys));
          const slotKey = changedKeys[0];
          const slotId = renderer[slotKey];
          renderer.clearTargetTexture();
          renderer.setTargetTexture(replaced, 4, 4);
          assert(renderer[slotKey] === slotId,
            "setTargetTexture() after clearTargetTexture() allocated a new GL slot: " +
            slotId + " -> " + renderer[slotKey]);
          renderer.setTargetTexture(target, 4, 4);
          assert(renderer[slotKey] === slotId,
            "Repeated setTargetTexture() allocated a new GL slot: " +
            slotId + " -> " + renderer[slotKey]);
          renderer.clear();
          renderer.flush();
          const image = renderer.makeImageFromGLTexture(source, 2, 2);
          assert(image, "makeImageFromGLTexture() returned no image.");
          image.unref();
          assert(!gl.isTexture(source), "Releasing a texture-backed image kept its texture.");
          renderer.delete();
          return [cleared, replaced, target, source].map((texture) => new WeakRef(texture));
        })();
        await new Promise((resolve) => setTimeout(resolve, 0));
        gc();
        assert(textures.every((texture) => !texture.deref()), "Renderer teardown retained an external texture.");
      }

      // Verifies that batched GL commands execute in strict order across
      // multi-clip vector draws, image/mesh draws, target-texture swaps, raw
      // Pixi-style gl.* interleaving, mid-frame overflow, and alternating
      // WebGL2 contexts while keeping WASM->JS import crossings minimal and
      // leaving the command buffer empty after every WebGL2Renderer call.
      async function testCommandBuffer(cmdRive, wasmCounter, plainPixels, png, hasCoherentPls) {
        const loadBoard = async (options) => {
          const file = await cmdRive.load(pathFixture(options));
          await holdWhile(
            Promise.all(Array.from(cmdRive.images?.values() ?? [], (img) => img.decodePromise))
          );
          const board = file.defaultArtboard();
          board.advance(0);
          return { file, board };
        };
        const vectorFixture = await loadBoard();
        const imageFixture = await loadBoard({ imagePNG: png });
        const meshFixture = await loadBoard({ meshPNG: png });
        let imageFixturesReleased = false;
        const releaseImageFixtures = () => {
          if (imageFixturesReleased) return;
          imageFixturesReleased = true;
          imageFixture.board.delete();
          imageFixture.file.unref();
          meshFixture.board.delete();
          meshFixture.file.unref();
        };

        const countExactByteDiffs = (a, b) => {
          let diffs = 0;
          for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diffs++;
          return diffs;
        };

        const seedTexture = (gl, tex, r, g, b, a) => {
          const fb = gl.createFramebuffer();
          gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
          gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
          gl.disable(gl.SCISSOR_TEST);
          gl.colorMask(true, true, true, true);
          gl.clearColor(r, g, b, a);
          gl.clear(gl.COLOR_BUFFER_BIT);
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          gl.deleteFramebuffer(fb);
          return readTexturePixels(gl, tex, 256, 256);
        };

        // Rule 2 check: wrap every WebGL2Renderer.prototype method so any
        // method that returns to JS with queued GL commands fails immediately.
        const proto = cmdRive.WebGL2Renderer.prototype;
        const savedProto = [];
        for (const key of Object.getOwnPropertyNames(proto)) {
          if (key === "constructor") continue;
          const desc = Object.getOwnPropertyDescriptor(proto, key);
          if (!desc || typeof desc.value !== "function" || !desc.writable) continue;
          const orig = desc.value;
          savedProto.push([key, orig]);
          proto[key] = function (...args) {
            const ret = orig.apply(this, args);
            const pending = cmdRive._glCommandBufferPendingWords();
            assert(pending === 0,
              "WebGL2Renderer." + key + "() returned to JS with " + pending + " queued GL command words.");
            return ret;
          };
        }

        const makeTargetCtx = (hidePls) => {
          const canvas = document.createElement("canvas");
          canvas.width = canvas.height = 256;
          const gl = canvas.getContext("webgl2", {
            alpha: true, antialias: false, depth: true, stencil: true,
          });
          const origGetExt = gl.getExtension.bind(gl);
          if (hidePls) {
            gl.getExtension = (name) =>
              name === "WEBGL_shader_pixel_local_storage" ? null : origGetExt(name);
          }
          const renderer = cmdRive.makeRenderer(canvas);
          assert(cmdRive._glCommandBufferPendingWords() === 0,
            "makeRenderer() returned with queued GL command words.");
          const target = makeTexture(gl, 256, 256);
          const swapTarget = makeTexture(gl, 256, 256);
          renderer.setTargetTexture(target, 256, 256);
          return { gl, origGetExt, renderer, target, swapTarget };
        };

        const disposeCtx = (ctx) => {
          ctx.renderer.delete();
          ctx.gl.deleteTexture(ctx.target);
          ctx.gl.deleteTexture(ctx.swapTarget);
          ctx.origGetExt("WEBGL_lose_context")?.loseContext();
        };

        const drawScene = (ctx, scene, countCopies, { clipSize = 256, matrix = null, swapTo = null } = {}) => {
          ctx.renderer.bindContext();
          if (swapTo) ctx.renderer.setTargetTexture(swapTo, 256, 256);
          ctx.renderer.invalidateGLState();
          ctx.renderer.clear();
          for (let k = 0; k < countCopies; k++) {
            ctx.renderer.save();
            ctx.renderer.saveClipRect(0, 0, clipSize, clipSize);
            if (matrix) ctx.renderer.transform(matrix);
            scene.draw(ctx.renderer);
            ctx.renderer.restoreClipRect();
            ctx.renderer.restore();
          }
          ctx.renderer.flush();
          ctx.renderer.unbindGLInternalResources();
          assert(ctx.gl.getError() === ctx.gl.NO_ERROR, "Command buffer left a WebGL error.");
        };

        const assertBatched = (label, crossings, maxTotal = 16) => {
          assert(crossings.flushes >= 1,
            "Expected rive_gl_flush_cmd_buf in " + label + ": " + JSON.stringify(crossings.counts));
          assert(crossings.total <= maxTotal,
            "Expected <= " + maxTotal + " steady-state " + label + " crossings, got " +
            crossings.total + ": " + JSON.stringify(crossings.counts));
        };

        const assertExactPixels = (ctx, expected, message, texture = ctx.target) => assert(
          countExactByteDiffs(expected, readTexturePixels(ctx.gl, texture, 256, 256)) === 0,
          message);

        try {
          // 1. Two independent WebGL2 contexts alternating draws verify JS
          //    context switching flushes queued commands onto the right context.
          const ctxA = makeTargetCtx(false);
          const ctxB = makeTargetCtx(false);
          drawScene(ctxA, vectorFixture.board, 25);
          drawScene(ctxB, vectorFixture.board, 1);

          // 2. Steady-state crossings must stay constant as draw count grows
          //    from 1 -> 25 clipped artboard draws, and stay small under image,
          //    mesh, and target-texture swaps.
          const modeLabel = hasCoherentPls ? "PLS" : "default (MSAA)";
          const oneDraw = wasmCounter.measure(() => drawScene(ctxA, vectorFixture.board, 1));
          const manyDraws = wasmCounter.measure(() => drawScene(ctxA, vectorFixture.board, 25));
          assertBatched(modeLabel + " (1 draw)", oneDraw);
          assertBatched(modeLabel + " (25 draws)", manyDraws);
          assert(manyDraws.total === oneDraw.total,
            modeLabel + " crossings scaled with draw count: 1 draw=" + oneDraw.total +
            " vs 25 draws=" + manyDraws.total + " (" + JSON.stringify(manyDraws.counts) + ")");

          // Warm image and mesh textures, programs, and instance buffers at the
          // measured draw count (10 copies), then seed both textures with distinct
          // colors so each swap proves the intended target changed while the
          // other remained untouched.
          drawScene(ctxA, imageFixture.board, 10, { swapTo: ctxA.swapTarget });
          drawScene(ctxA, meshFixture.board, 10, { swapTo: ctxA.target });
          const seedTargetA = seedTexture(ctxA.gl, ctxA.target, 0.1, 0.2, 0.3, 1);
          const seedSwapA = seedTexture(ctxA.gl, ctxA.swapTarget, 0.3, 0.1, 0.2, 1);
          const imageAndSwap = wasmCounter.measure(() => {
            drawScene(ctxA, imageFixture.board, 10, { swapTo: ctxA.swapTarget });
          });
          assertBatched(modeLabel + " (10 image draws + target swap)", imageAndSwap);
          const batchedImagePixels = readTexturePixels(ctxA.gl, ctxA.swapTarget, 256, 256);
          assert(countOpaquePixels(batchedImagePixels) > 0,
            modeLabel + " image swap draw produced no visible fixture coverage.");
          assert(countExactByteDiffs(seedSwapA, batchedImagePixels) > 0,
            modeLabel + " image swap draw did not update swapTarget.");
          assert(countExactByteDiffs(seedTargetA, readTexturePixels(ctxA.gl, ctxA.target, 256, 256)) === 0,
            modeLabel + " image swap draw modified the unselected target texture.");
          seedTexture(ctxA.gl, ctxA.swapTarget, 0.3, 0.1, 0.2, 1);
          cmdRive._setGLCommandBufferImmediateFlush(true);
          try {
            drawScene(ctxA, imageFixture.board, 10, { swapTo: ctxA.swapTarget });
          } finally {
            cmdRive._setGLCommandBufferImmediateFlush(false);
          }
          assert(countExactByteDiffs(batchedImagePixels, readTexturePixels(ctxA.gl, ctxA.swapTarget, 256, 256)) === 0,
            modeLabel + " batched image draw differed from immediate-flush parity.");

          const seedSwapBeforeMesh = seedTexture(ctxA.gl, ctxA.swapTarget, 0.2, 0.4, 0.1, 1);
          const meshAndSwap = wasmCounter.measure(() => {
            drawScene(ctxA, meshFixture.board, 10, { swapTo: ctxA.target });
          });
          assertBatched(modeLabel + " (10 mesh draws + target swap)", meshAndSwap);
          const batchedMeshPixels = readTexturePixels(ctxA.gl, ctxA.target, 256, 256);
          assert(countOpaquePixels(batchedMeshPixels) > 0,
            modeLabel + " mesh swap draw produced no visible fixture coverage.");
          assert(countExactByteDiffs(seedTargetA, batchedMeshPixels) > 0,
            modeLabel + " mesh swap draw did not update target.");
          assert(countExactByteDiffs(seedSwapBeforeMesh, readTexturePixels(ctxA.gl, ctxA.swapTarget, 256, 256)) === 0,
            modeLabel + " mesh swap draw modified the unselected swapTarget texture.");
          seedTexture(ctxA.gl, ctxA.target, 0.1, 0.2, 0.3, 1);
          cmdRive._setGLCommandBufferImmediateFlush(true);
          try {
            drawScene(ctxA, meshFixture.board, 10, { swapTo: ctxA.target });
          } finally {
            cmdRive._setGLCommandBufferImmediateFlush(false);
          }
          assert(countExactByteDiffs(batchedMeshPixels, readTexturePixels(ctxA.gl, ctxA.target, 256, 256)) === 0,
            modeLabel + " batched mesh draw differed from immediate-flush parity.");

          // 3. Interleaved dual-context parity, synchronous reentrant WebGL hook
          //    during replay, and PixiJS-style raw gl.* calls directly after
          //    flush() and clearTargetTexture(). Capture an immediate-flush
          //    reference in this GL mode so exact byte checks measure batching
          //    without confounding PLS vs MSAA resolve rounding.
          cmdRive._setGLCommandBufferImmediateFlush(true);
          try {
            drawScene(ctxA, vectorFixture.board, 1);
          } finally {
            cmdRive._setGLCommandBufferImmediateFlush(false);
          }
          const modeVectorRef = readTexturePixels(ctxA.gl, ctxA.target, 256, 256);
          assert(countDifferentPixels(plainPixels, modeVectorRef) === 0,
            modeLabel + " immediate-flush vector frame diverged from MSAA baseline.");

          drawScene(ctxA, vectorFixture.board, 1);
          drawScene(ctxB, vectorFixture.board, 1);
          assertExactPixels(ctxA, modeVectorRef, "Context A pixels differed after dual-context command buffer flush.");
          assertExactPixels(ctxB, modeVectorRef, "Context B pixels differed after dual-context command buffer flush.");

          // Synchronous reentrant WebGL hook during replay: seed both ctxA and
          // ctxB with distinct colors first, then while ctxA is mid-replay,
          // gl.enable() reenters Rive on ctxB (queuing/draining commands)
          // WITHOUT rebinding ctxA afterward. Both targets must update to
          // exact expected pixels.
          assert(countExactByteDiffs(modeVectorRef, seedTexture(ctxA.gl, ctxA.target, 0, 1, 0.5, 1)) > 0,
            "Failed to seed Context A with distinguishable pixels before reentry test.");
          assert(countExactByteDiffs(modeVectorRef, seedTexture(ctxB.gl, ctxB.target, 1, 0, 0.5, 1)) > 0,
            "Failed to seed Context B with distinguishable pixels before reentry test.");
          let reentered = false;
          const origEnableA = ctxA.gl.enable.bind(ctxA.gl);
          ctxA.gl.enable = (cap) => {
            if (!reentered) {
              reentered = true;
              ctxB.renderer.bindContext();
              ctxB.renderer.invalidateGLState();
              ctxB.renderer.clear();
              vectorFixture.board.draw(ctxB.renderer);
              ctxB.renderer.flush();
              ctxB.renderer.unbindGLInternalResources();
              // Deliberately leave ctxB current (no ctxA.renderer.bindContext())
              // to prove replay restores ctxA before continuing its batch.
            }
            return origEnableA(cap);
          };
          try {
            drawScene(ctxA, vectorFixture.board, 1);
          } finally {
            ctxA.gl.enable = origEnableA;
          }
          assert(reentered, "Reentrant WebGL hook test never triggered during replay.");
          assertExactPixels(ctxA, modeVectorRef, "Context A pixels corrupted by reentrant WebGL hook during replay.");
          assertExactPixels(ctxB, modeVectorRef, "Context B pixels did not update during reentrant WebGL hook replay.");

          // Raw gl.* interleaving right after flush() (before unbindGLInternalResources)
          // and after clearTargetTexture(): verify no buffered Rive commands leak onto Pixi state.
          ctxA.renderer.bindContext();
          ctxA.renderer.invalidateGLState();
          ctxA.renderer.clear();
          vectorFixture.board.draw(ctxA.renderer);
          ctxA.renderer.flush();
          const rawFb = ctxA.gl.createFramebuffer();
          ctxA.gl.bindFramebuffer(ctxA.gl.FRAMEBUFFER, rawFb);
          ctxA.gl.framebufferTexture2D(
            ctxA.gl.FRAMEBUFFER, ctxA.gl.COLOR_ATTACHMENT0, ctxA.gl.TEXTURE_2D, ctxA.swapTarget, 0);
          ctxA.gl.disable(ctxA.gl.SCISSOR_TEST);
          ctxA.gl.colorMask(true, true, true, true);
          ctxA.gl.clearColor(0.2, 0.6, 0.8, 1);
          ctxA.gl.clear(ctxA.gl.COLOR_BUFFER_BIT);
          ctxA.gl.bindFramebuffer(ctxA.gl.FRAMEBUFFER, null);
          ctxA.gl.deleteFramebuffer(rawFb);
          ctxA.renderer.clearTargetTexture();
          assert(ctxA.gl.getError() === ctxA.gl.NO_ERROR, "Raw gl.* interleaving left a WebGL error.");
          const interleavedPx = readTexturePixels(ctxA.gl, ctxA.swapTarget, 256, 256);
          assert(interleavedPx[0] === 51 && interleavedPx[1] === 153 && interleavedPx[2] === 204 && interleavedPx[3] === 255,
            "Raw gl.* clear after flush() was corrupted by queued Rive state: " + Array.from(interleavedPx.slice(0, 4)));

          // Release image/mesh fixtures while ctxA (which owns their uploaded GL
          // textures) is still alive so WebGL2RenderImage::release() frees them.
          releaseImageFixtures();
          disposeCtx(ctxA);
          disposeCtx(ctxB);

          // 4. Exercise MSAA mode (PLS hidden): verify constant crossings,
          //    mid-frame overflow (>32,768 words) across distinct 16x16 tiles so
          //    any dropped batch leaves visible missing tiles, and byte-exact
          //    parity against immediate-flush mode.
          const ctxMsaa = makeTargetCtx(true);
          drawScene(ctxMsaa, vectorFixture.board, 25);
          const msaaOne = wasmCounter.measure(() => drawScene(ctxMsaa, vectorFixture.board, 1));
          const msaaMany = wasmCounter.measure(() => drawScene(ctxMsaa, vectorFixture.board, 25));
          assertBatched("MSAA (1 draw)", msaaOne);
          assertBatched("MSAA (25 draws)", msaaMany);
          assert(msaaMany.total === msaaOne.total,
            "MSAA crossings scaled with draw count: 1 draw=" + msaaOne.total +
            " vs 25 draws=" + msaaMany.total + " (" + JSON.stringify(msaaMany.counts) + ")");

          const drawTiledOverflow = () => {
            const tileMat = new cmdRive.Mat2D();
            tileMat.xx = tileMat.yy = 16 / 256;
            ctxMsaa.renderer.bindContext();
            ctxMsaa.renderer.invalidateGLState();
            ctxMsaa.renderer.clear();
            // 1024 clipped draws across 256 distinct 16x16 tiles (>32,768 words):
            // each tile sits at a unique clip/transform so consecutive draws cannot
            // coalesce and any dropped overflow chunk leaves visible missing tiles.
            for (let k = 0; k < 1024; k++) {
              const tile = k % 256;
              const pass = Math.floor(k / 256);
              const tx = (tile % 16) * 16;
              const ty = Math.floor(tile / 16) * 16;
              tileMat.tx = tx + pass;
              tileMat.ty = ty + pass;
              ctxMsaa.renderer.save();
              ctxMsaa.renderer.saveClipRect(tx + pass, ty + pass, tx + 16, ty + 16);
              ctxMsaa.renderer.transform(tileMat);
              vectorFixture.board.draw(ctxMsaa.renderer);
              ctxMsaa.renderer.restoreClipRect();
              ctxMsaa.renderer.restore();
            }
            ctxMsaa.renderer.flush();
            ctxMsaa.renderer.unbindGLInternalResources();
            tileMat.delete();
            assert(ctxMsaa.gl.getError() === ctxMsaa.gl.NO_ERROR,
              "MSAA tiled overflow left a WebGL error.");
          };
          const overflow = wasmCounter.measure(drawTiledOverflow);
          assert(overflow.flushes > msaaMany.flushes,
            "Expected mid-frame buffer overflow to trigger extra flushes: overflow=" +
            overflow.flushes + " vs normal=" + msaaMany.flushes);
          const overflowBatchedPixels = readTexturePixels(ctxMsaa.gl, ctxMsaa.target, 256, 256);
          assert(countOpaquePixels(overflowBatchedPixels) > 0, "Tiled overflow drew nothing.");
          cmdRive._setGLCommandBufferImmediateFlush(true);
          try {
            drawTiledOverflow();
          } finally {
            cmdRive._setGLCommandBufferImmediateFlush(false);
          }
          const overflowUnbatchedPixels = readTexturePixels(ctxMsaa.gl, ctxMsaa.target, 256, 256);
          assert(countExactByteDiffs(overflowBatchedPixels, overflowUnbatchedPixels) === 0,
            "MSAA tiled overflow frame pixels differed from immediate-flush reference.");

          drawScene(ctxMsaa, vectorFixture.board, 1);
          assertExactPixels(ctxMsaa, plainPixels, "MSAA command buffer pixels differed from baseline.");
          disposeCtx(ctxMsaa);

          return {
            modeLabel,
            oneDrawCalls: oneDraw.total,
            manyDrawsCalls: manyDraws.total,
            imageAndSwapCalls: imageAndSwap.total,
            meshAndSwapCalls: meshAndSwap.total,
            msaaOneDrawCalls: msaaOne.total,
            msaaManyDrawsCalls: msaaMany.total,
            flushCalls: msaaMany.flushes,
            overflowFlushes: overflow.flushes,
          };
        } finally {
          for (const [key, orig] of savedProto) {
            proto[key] = orig;
          }
          cmdRive._setGLCommandBufferImmediateFlush(false);
          vectorFixture.board.delete();
          vectorFixture.file.unref();
          releaseImageFixtures();
        }
      }

      async function main() {
        const packageRoot = "/node_modules/@magiccircle/rive-webgl2-advanced/";
        const { surfaceMaterialShaderSource } = await import(packageRoot + "surface_material_shader.mjs");
        assert(["apply_gold_material", "apply_rainbow_material"].every((name) =>
          surfaceMaterialShaderSource.includes(name)), "The packaged material shader lacks Gold or Rainbow.");
        const { default: createRive } = await import(packageRoot + "webgl2_advanced.mjs");
        const locateFile = () => packageRoot + new URLSearchParams(location.search).get("wasm");
        const counts = Object.create(null);
        const wasmCounter = {
          enabled: false,
          // Runs the callback and reports the WASM->JS import calls it made.
          measure(run) {
            for (const k of Object.keys(counts)) delete counts[k];
            this.enabled = true;
            try { run(); } finally { this.enabled = false; }
            const snapshot = { ...counts };
            return {
              counts: snapshot,
              total: Object.values(snapshot).reduce((a, b) => a + b, 0),
              flushes: snapshot.rive_gl_flush_cmd_buf ?? 0,
            };
          },
        };
        const rive = await createRive({
          locateFile,
          instantiateWasm(imports, successCallback) {
            const wrapped = {};
            for (const [modName, modObj] of Object.entries(imports || {})) {
              const copy = {};
              for (const [key, val] of Object.entries(modObj)) {
                copy[key] = typeof val === "function"
                  ? function (...args) {
                      if (wasmCounter.enabled) counts[key] = (counts[key] || 0) + 1;
                      return val.apply(this, args);
                    }
                  : val;
              }
              wrapped[modName] = copy;
            }
            holdWhile(WebAssembly.instantiateStreaming(fetch(locateFile()), wrapped))
              .then(({ instance, module }) => successCallback(instance, module))
              .catch((error) => finish({ ok: false, error: String(error?.stack ?? error), browserMessages }));
            return {};
          },
        });
        const sourceCanvas = new OffscreenCanvas(32, 32);
        const sourceContext = sourceCanvas.getContext("2d");
        sourceContext.fillStyle = "#e0308080";
        sourceContext.fillRect(0, 0, 32, 32);
        const png = new Uint8Array(await holdWhile((await holdWhile(sourceCanvas.convertToBlob())).arrayBuffer()));
        await testDecode(rive, png);
        const { report, plainPixels } = await testDrawing(rive, png);
        await testTextureTeardown(rive);
        const cmdBufStats = await testCommandBuffer(
          rive, wasmCounter, plainPixels, png, report.coherentPixelLocalStorage
        );
        report.commandBuffer = cmdBufStats;
        rive.cleanup?.();
        await testIntelD3D11TessellationBlit(
          createRive, locateFile, plainPixels, report.coherentPixelLocalStorage
        );
        report.passed.unshift("image decoding");
        report.passed.push(
          "texture-backed images and teardown",
          report.coherentPixelLocalStorage
            ? "Intel D3D11 tessellation blit (MSAA + PLS)"
            : "Intel D3D11 tessellation blit (MSAA only)",
          "GL command buffer batching and dual-context ordering",
        );
        finish({ ok: true, ...report });
      }

      addEventListener("error", (event) =>
        finish({ ok: false, error: event.message, browserMessages }),
      );
      addEventListener("unhandledrejection", (event) =>
        finish({
          ok: false,
          error: String(event.reason?.stack ?? event.reason),
          browserMessages,
        }),
      );
      main().catch((error) =>
        finish({
          ok: false,
          error: String(error?.stack ?? error),
          browserMessages,
        }),
      );
    </script>
  </body>
</html>`;

/** Installs the packed artifact so omitted package files fail the check. */
async function installPackage(directory) {
  const packResult = await run(
    "npm",
    ["pack", packageDirectory, "--json", "--pack-destination", directory],
    { cwd: repositoryRoot },
  );
  if (packResult.status !== 0) {
    throw new Error(`npm pack failed:\n${packResult.stderr}`);
  }
  const packMetadata = JSON.parse(packResult.stdout);
  const tarballPath = join(directory, packMetadata[0].filename);
  await stat(tarballPath);
  await writeFile(
    join(directory, "package.json"),
    JSON.stringify({ private: true, type: "module" }),
  );
  const installResult = await run(
    "npm",
    [
      "install",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--no-package-lock",
      tarballPath,
    ],
    { cwd: directory },
  );
  if (installResult.status !== 0) {
    throw new Error(`Installing the packed artifact failed:\n${installResult.stderr}`);
  }
  await copyFile(join(scriptDirectory, "webgl2_test_support.mjs"), join(directory, "webgl2_test_support.mjs"));
  await writeFile(join(directory, "index.html"), testPage);
}

/** Loads the test page for one binary and returns its result. */
async function runPage(browser, serverUrl, wasmFilename) {
  const browserResult = await run(browser, [
    "--headless=new",
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--enable-webgl",
    "--enable-unsafe-swiftshader",
    "--ignore-gpu-blocklist",
    // Without --use-gl=angle, headless Chrome 155 on Linux loses every WebGL
    // context shortly after load, even on SwiftShader.
    "--use-gl=angle",
    "--use-angle=swiftshader",
    // A failed Vulkan compositor surface restarts the GPU process, losing
    // every WebGL context the page created before it.
    "--disable-features=Vulkan",
    // The teardown check collects garbage to prove textures were released.
    "--js-flags=--expose-gc",
    "--virtual-time-budget=30000",
    "--dump-dom",
    `${serverUrl}/?wasm=${encodeURIComponent(wasmFilename)}`,
  ]);
  const markerIndex = browserResult.stdout.indexOf('<pre id="result">' + resultMarker);
  const resultMarkerOffset = '<pre id="result">'.length;
  if (browserResult.status !== 0 || markerIndex < 0) {
    throw new Error(
      `Chrome did not complete the package test.\n${browserResult.stderr}\n${browserResult.stdout}`,
    );
  }
  const resultStart = markerIndex + resultMarkerOffset + resultMarker.length;
  const resultEnd = browserResult.stdout.indexOf("</pre>", resultStart);
  const result = JSON.parse(browserResult.stdout.slice(resultStart, resultEnd));
  if (!result.ok) {
    throw new Error(
      `Packed browser test failed (${wasmFilename}): ${result.error}\n` +
        `${result.browserMessages?.join("\n") ?? ""}\n${browserResult.stderr}`,
    );
  }
  return result;
}

const browser = await findChrome();
const temporaryDirectory = await mkdtemp(join(tmpdir(), "rive-webgl2-package-"));
try {
  await installPackage(temporaryDirectory);
  const server = await startServer(temporaryDirectory);
  try {
    for (const wasmFilename of wasmFilenames) {
      const result = await runPage(browser, server.url, wasmFilename);
      console.log("Packed WebGL2 browser test passed:", wasmFilename);
      console.dir(result, { depth: null });
    }
  } finally {
    await server.close();
  }
} finally {
  await rm(temporaryDirectory, { recursive: true, force: true });
}
