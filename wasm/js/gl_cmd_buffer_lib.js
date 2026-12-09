// Link-time WebGL2 command-buffer library (evaluated by Emscripten's jsifier).
//
// 1. Strictly parses wasm/src/gl_cmd_ops.def (failing if any text is unparsed)
//    to generate the JS replay switch in exact opcode order and compute the
//    FNV-1a protocol fingerprint verified against WASM at startup.
// 2. Wraps every Emscripten libwebgl / libwebgl2 / libhtml5_webgl function in
//    LibraryManager.library with an inline RiveGLCmdBuf.drain() preamble and
//    verifies every GL_CMD_JS_DRAIN entry resolved to a wrapped function.
// 3. Patches GL.makeContextCurrent and GL.deleteContext to drain before
//    switching/tearing down contexts and mirror the active handle into
//    g_cmdState[1] so emscripten_webgl_get_current_context() runs in pure WASM.
(function () {
  var READ_EXPR = {
    u: 'u[i++]',
    s: 's[i++]',
    f: 'f[i++]',
    b: '!!u[i++]',
    tex: 'GL.textures[u[i++]]',
    buf: 'GL.buffers[u[i++]]',
    fbo: 'GL.framebuffers[u[i++]]',
    rbo: 'GL.renderbuffers[u[i++]]',
    vao: 'GL.vaos[u[i++]]',
    smp: 'GL.samplers[u[i++]]',
    prg: 'GL.programs[u[i++]]',
    loc: 'webglGetUniformLocation(s[i++])',
  };

  var CUSTOM_OP_CASES = {
    FLUSH: 'GLctx.flush();',
    USE_PROGRAM:
      'var gl = GLctx, p = GL.programs[u[i++]]; gl.useProgram(p); gl.currentProgram = p;',
    BIND_BUFFER:
      'var gl = GLctx, t = u[i++], b = u[i++];' +
      ' if (t == 0x88EB) gl.currentPixelPackBufferBinding = b;' +
      ' else if (t == 0x88EC) gl.currentPixelUnpackBufferBinding = b;' +
      ' gl.bindBuffer(t, GL.buffers[b]);',
    PIXEL_STOREI:
      'var pname = u[i++], param = s[i++];' +
      ' if (pname == 0x0CF5) GL.unpackAlignment = param;' +
      ' else if (pname == 0x0CF2) GL.unpackRowLength = param;' +
      ' GLctx.pixelStorei(pname, param);',
    INVALIDATE_FRAMEBUFFER:
      'var target = u[i++], num = s[i++],' +
      ' list = RiveGLCmdBuf.depth === 1 ? lists[num] : new Array(num);' +
      ' for (var k = 0; k < num; ++k) list[k] = u[i++];' +
      ' GLctx.invalidateFramebuffer(target, list);',
    DRAW_BUFFERS:
      'var num = s[i++],' +
      ' list = RiveGLCmdBuf.depth === 1 ? lists[num] : new Array(num);' +
      ' for (var k = 0; k < num; ++k) list[k] = u[i++];' +
      ' GLctx.drawBuffers(list);',
    PROVOKING_VERTEX_WEBGL:
      'var ctx = GL.getContext(u[i++]), mode = u[i++], pv = ctx && ctx.GLctx.pv;' +
      ' if (pv) pv["provokingVertexWEBGL"](mode);',
    PLS_FRAMEBUFFER_TEXTURE:
      'var ctx = GL.getContext(u[i++]), plane = s[i++], tex = u[i++],' +
      ' level = s[i++], layer = s[i++], usage = u[i++], pls = ctx && ctx.GLctx.pls;' +
      ' if (pls) pls["framebufferTexturePixelLocalStorageWEBGL"](' +
      'plane, GL.textures[tex], level, layer, usage);',
    PLS_CLEAR_VALUE_FV:
      'var ctx = GL.getContext(u[i++]), plane = s[i++],' +
      ' r = f[i++], g = f[i++], b = f[i++], a = f[i++], pls = ctx && ctx.GLctx.pls;' +
      ' if (pls) pls["framebufferPixelLocalClearValuefvWEBGL"](plane, [r, g, b, a]);',
    PLS_BEGIN:
      'var ctx = GL.getContext(u[i++]), n = u[i++], pls = ctx && ctx.GLctx.pls;' +
      ' if (pls) pls["beginPixelLocalStorageWEBGL"](new Uint32Array(u.buffer, i * 4, n));' +
      ' i += n;',
    PLS_END:
      'var ctx = GL.getContext(u[i++]), n = u[i++], pls = ctx && ctx.GLctx.pls;' +
      ' if (pls) pls["endPixelLocalStorageWEBGL"](new Uint32Array(u.buffer, i * 4, n));' +
      ' i += n;',
  };

  function fnv1aStep(h, str) {
    for (var k = 0; k < str.length; ++k) {
      h = Math.imul((h ^ str.charCodeAt(k)) >>> 0, 16777619) >>> 0;
    }
    return h;
  }

  // Resolve relative to the original --js-library path rather than __dirname,
  // because Emscripten's -sVERBOSE=1 re-evaluates libraries under a temp dir.
  var libPath = (typeof JS_LIBRARIES !== 'undefined' ? JS_LIBRARIES : []).find(
    function (p) {
      return /(?:^|[/\\])gl_cmd_buffer_lib\.js$/.test(p);
    }
  );
  var libDir = libPath ? libPath.replace(/[/\\][^/\\]+$/, '') : __dirname;
  var defPath = libDir + '/../src/gl_cmd_ops.def';
  var defSource = read(defPath).replace(/\/\/[^\n]*/g, '');

  // Strict whole-file tokenizer: every non-whitespace token in gl_cmd_ops.def
  // must match one of the known macro declarations so malformed or nested-paren
  // declarations can never be silently skipped.
  var entryPattern =
    /\s*(?:GL_CMD_OP\(\s*([A-Z0-9_]+)\s*,\s*([A-Za-z0-9_]+)\s*,\s*([A-Za-z0-9_]+)\s*,\s*\(([^()]*)\)\s*,\s*\(([^()]*)\)\s*,\s*"([^"]*)"\s*\)|GL_CMD_CUSTOM_OP\(\s*([A-Z0-9_]+)\s*,\s*([A-Za-z0-9_]+)\s*,\s*([01])\s*,\s*"([^"]*)"\s*\)|GL_CMD_DIRECT_WRAP\(\s*([A-Za-z0-9_]+)\s*\)|GL_CMD_EM_JS_BARRIER\(\s*([A-Za-z0-9_]+)\s*\)|GL_CMD_JS_DRAIN\(\s*([A-Za-z0-9_]+)\s*\))/y;

  var cases = [];
  var usedCustom = Object.create(null);
  var jsDrainChecks = [];
  var protocolHash = 2166136261 >>> 0;
  var opcode = 0;
  var pos = 0;

  while (pos < defSource.length) {
    var rest = defSource.slice(pos);
    if (/^\s*$/.test(rest)) break;
    entryPattern.lastIndex = pos;
    var match = entryPattern.exec(defSource);
    if (!match) {
      error(
        'gl_cmd_ops.def: unparsed declaration near: ' +
          rest.trim().slice(0, 120)
      );
    }
    pos = entryPattern.lastIndex;

    if (match[1]) {
      opcode += 1;
      var enumName = match[1];
      var cName = match[2];
      var jsMethod = match[3];
      var emitArgs = match[5]
        .split(',')
        .map(function (a) {
          return a.trim();
        })
        .filter(Boolean);
      var readStr = match[6];
      var readTokens = readStr.trim() ? readStr.trim().split(/\s+/) : [];
      if (emitArgs.length !== readTokens.length) {
        error(
          'gl_cmd_ops.def: ' +
            enumName +
            ' has ' +
            emitArgs.length +
            ' C args but ' +
            readTokens.length +
            ' JS read tokens'
        );
      }
      var jsArgs = readTokens.map(function (tok) {
        var expr = READ_EXPR[tok];
        if (!expr) {
          error(
            'gl_cmd_ops.def: unknown JS read token "' + tok + '" in ' + enumName
          );
        }
        return expr;
      });
      protocolHash = fnv1aStep(
        protocolHash,
        'OP:' + enumName + ':' + cName + ':' + readStr + '\n'
      );
      cases.push(
        'case ' +
          opcode +
          ': GLctx.' +
          jsMethod +
          '(' +
          jsArgs.join(', ') +
          '); break;'
      );
    } else if (match[7]) {
      opcode += 1;
      var customName = match[7];
      var customCName = match[8];
      var fallbackAllowed = match[9];
      var wireLayout = match[10];
      var customBody = CUSTOM_OP_CASES[customName];
      if (!customBody) {
        error(
          'gl_cmd_buffer_lib.js: missing CUSTOM_OP_CASES entry for ' + customName
        );
      }
      usedCustom[customName] = true;
      protocolHash = fnv1aStep(
        protocolHash,
        'CUSTOM:' +
          customName +
          ':' +
          customCName +
          ':' +
          fallbackAllowed +
          ':' +
          wireLayout +
          '\n'
      );
      if (fallbackAllowed === '1' && customCName.indexOf('gl') === 0) {
        jsDrainChecks.push(customCName);
      }
      cases.push('case ' + opcode + ': { ' + customBody + ' break; }');
    } else if (match[11]) {
      protocolHash = fnv1aStep(protocolHash, 'DIRECT:' + match[11] + '\n');
    } else if (match[12]) {
      protocolHash = fnv1aStep(protocolHash, 'BARRIER:' + match[12] + '\n');
    } else if (match[13]) {
      protocolHash = fnv1aStep(protocolHash, 'DRAIN:' + match[13] + '\n');
      jsDrainChecks.push(match[13]);
    }
  }

  for (var customKey in CUSTOM_OP_CASES) {
    if (!usedCustom[customKey]) {
      error('gl_cmd_buffer_lib.js: unused CUSTOM_OP_CASES entry ' + customKey);
    }
  }
  if (opcode === 0) {
    error('gl_cmd_buffer_lib.js: parsed 0 opcodes from ' + defPath);
  }

  var replayBody =
    'if (!GLctx) throw new Error("Rive GL command buffer flushed without an active WebGL2 context");\n' +
    'var i = 0, end = count;\n' +
    'var lists = RiveGLCmdBuf.lists;\n' +
    'while (i < end) {\n' +
    '  if (origHandle && (!GL.currentContext || GL.currentContext.handle !== origHandle) && GL.contexts[origHandle]) GL.makeContextCurrent(origHandle);\n' +
    '  var op = s[i++];\n' +
    '  switch (op) {\n' +
    cases.join('\n') +
    '\n  default:\n' +
    '    throw new Error("Unknown GL command opcode: " + op);\n' +
    '  }\n' +
    '}\n' +
    'if (i !== end) throw new Error("Rive GL command buffer misaligned: " + i + " !== " + end);\n';

  // Wrap every Emscripten libwebgl / libwebgl2 / libhtml5_webgl function and
  // EM_ASM dispatcher with an inline drain() preamble so unbatched GL calls
  // and EM_ASM snippets flush queued commands in a single WASM->JS crossing.
  var lib = LibraryManager.library;
  var wrappedSyms = Object.create(null);
  var syms = Object.keys(lib);
  for (var si = 0; si < syms.length; ++si) {
    var sym = syms[si];
    if (isDecorator(sym)) continue;
    if (
      sym.indexOf('emscripten_gl') !== 0 &&
      sym.indexOf('emscripten_webgl_') !== 0 &&
      sym !== 'emscripten_asm_const_int' &&
      sym !== 'emscripten_asm_const_double' &&
      sym !== 'emscripten_asm_const_ptr'
    ) {
      continue;
    }
    if (sym === 'emscripten_webgl_do_get_current_context') continue;
    var fn = lib[sym];
    if (typeof fn !== 'function') continue;

    var rawSym = '$rive_raw_' + sym;
    var rawName = rawSym.slice(1);
    lib[rawSym] = fn;
    // Preserve Emscripten's own system-library origin on the moved GL function
    // so internal deps (such as $webglGetExtensions) do not emit user-library warnings.
    lib[rawSym + '__user'] = false;
    if (lib[sym + '__deps']) {
      lib[rawSym + '__deps'] = lib[sym + '__deps'].slice();
    }
    lib[sym + '__deps'] = ['$RiveGLCmdBuf', rawSym];

    var params = [];
    for (var pi = 0; pi < fn.length; ++pi) {
      params.push('a' + pi);
    }
    var argList = params.join(', ');
    lib[sym] = new Function(
      ...params,
      'RiveGLCmdBuf.drain(); return ' + rawName + '(' + argList + ');'
    );
    wrappedSyms[sym] = true;
  }

  // Verify every GL_CMD_JS_DRAIN (and GLES3 fallback) symbol in gl_cmd_ops.def
  // actually resolves to a wrapped LibraryManager.library function. A custom
  // EM_JS function with a gl* name will fail here at link time.
  for (var di = 0; di < jsDrainChecks.length; ++di) {
    var checkName = jsDrainChecks[di];
    var target = checkName;
    var hops = 0;
    while (typeof lib[target] === 'string' && hops < 4) {
      target = lib[target];
      hops += 1;
    }
    if (!wrappedSyms[target]) {
      error(
        'gl_cmd_ops.def: GL_CMD_JS_DRAIN(' +
          checkName +
          ') did not resolve to a wrapped Emscripten GL library function (resolved to ' +
          target +
          ')'
      );
    }
  }

  var initBody =
    'var mIdx = protocolMarkerPtr >>> 2;\n' +
    'var magic = HEAPU32[mIdx];\n' +
    'var hash = HEAPU32[mIdx + 1];\n' +
    'if (magic !== 0x42434752 || hash !== ' +
    protocolHash +
    ') {\n' +
    '  throw new Error("Rive GL command buffer protocol mismatch: got 0x" + hash.toString(16) + ", expected 0x' +
    protocolHash.toString(16) +
    '");\n' +
    '}\n' +
    'RiveGLCmdBuf.stateIdx = statePtr >>> 2;\n' +
    'RiveGLCmdBuf.bufIdx = bufPtr >>> 2;\n' +
    'RiveGLCmdBuf.syncContext();\n';

  mergeInto(LibraryManager.library, {
    $RiveGLCmdBuf__deps: ['$GL', '$webglGetUniformLocation'],
    $RiveGLCmdBuf__postset:
      'var _riveOrigMakeContextCurrent = GL.makeContextCurrent;\n' +
      'GL.makeContextCurrent = function (contextHandle) {\n' +
      '  var ok;\n' +
      '  try {\n' +
      '    RiveGLCmdBuf.drain();\n' +
      '  } finally {\n' +
      '    ok = _riveOrigMakeContextCurrent(contextHandle);\n' +
      '    RiveGLCmdBuf.syncContext();\n' +
      '  }\n' +
      '  return ok;\n' +
      '};\n' +
      'var _riveOrigDeleteContext = GL.deleteContext;\n' +
      'GL.deleteContext = function (contextHandle) {\n' +
      '  try {\n' +
      '    RiveGLCmdBuf.drain();\n' +
      '  } finally {\n' +
      '    _riveOrigDeleteContext(contextHandle);\n' +
      '    RiveGLCmdBuf.syncContext();\n' +
      '  }\n' +
      '};\n' +
      'Module["_glCommandBufferPendingWords"] = function () {\n' +
      '  return RiveGLCmdBuf.stateIdx ? HEAP32[RiveGLCmdBuf.stateIdx] : 0;\n' +
      '};\n' +
      'Module["_setGLCommandBufferImmediateFlush"] = function (enabled) {\n' +
      '  if (!RiveGLCmdBuf.stateIdx) return;\n' +
      '  HEAP32[RiveGLCmdBuf.stateIdx + 2] = enabled ? 1 : 0;\n' +
      '  if (enabled) RiveGLCmdBuf.drain();\n' +
      '};\n',
    $RiveGLCmdBuf: {
      stateIdx: 0,
      bufIdx: 0,
      depth: 0,
      shadowS: null,
      shadowU: null,
      shadowF: null,
      lists: [
        [],
        [0],
        [0, 0],
        [0, 0, 0],
        [0, 0, 0, 0],
        [0, 0, 0, 0, 0],
        [0, 0, 0, 0, 0, 0],
        [0, 0, 0, 0, 0, 0, 0],
        [0, 0, 0, 0, 0, 0, 0, 0],
      ],
      syncContext: function () {
        if (RiveGLCmdBuf.stateIdx) {
          HEAP32[RiveGLCmdBuf.stateIdx + 1] = GL.currentContext
            ? GL.currentContext.handle
            : 0;
        }
      },
      drain: function () {
        var sIdx = RiveGLCmdBuf.stateIdx;
        if (!sIdx) return;
        var count = HEAP32[sIdx];
        if (count <= 0) return;
        var bIdx = RiveGLCmdBuf.bufIdx;
        var s, u, f;
        // Copy in-flight commands out of g_cmdBuf before resetting length so
        // synchronous reentrant WebGL hooks can write/drain g_cmdBuf cleanly
        // without corrupting outer replay state. Outer flushes reuse a single
        // preallocated shadow buffer (zero GC); nested flushes slice exact size.
        if (RiveGLCmdBuf.depth === 0) {
          if (!RiveGLCmdBuf.shadowS || RiveGLCmdBuf.shadowS.length < count) {
            var cap = count > 32768 ? count : 32768;
            var ab = new ArrayBuffer(cap * 4);
            RiveGLCmdBuf.shadowS = new Int32Array(ab);
            RiveGLCmdBuf.shadowU = new Uint32Array(ab);
            RiveGLCmdBuf.shadowF = new Float32Array(ab);
          }
          s = RiveGLCmdBuf.shadowS;
          u = RiveGLCmdBuf.shadowU;
          f = RiveGLCmdBuf.shadowF;
          s.set(HEAP32.subarray(bIdx, bIdx + count));
        } else {
          var nested = HEAP32.slice(bIdx, bIdx + count);
          s = nested;
          u = new Uint32Array(nested.buffer);
          f = new Float32Array(nested.buffer);
        }
        HEAP32[sIdx] = 0;
        var origHandle = GL.currentContext ? GL.currentContext.handle : 0;
        RiveGLCmdBuf.depth += 1;
        var threw = true;
        try {
          RiveGLCmdBuf.replay(s, u, f, count, origHandle);
          threw = false;
        } finally {
          RiveGLCmdBuf.depth -= 1;
          // Restore the originating Emscripten context handle if a synchronous
          // reentrant hook switched contexts (even to another handle sharing
          // the same WebGL2RenderingContext) without rebinding it. Do not mask
          // an error already thrown by replay.
          if (
            origHandle &&
            (!GL.currentContext || GL.currentContext.handle !== origHandle) &&
            GL.contexts[origHandle]
          ) {
            try {
              GL.makeContextCurrent(origHandle);
            } catch (restoreErr) {
              if (!threw) throw restoreErr;
            }
          }
        }
      },
      replay: new Function('s', 'u', 'f', 'count', 'origHandle', replayBody),
    },
    rive_gl_cmd_buf_init__deps: ['$RiveGLCmdBuf'],
    rive_gl_cmd_buf_init: new Function(
      'statePtr',
      'bufPtr',
      'protocolMarkerPtr',
      initBody
    ),
    rive_gl_flush_cmd_buf__deps: ['$RiveGLCmdBuf'],
    rive_gl_flush_cmd_buf: function () {
      RiveGLCmdBuf.drain();
    },
  });
})();
