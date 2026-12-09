#!/usr/bin/env python3
"""Verify that a fallback wasm is ABI-compatible with its primary wasm.

We ship a single JS glue per package, generated from the primary build, but two
binaries: rive.wasm and rive_fallback.wasm (the same sources linked with
--no-wasm-simd and a lower browser baseline). The glue resolves the wasm's
imports by name and reads its exports by name, so the fallback only works if
both binaries agree on them.

Two emcc settings decide whether that holds, both pinned in premake5.lua:

  - Name minification. -Os turns on MINIFY_WASM_EXPORT_NAMES, which renames
    imports/exports to per-build ordinals (a.a, a.b, ...) numbered in each
    binary's own import order -- an order the two link configurations do not
    agree on. -lexports.js keeps the names literal.
  - WASM_BIGINT. When 0 it implies LEGALIZE_JS_FFI, which splits every i64 at
    the JS boundary into two i32s, changing both the import list and its
    signatures. emcc otherwise derives it from the browser baseline, which the
    two builds do not share, so it is pinned to 0 for both.

A mismatch is silent at load time: JS functions are not type-checked when
imported into wasm, so instantiation succeeds and the fallback calls the wrong
JS function at first use. Hence a build-time check.

Builds that link the WebGL2 command buffer (wasm/src/gl_cmd_buffer.cpp) get one
more check: every GL import must be either batched away or behind a flush
barrier, so a new GL call can't reach WebGL ahead of queued commands.

Usage: verify_fallback_abi.py [--require-gl-cmd-buffer] <primary.wasm> <fallback.wasm>
Exits non-zero, naming the offending entries, when the two disagree.
"""

import hashlib
import io
import os
import re
import struct
import sys

VALTYPE = {
    0x7F: "i32",
    0x7E: "i64",
    0x7D: "f32",
    0x7C: "f64",
    0x7B: "v128",
    0x70: "funcref",
    0x6F: "externref",
}

KINDS = {0: "func", 1: "table", 2: "memory", 3: "global", 4: "tag"}

# The module names emcc emits when minification is off. Anything else (a
# single letter, typically "a") means it is on -- see -lexports.js in
# premake5.lua.
LITERAL_MODULES = {"env", "wasi_snapshot_preview1", "GOT.mem", "GOT.func"}

# The same switch minifies module names and symbol names, but only module names
# are a fixed set we can test against. Catch the other half by rejecting one-
# and two-character symbols: a minified build has hundreds, and neither
# emscripten nor Rive exports a name that short.
MINIFIED_SYMBOL = re.compile(r"^[A-Za-z_$][A-Za-z0-9_$]?$")


def _uleb(f):
    result = shift = 0
    while True:
        byte = f.read(1)[0]
        result |= (byte & 0x7F) << shift
        shift += 7
        if not byte & 0x80:
            return result


def _sleb(f):
    result = shift = 0
    while True:
        byte = f.read(1)[0]
        result |= (byte & 0x7F) << shift
        shift += 7
        if not byte & 0x80:
            if byte & 0x40:
                result -= 1 << shift
            return result


def _name(f):
    return f.read(_uleb(f)).decode("utf8", "replace")


def _limits(f):
    # bit 0 = has max, bit 1 = shared, bit 2 = 64-bit index space
    flags = _uleb(f)
    _uleb(f)  # min
    if flags & 1:
        _uleb(f)  # max


def _functype(f):
    assert f.read(1)[0] == 0x60, "expected a func type"
    params = [VALTYPE.get(f.read(1)[0], "?") for _ in range(_uleb(f))]
    results = [VALTYPE.get(f.read(1)[0], "?") for _ in range(_uleb(f))]
    return "(%s) -> (%s)" % (", ".join(params), ", ".join(results))


def _const_offset(f):
    """Read an init_expr, returning its constant value, or None if not one."""
    op = f.read(1)[0]
    if op in (0x41, 0x42):  # i32.const / i64.const
        value = _sleb(f)
    else:  # global.get or anything else we do not model
        _uleb(f)
        value = None
    while True:  # consume through the 0x0B terminator
        byte = f.read(1)
        if not byte or byte[0] == 0x0B:
            return value


class Abi:
    """The parts of a wasm module the shared JS glue actually binds to."""

    def __init__(self):
        self.imports = {}  # (module, field) -> "func <sig>" / "table" / ...
        self.exports = {}  # name -> "func <sig>" / "table" / ...
        self.segments = []  # [(offset, size, content_sha12)]
        self.protocol_hashes = set()  # uint32 hashes following 4-byte "RGCB" magic

    @property
    def modules(self):
        return {module for module, _ in self.imports}


def read_abi(path):
    data = open(path, "rb").read()
    f = io.BytesIO(data)
    if f.read(4) != b"\0asm":
        raise SystemExit("%s: not a wasm module" % path)
    f.read(4)  # version

    abi = Abi()
    types, func_types, imported_func_types = [], [], []

    while True:
        head = f.read(1)
        if not head:
            break
        section_id = head[0]
        body = io.BytesIO(f.read(_uleb(f)))

        if section_id == 1:  # type
            types = [_functype(body) for _ in range(_uleb(body))]

        elif section_id == 2:  # import
            for _ in range(_uleb(body)):
                module, field = _name(body), _name(body)
                kind = body.read(1)[0]
                if kind == 0:  # func
                    sig = types[_uleb(body)]
                    imported_func_types.append(sig)
                    desc = "func %s" % sig
                elif kind == 1:  # table
                    body.read(1)  # reftype
                    _limits(body)
                    desc = "table"
                elif kind == 2:  # memory
                    _limits(body)
                    desc = "memory"
                elif kind == 3:  # global
                    valtype = VALTYPE.get(body.read(1)[0], "?")
                    mutable = body.read(1)[0]
                    desc = "global %s%s" % (valtype, " mut" if mutable else "")
                elif kind == 4:  # tag
                    body.read(1)  # attribute
                    desc = "tag %s" % types[_uleb(body)]
                else:
                    raise SystemExit("%s: unknown import kind %d" % (path, kind))
                abi.imports[(module, field)] = desc

        elif section_id == 3:  # function
            func_types = [types[_uleb(body)] for _ in range(_uleb(body))]

        elif section_id == 7:  # export
            for _ in range(_uleb(body)):
                name = _name(body)
                kind = body.read(1)[0]
                index = _uleb(body)
                if kind == 0:  # func
                    all_funcs = imported_func_types + func_types
                    sig = all_funcs[index] if index < len(all_funcs) else "?"
                    abi.exports[name] = "func %s" % sig
                else:
                    abi.exports[name] = KINDS.get(kind, "kind%d" % kind)

        elif section_id == 11:  # data
            for _ in range(_uleb(body)):
                flags = _uleb(body)
                offset = None
                if flags == 2:
                    _uleb(body)  # memidx
                if flags in (0, 2):
                    offset = _const_offset(body)
                payload = body.read(_uleb(body))
                abi.segments.append(
                    (offset, len(payload), hashlib.sha256(payload).hexdigest()[:12])
                )
                search_at = 0
                while True:
                    idx = payload.find(b"RGCB", search_at)
                    if idx < 0 or idx + 8 > len(payload):
                        break
                    abi.protocol_hashes.add(struct.unpack_from("<I", payload, idx + 4)[0])
                    search_at = idx + 1

    return abi


# Explicit non-GL import allowlist for standalone WebGL2 builds that link the GL
# command buffer. Every WASM import must be classified below, wrapped as a
# batched/barrier op in gl_cmd_ops.def, or be an Emscripten libwebgl /
# libhtml5_webgl function (auto-drained in JS by gl_cmd_buffer_lib.js). Any
# newly introduced import fails the build until explicitly audited.
GL_CMD_BUF_SAFE_WASI_IMPORTS = {
    "clock_time_get",
    "environ_get",
    "environ_sizes_get",
    "fd_close",
    "fd_read",
    "fd_seek",
    "fd_write",
}

GL_CMD_BUF_SAFE_ENV_PREFIXES = (
    "_embind_",
    "_emval_",
    "__syscall_",
)

EMSCRIPTEN_INVOKE_THUNK_RE = re.compile(r"^invoke_[vijfdp]+$")

GL_CMD_BUF_SAFE_ENV_EXACT = {
    "_abort_js",
    "_emscripten_throw_longjmp",
    "_gmtime_js",
    "_localtime_js",
    "_tzset_js",
    "decode_image",
    "delete_image",
    "emscripten_date_now",
    "emscripten_get_now",
    "emscripten_resize_heap",
    "isWindowsBrowser",
    "rive_gl_cmd_buf_init",
    "rive_gl_flush_cmd_buf",
    "wasm_start_image_decode",
    # Optional standalone WebGL2 scripting (-w) and scriptnet (-n) EM_JS
    # imports; audited to perform JS scripting/audio/fetch work without WebGL.
    "rive_script_fetch_abort",
    "rive_script_fetch_start",
    "riveWebAttachRunner",
    "riveWebAttachThreads",
    "riveWebAudioRefusal",
    "riveWebAudioSampleRate",
    "riveWebAudioStart",
    "riveWebAudioStop",
    "riveWebCall",
    "riveWebHasExport",
    "riveWebJobRun",
    "riveWebMemoryPages",
    "riveWebPreparing",
    "riveWebProcessorEnd",
    "riveWebProcessorRender",
    "riveWebProcessorStart",
    "riveWebRaise",
    "riveWebReadMemory",
    "riveWebRegister",
    "riveWebRelease",
    "riveWebStart",
    "riveWebStringLength",
    "riveWebTimeOrigin",
    "riveWebWorkerCollect",
    "riveWebWorkerEnd",
    "riveWebWorkerStart",
    "riveWebWorkerWake",
    "riveWebWriteMemory",
}

GL_CMD_OPS_ENTRY_RE = re.compile(
    r"\s*(?:"
    r'GL_CMD_OP\(\s*([A-Z0-9_]+)\s*,\s*([A-Za-z0-9_]+)\s*,\s*([A-Za-z0-9_]+)\s*,\s*'
    r'\(([^()]*)\)\s*,\s*\(([^()]*)\)\s*,\s*"([^"]*)"\s*\)'
    r'|GL_CMD_CUSTOM_OP\(\s*([A-Z0-9_]+)\s*,\s*([A-Za-z0-9_]+)\s*,\s*([01])\s*,\s*"([^"]*)"\s*\)'
    r"|GL_CMD_DIRECT_WRAP\(\s*([A-Za-z0-9_]+)\s*\)"
    r"|GL_CMD_EM_JS_BARRIER\(\s*([A-Za-z0-9_]+)\s*\)"
    r"|GL_CMD_JS_DRAIN\(\s*([A-Za-z0-9_]+)\s*\)"
    r")"
)


def _fnv1a_step(h, text):
    for b in text.encode("ascii"):
        h = ((h ^ b) * 16777619) & 0xFFFFFFFF
    return h


def read_gl_cmd_ops():
    """Strictly parse wasm/src/gl_cmd_ops.def.

    Returns (must_not_import, allowed_imports, protocol_hash):
      must_not_import: batched ops (fallback=0) and direct wrappers that must be
          intercepted completely by -Wl,--wrap and absent from wasm imports.
      allowed_imports: batched ops with overflow fallback (fallback=1), explicit
          C++ EM_JS flush barriers, and GL_CMD_JS_DRAIN entries proven wrapped at
          link time by gl_cmd_buffer_lib.js.
      protocol_hash: 32-bit FNV-1a fingerprint over the ordered opcodes and
          argument read layouts (embedded in .rodata after "RGCB").
    """
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "src", "gl_cmd_ops.def")
    with open(path) as f:
        src = re.sub(r"//[^\n]*", "", f.read())

    must_not_import = set()
    allowed_imports = set()
    protocol_hash = 2166136261
    pos = 0
    while pos < len(src):
        if src[pos:].isspace():
            break
        m = GL_CMD_OPS_ENTRY_RE.match(src, pos)
        if not m:
            snippet = src[pos:].lstrip()[:120]
            raise RuntimeError("gl_cmd_ops.def: unparsed declaration near: %r" % snippet)
        pos = m.end()
        if m.group(1):
            must_not_import.add(m.group(2))
            protocol_hash = _fnv1a_step(
                protocol_hash,
                "OP:%s:%s:%s\n" % (m.group(1), m.group(2), m.group(6)),
            )
        elif m.group(7):
            if m.group(9) == "1":
                allowed_imports.add(m.group(8))
            else:
                must_not_import.add(m.group(8))
            protocol_hash = _fnv1a_step(
                protocol_hash,
                "CUSTOM:%s:%s:%s:%s\n" % (m.group(7), m.group(8), m.group(9), m.group(10)),
            )
        elif m.group(11):
            must_not_import.add(m.group(11))
            protocol_hash = _fnv1a_step(protocol_hash, "DIRECT:%s\n" % m.group(11))
        elif m.group(12):
            allowed_imports.add(m.group(12))
            protocol_hash = _fnv1a_step(protocol_hash, "BARRIER:%s\n" % m.group(12))
        elif m.group(13):
            allowed_imports.add(m.group(13))
            protocol_hash = _fnv1a_step(protocol_hash, "DRAIN:%s\n" % m.group(13))

    if not must_not_import:
        raise RuntimeError("Parsed 0 batched ops from %s" % path)
    return must_not_import, allowed_imports, protocol_hash


def check_gl_command_buffer(label, abi, require_cmd_buffer=False):
    """Audit every import and the command protocol hash of a command-buffer build.

    Every import must fall into an explicit category:
      - absent if declared as a non-fallback batched/direct op in gl_cmd_ops.def
      - declared fallback op, C++ EM_JS barrier, or link-verified GL_CMD_JS_DRAIN
        entry in gl_cmd_ops.def
      - explicitly allowlisted non-GL runtime/WASI import
    """
    has_flush = ("env", "rive_gl_flush_cmd_buf") in abi.imports
    has_init = ("env", "rive_gl_cmd_buf_init") in abi.imports
    if not require_cmd_buffer and not has_flush and not has_init:
        return []
    must_not_import, allowed_imports, expected_hash = read_gl_cmd_ops()
    problems = []
    if not has_flush:
        problems.append("%s is a command-buffer build missing rive_gl_flush_cmd_buf import" % label)
    if not has_init:
        problems.append("%s is a command-buffer build missing rive_gl_cmd_buf_init import" % label)
    if expected_hash not in abi.protocol_hashes:
        problems.append(
            "%s does not contain expected GL command buffer protocol hash 0x%08x "
            "(found %s) -- rebuild SIMD and fallback from the same gl_cmd_ops.def"
            % (
                label,
                expected_hash,
                ", ".join("0x%08x" % h for h in sorted(abi.protocol_hashes)) or "none",
            )
        )

    leaked = []
    unclassified = []
    for mod, field in sorted(abi.imports):
        if mod == "wasi_snapshot_preview1":
            if field not in GL_CMD_BUF_SAFE_WASI_IMPORTS:
                unclassified.append("%s.%s" % (mod, field))
            continue
        if mod != "env":
            unclassified.append("%s.%s" % (mod, field))
            continue
        if field in must_not_import:
            leaked.append(field)
            continue
        if field in allowed_imports:
            continue
        if (
            field in GL_CMD_BUF_SAFE_ENV_EXACT
            or field.startswith(GL_CMD_BUF_SAFE_ENV_PREFIXES)
            or EMSCRIPTEN_INVOKE_THUNK_RE.match(field)
        ):
            continue
        unclassified.append("%s.%s" % (mod, field))

    if leaked:
        problems.append(
            "%s still imports %d batched/wrapped symbol(s) directly (%s) -- check -Wl,--wrap in premake5.lua"
            % (label, len(leaked), ", ".join(leaked[:10]))
        )
    if unclassified:
        problems.append(
            "%s has %d unclassified WASM import(s) (%s) -- audit for GL ordering and add to gl_cmd_ops.def or verify_fallback_abi.py"
            % (label, len(unclassified), ", ".join(unclassified[:10]))
        )
    return problems


def check(primary, fallback, require_cmd_buffer=False):
    """Compare two Abi objects, returning a list of incompatibilities."""
    problems = []

    # 1. Names must be literal, or nothing below means anything: two binaries
    # can agree on an ordinal that refers to a different function in each.
    for label, abi in (("primary", primary), ("fallback", fallback)):
        minified = sorted(abi.modules - LITERAL_MODULES)
        if minified:
            problems.append(
                "%s uses minified import module names (%s) -- expected literal names. "
                "emcc's wasm import/export minification is enabled; check that the "
                "release link line in premake5.lua still passes -lexports.js."
                % (label, ", ".join(repr(m) for m in minified))
            )
            continue
        short = sorted(
            {f for _, f in abi.imports if MINIFIED_SYMBOL.match(f)}
            | {n for n in abi.exports if MINIFIED_SYMBOL.match(n)}
        )
        if short:
            problems.append(
                "%s has %d one- or two-character symbol name(s) (%s%s) -- these are "
                "minified. Module names look literal, so minification is partly "
                "enabled; check -lexports.js in premake5.lua."
                % (
                    label,
                    len(short),
                    ", ".join(repr(n) for n in short[:8]),
                    ", ..." if len(short) > 8 else "",
                )
            )
    if problems:
        return problems  # everything below would be noise

    # 2. Imports bind by (module, field), so declaration order does not matter.
    # What matters is that every import the fallback declares exists in the glue
    # -- which was generated from the primary -- with the same signature.
    missing, mismatched = [], []
    for key, desc in sorted(fallback.imports.items()):
        if key not in primary.imports:
            missing.append((key, desc))
        elif primary.imports[key] != desc:
            mismatched.append((key, primary.imports[key], desc))

    if missing:
        problems.append(
            "%d import(s) exist only in the fallback, so the glue has nothing to bind "
            "them to (instantiation would throw LinkError):" % len(missing)
        )
        for (module, field), desc in missing[:20]:
            problems.append("    %s.%s  %s" % (module, field, desc))

    if mismatched:
        problems.append(
            "%d import(s) share a name but not a signature (the glue would pass the "
            "wrong arguments):" % len(mismatched)
        )
        for (module, field), want, got in mismatched[:20]:
            problems.append(
                "    %s.%s\n        primary : %s\n        fallback: %s"
                % (module, field, want, got)
            )

    # 3. The glue reads exports by name, so the fallback must carry everything
    # the primary does, with the same signature. Extra exports are harmless.
    for name, desc in sorted(primary.exports.items()):
        if name not in fallback.exports:
            problems.append("fallback is missing export %r (%s)" % (name, desc))
        elif fallback.exports[name] != desc:
            problems.append(
                "export %r differs:\n        primary : %s\n        fallback: %s"
                % (name, desc, fallback.exports[name])
            )

    # 4. EM_ASM (used by miniaudio) compiles to emscripten_asm_const_int(addr),
    # where addr identifies the JS source and the glue dispatches ASM_CONSTS[addr].
    # That table is baked from the primary, so the fallback has to agree on those
    # addresses. They are immediates in the code section, which this script does
    # not decode, so the data section stands in for them: an identical data
    # section means the static layout those addresses are allocated from is
    # identical. Comparing contents and not just offsets is deliberate -- equal
    # offsets and sizes would not prove that addresses *within* a segment stayed
    # put, since reordering two strings inside one segment moves both.
    if primary.segments != fallback.segments:
        problems.append(
            "data sections differ (%d vs %d segments) -- the static layout is not "
            "identical, so EM_ASM addresses baked into the glue from the primary may "
            'not match the fallback, and audio init would fail with "ASM_CONSTS[...] '
            'is not a function"' % (len(primary.segments), len(fallback.segments))
        )
        for i, (a, b) in enumerate(zip(primary.segments, fallback.segments)):
            if a != b:
                kind = "offset/size" if a[:2] != b[:2] else "contents"
                problems.append(
                    "    first difference at segment #%d (%s): %s vs %s"
                    % (i, kind, a, b)
                )
                break

    for label, abi in (("primary", primary), ("fallback", fallback)):
        problems.extend(check_gl_command_buffer(label, abi, require_cmd_buffer=require_cmd_buffer))

    return problems


def main(argv):
    args = list(argv[1:])
    require_cmd_buffer = False
    if "--require-gl-cmd-buffer" in args:
        require_cmd_buffer = True
        args.remove("--require-gl-cmd-buffer")
    if len(args) != 2:
        raise SystemExit(
            "usage: verify_fallback_abi.py [--require-gl-cmd-buffer] <primary.wasm> <fallback.wasm>"
        )
    primary_path, fallback_path = args
    primary = read_abi(primary_path)
    fallback = read_abi(fallback_path)
    problems = check(primary, fallback, require_cmd_buffer=require_cmd_buffer)

    if problems:
        print("FAIL: fallback wasm is not ABI-compatible with the primary wasm")
        print("  primary : %s" % primary_path)
        print("  fallback: %s" % fallback_path)
        for line in problems:
            print("  " + line)
        return 1

    print(
        "OK: %s matches %s (%d imports, %d exports, %d data segments)"
        % (
            fallback_path,
            primary_path,
            len(primary.imports),
            len(primary.exports),
            len(primary.segments),
        )
    )
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
