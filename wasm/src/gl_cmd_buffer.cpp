#include "gl_cmd_buffer.h"

#ifdef RIVE_GL_CMD_BUFFER

#include <GLES3/gl3.h>
#include <emscripten/html5_webgl.h>
#include <stdint.h>
#include <string.h>
#include <type_traits>

static_assert(sizeof(GLintptr) == 4, "Expected 32-bit GLintptr in wasm32");
static_assert(sizeof(GLsizeiptr) == 4, "Expected 32-bit GLsizeiptr in wasm32");
static_assert(sizeof(void*) == 4, "Expected 32-bit pointers in wasm32");
static_assert(sizeof(GLfloat) == 4, "Expected 32-bit GLfloat");
static_assert(sizeof(int32_t) == 4, "Expected 32-bit int32_t");
static_assert(sizeof(EMSCRIPTEN_WEBGL_CONTEXT_HANDLE) == 4,
              "Expected 32-bit EMSCRIPTEN_WEBGL_CONTEXT_HANDLE");

// Implemented in wasm/js/gl_cmd_buffer_lib.js (--js-library).
extern "C" {
void rive_gl_cmd_buf_init(int32_t* statePtr, int32_t* bufPtr, const uint32_t* protocolMarkerPtr);
void rive_gl_flush_cmd_buf(void);
}

namespace
{
// 128 KiB staging buffer (~7,000-9,000 GL commands per single WASM->JS flush).
// Scoped to single-threaded standalone WebGL2 builds (premake5.lua leaves
// RIVE_GL_CMD_BUFFER off when wasm_threads is enabled).
constexpr int32_t kCmdBufCapacity = 32768;
constexpr GLsizei kMaxInlineListArgs = 8;
constexpr uint32_t kProtocolMagic = 0x42434752u; // "RGCB" little-endian

constexpr uint32_t fnv1a_step(uint32_t h, const char* s)
{
    while (*s)
    {
        h = (h ^ static_cast<uint8_t>(*s++)) * 16777619u;
    }
    return h;
}

constexpr uint32_t compute_protocol_hash()
{
    uint32_t h = 2166136261u;
#define GL_CMD_OP(ENUM, cName, jsMethod, cParams, emitArgs, jsReads) \
    h = fnv1a_step(h, "OP:" #ENUM ":" #cName ":" jsReads "\n");
#define GL_CMD_CUSTOM_OP(ENUM, cName, fallbackAllowed, wireLayout) \
    h = fnv1a_step(h, "CUSTOM:" #ENUM ":" #cName ":" #fallbackAllowed ":" wireLayout "\n");
#define GL_CMD_DIRECT_WRAP(cName) h = fnv1a_step(h, "DIRECT:" #cName "\n");
#define GL_CMD_EM_JS_BARRIER(cName) h = fnv1a_step(h, "BARRIER:" #cName "\n");
#define GL_CMD_JS_DRAIN(cName) h = fnv1a_step(h, "DRAIN:" #cName "\n");
#include "gl_cmd_ops.def"
#undef GL_CMD_OP
#undef GL_CMD_CUSTOM_OP
#undef GL_CMD_DIRECT_WRAP
#undef GL_CMD_EM_JS_BARRIER
#undef GL_CMD_JS_DRAIN
    return h;
}

// Embedded in .rodata so verify_fallback_abi.py can confirm both SIMD and
// fallback binaries agree on the exact ordered opcode layout, and validated
// against gl_cmd_buffer_lib.js at runtime in rive_gl_cmd_buf_init().
static const uint32_t kProtocolMarker[2] = {kProtocolMagic, compute_protocol_hash()};

// Shared state words registered once at module init with JS ($RiveGLCmdBuf):
//   [0] len            : queued 32-bit word count in g_cmdBuf (0..kCmdBufCapacity)
//   [1] currentContext : active Emscripten WebGL context handle, mirrored by
//                        GL.makeContextCurrent / GL.deleteContext
//   [2] immediateFlush : diagnostic toggle (0 = batched, non-zero = flush every op)
static int32_t g_cmdState[3] = {0, 0, 0};
static int32_t g_cmdBuf[kCmdBufCapacity];

__attribute__((constructor)) void init_gl_cmd_buffer()
{
    rive_gl_cmd_buf_init(g_cmdState, g_cmdBuf, kProtocolMarker);
}

// Opcodes are generated directly from gl_cmd_ops.def in declaration order;
// gl_cmd_buffer_lib.js reads the same file at link time to build the JS switch.
enum GlCmdOp : int32_t
{
    OP_NONE = 0,
#define GL_CMD_OP(ENUM, cName, jsMethod, cParams, emitArgs, jsReads) OP_##ENUM,
#define GL_CMD_CUSTOM_OP(ENUM, cName, fallbackAllowed, wireLayout) OP_##ENUM,
#define GL_CMD_DIRECT_WRAP(cName)
#define GL_CMD_EM_JS_BARRIER(cName)
#define GL_CMD_JS_DRAIN(cName)
#include "gl_cmd_ops.def"
#undef GL_CMD_OP
#undef GL_CMD_CUSTOM_OP
#undef GL_CMD_DIRECT_WRAP
#undef GL_CMD_EM_JS_BARRIER
#undef GL_CMD_JS_DRAIN
};

inline void ensure_space(int32_t words)
{
    if (g_cmdState[0] + words > kCmdBufCapacity)
    {
        rive_gl_cmd_buf_flush();
    }
}

inline void maybe_immediate_flush()
{
    if (__builtin_expect(g_cmdState[2] != 0, 0))
    {
        rive_gl_cmd_buf_flush();
    }
}

// Each GL argument occupies one 32-bit word; JS reads it back as signed, unsigned
// or float to match the WebGL2 signature.
inline int32_t to_word(GLfloat v)
{
    int32_t bits;
    memcpy(&bits, &v, sizeof(bits));
    return bits;
}
inline int32_t to_word(const void* p) { return (int32_t)(uintptr_t)p; }
template <typename T> inline int32_t to_word(T v) { return (int32_t)v; }

template <typename... Args> inline void emit(GlCmdOp op, Args... args)
{
    constexpr int32_t kWords = 1 + sizeof...(Args);
    ensure_space(kWords);
    int32_t* out = g_cmdBuf + g_cmdState[0];
    *out++ = op;
    ((*out++ = to_word(args)), ...);
    g_cmdState[0] += kWords;
    maybe_immediate_flush();
}
} // namespace

extern "C" {

void rive_gl_cmd_buf_flush(void)
{
    if (g_cmdState[0] > 0)
    {
        rive_gl_flush_cmd_buf();
    }
}

// ---------------------------------------------------------------------------
// Fixed-arity batched GLES3 wrappers (generated from gl_cmd_ops.def and
// type-checked against <GLES3/gl3.h> at compile time).
// ---------------------------------------------------------------------------
#define GL_CMD_UNPACK(...) __VA_ARGS__
#define GL_CMD_OP(ENUM, cName, jsMethod, cParams, emitArgs, jsReads)            \
    void __wrap_##cName cParams { emit(OP_##ENUM, GL_CMD_UNPACK emitArgs); }    \
    static_assert(std::is_same_v<decltype(&__wrap_##cName), decltype(&cName)>,  \
                  #cName " wrapper signature does not match <GLES3/gl3.h>");
#define GL_CMD_CUSTOM_OP(ENUM, cName, fallbackAllowed, wireLayout)
#define GL_CMD_DIRECT_WRAP(cName)
#define GL_CMD_EM_JS_BARRIER(cName)
#define GL_CMD_JS_DRAIN(cName)
#include "gl_cmd_ops.def"
#undef GL_CMD_UNPACK
#undef GL_CMD_OP
#undef GL_CMD_CUSTOM_OP
#undef GL_CMD_DIRECT_WRAP
#undef GL_CMD_EM_JS_BARRIER
#undef GL_CMD_JS_DRAIN

// ---------------------------------------------------------------------------
// Custom batched ops (0-arg, Emscripten side-table updates, inline arrays,
// and WebGL2 extension ops).
// ---------------------------------------------------------------------------

void __wrap_glFlush(void) { emit(OP_FLUSH); }
static_assert(std::is_same_v<decltype(&__wrap_glFlush), decltype(&glFlush)>,
              "glFlush wrapper signature does not match <GLES3/gl3.h>");

void __wrap_glUseProgram(GLuint program) { emit(OP_USE_PROGRAM, program); }
static_assert(std::is_same_v<decltype(&__wrap_glUseProgram), decltype(&glUseProgram)>,
              "glUseProgram wrapper signature does not match <GLES3/gl3.h>");

void __wrap_glBindBuffer(GLenum target, GLuint buffer) { emit(OP_BIND_BUFFER, target, buffer); }
static_assert(std::is_same_v<decltype(&__wrap_glBindBuffer), decltype(&glBindBuffer)>,
              "glBindBuffer wrapper signature does not match <GLES3/gl3.h>");

void __wrap_glPixelStorei(GLenum pname, GLint param) { emit(OP_PIXEL_STOREI, pname, param); }
static_assert(std::is_same_v<decltype(&__wrap_glPixelStorei), decltype(&glPixelStorei)>,
              "glPixelStorei wrapper signature does not match <GLES3/gl3.h>");

extern void __real_glInvalidateFramebuffer(GLenum target,
                                           GLsizei numAttachments,
                                           const GLenum* attachments);
void __wrap_glInvalidateFramebuffer(GLenum target,
                                    GLsizei numAttachments,
                                    const GLenum* attachments)
{
    if (numAttachments < 0 || numAttachments > kMaxInlineListArgs ||
        (numAttachments > 0 && attachments == nullptr))
    {
        // JS wrapper for glInvalidateFramebuffer drains g_cmdBuf inline.
        __real_glInvalidateFramebuffer(target, numAttachments, attachments);
        return;
    }
    int32_t words = 3 + numAttachments;
    ensure_space(words);
    int32_t* out = g_cmdBuf + g_cmdState[0];
    *out++ = OP_INVALIDATE_FRAMEBUFFER;
    *out++ = static_cast<int32_t>(target);
    *out++ = numAttachments;
    for (GLsizei k = 0; k < numAttachments; ++k)
    {
        *out++ = static_cast<int32_t>(attachments[k]);
    }
    g_cmdState[0] += words;
    maybe_immediate_flush();
}
static_assert(
    std::is_same_v<decltype(&__wrap_glInvalidateFramebuffer), decltype(&glInvalidateFramebuffer)>,
    "glInvalidateFramebuffer wrapper signature does not match <GLES3/gl3.h>");

extern void __real_glDrawBuffers(GLsizei n, const GLenum* bufs);
void __wrap_glDrawBuffers(GLsizei n, const GLenum* bufs)
{
    if (n < 0 || n > kMaxInlineListArgs || (n > 0 && bufs == nullptr))
    {
        // JS wrapper for glDrawBuffers drains g_cmdBuf inline.
        __real_glDrawBuffers(n, bufs);
        return;
    }
    int32_t words = 2 + n;
    ensure_space(words);
    int32_t* out = g_cmdBuf + g_cmdState[0];
    *out++ = OP_DRAW_BUFFERS;
    *out++ = n;
    for (GLsizei k = 0; k < n; ++k)
    {
        *out++ = static_cast<int32_t>(bufs[k]);
    }
    g_cmdState[0] += words;
    maybe_immediate_flush();
}
static_assert(std::is_same_v<decltype(&__wrap_glDrawBuffers), decltype(&glDrawBuffers)>,
              "glDrawBuffers wrapper signature does not match <GLES3/gl3.h>");

void __wrap_provokingVertexWEBGL(EMSCRIPTEN_WEBGL_CONTEXT_HANDLE gl, GLenum provokeMode)
{
    emit(OP_PROVOKING_VERTEX_WEBGL, gl, provokeMode);
}

void __wrap_framebufferTexturePixelLocalStorageWEBGL(EMSCRIPTEN_WEBGL_CONTEXT_HANDLE gl,
                                                     GLint plane,
                                                     GLuint backingtexture,
                                                     GLint level,
                                                     GLint layer,
                                                     GLenum usage)
{
    emit(OP_PLS_FRAMEBUFFER_TEXTURE, gl, plane, backingtexture, level, layer, usage);
}

void __wrap_framebufferPixelLocalClearValuefvWEBGL(EMSCRIPTEN_WEBGL_CONTEXT_HANDLE gl,
                                                   GLint plane,
                                                   float r,
                                                   float g,
                                                   float b,
                                                   float a)
{
    emit(OP_PLS_CLEAR_VALUE_FV, gl, plane, r, g, b, a);
}

extern void __real_beginPixelLocalStorageWEBGL(EMSCRIPTEN_WEBGL_CONTEXT_HANDLE gl,
                                               uint32_t n,
                                               uint32_t loadopsIdx);
void __wrap_beginPixelLocalStorageWEBGL(EMSCRIPTEN_WEBGL_CONTEXT_HANDLE gl,
                                        uint32_t n,
                                        uint32_t loadopsIdx)
{
    if (n > static_cast<uint32_t>(kMaxInlineListArgs) ||
        (n > 0 && (loadopsIdx == 0 || loadopsIdx > (UINT32_MAX >> 2) - n)))
    {
        rive_gl_cmd_buf_flush();
        __real_beginPixelLocalStorageWEBGL(gl, n, loadopsIdx);
        return;
    }
    const uint32_t* ops =
        n > 0 ? reinterpret_cast<const uint32_t*>(static_cast<uintptr_t>(loadopsIdx) *
                                                  sizeof(uint32_t))
              : nullptr;
    int32_t words = 3 + static_cast<int32_t>(n);
    ensure_space(words);
    int32_t* out = g_cmdBuf + g_cmdState[0];
    *out++ = OP_PLS_BEGIN;
    *out++ = static_cast<int32_t>(gl);
    *out++ = static_cast<int32_t>(n);
    for (uint32_t k = 0; k < n; ++k)
    {
        *out++ = static_cast<int32_t>(ops[k]);
    }
    g_cmdState[0] += words;
    maybe_immediate_flush();
}

extern void __real_endPixelLocalStorageWEBGL(EMSCRIPTEN_WEBGL_CONTEXT_HANDLE gl,
                                             uint32_t n,
                                             uint32_t storeopsIdx);
void __wrap_endPixelLocalStorageWEBGL(EMSCRIPTEN_WEBGL_CONTEXT_HANDLE gl,
                                      uint32_t n,
                                      uint32_t storeopsIdx)
{
    if (n > static_cast<uint32_t>(kMaxInlineListArgs) ||
        (n > 0 && (storeopsIdx == 0 || storeopsIdx > (UINT32_MAX >> 2) - n)))
    {
        rive_gl_cmd_buf_flush();
        __real_endPixelLocalStorageWEBGL(gl, n, storeopsIdx);
        return;
    }
    const uint32_t* ops =
        n > 0 ? reinterpret_cast<const uint32_t*>(static_cast<uintptr_t>(storeopsIdx) *
                                                  sizeof(uint32_t))
              : nullptr;
    int32_t words = 3 + static_cast<int32_t>(n);
    ensure_space(words);
    int32_t* out = g_cmdBuf + g_cmdState[0];
    *out++ = OP_PLS_END;
    *out++ = static_cast<int32_t>(gl);
    *out++ = static_cast<int32_t>(n);
    for (uint32_t k = 0; k < n; ++k)
    {
        *out++ = static_cast<int32_t>(ops[k]);
    }
    g_cmdState[0] += words;
    maybe_immediate_flush();
}

// ---------------------------------------------------------------------------
// Direct pure-WASM wrapper: GL.makeContextCurrent / GL.deleteContext mirror
// the active handle into g_cmdState[1], eliminating WASM->JS crossings on
// emscripten_webgl_get_current_context().
// ---------------------------------------------------------------------------

EMSCRIPTEN_WEBGL_CONTEXT_HANDLE __wrap_emscripten_webgl_get_current_context(void)
{
    return static_cast<EMSCRIPTEN_WEBGL_CONTEXT_HANDLE>(g_cmdState[1]);
}
static_assert(std::is_same_v<decltype(&__wrap_emscripten_webgl_get_current_context),
                             decltype(&emscripten_webgl_get_current_context)>,
              "emscripten_webgl_get_current_context wrapper signature mismatch");

// ---------------------------------------------------------------------------
// Flush barriers for the 3 non-batched GL-touching EM_JS functions.
// (All Emscripten libwebgl/libwebgl2/libhtml5_webgl functions drain inline on
// the JS side in gl_cmd_buffer_lib.js; -Wl,--fatal-warnings catches any EM_JS
// signature drift at link time.)
// ---------------------------------------------------------------------------

extern bool __real_enable_WEBGL_shader_pixel_local_storage_coherent(
    EMSCRIPTEN_WEBGL_CONTEXT_HANDLE gl);
bool __wrap_enable_WEBGL_shader_pixel_local_storage_coherent(EMSCRIPTEN_WEBGL_CONTEXT_HANDLE gl)
{
    rive_gl_cmd_buf_flush();
    return __real_enable_WEBGL_shader_pixel_local_storage_coherent(gl);
}

extern bool __real_enable_WEBGL_provoking_vertex(EMSCRIPTEN_WEBGL_CONTEXT_HANDLE gl);
bool __wrap_enable_WEBGL_provoking_vertex(EMSCRIPTEN_WEBGL_CONTEXT_HANDLE gl)
{
    rive_gl_cmd_buf_flush();
    return __real_enable_WEBGL_provoking_vertex(gl);
}

extern void __real_upload_image(EMSCRIPTEN_WEBGL_CONTEXT_HANDLE gl, uint32_t imageID);
void __wrap_upload_image(EMSCRIPTEN_WEBGL_CONTEXT_HANDLE gl, uint32_t imageID)
{
    rive_gl_cmd_buf_flush();
    __real_upload_image(gl, imageID);
}

} // extern "C"

#endif // RIVE_GL_CMD_BUFFER
