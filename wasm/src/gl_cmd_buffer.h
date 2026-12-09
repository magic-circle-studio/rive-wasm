#pragma once

#ifdef RIVE_GL_CMD_BUFFER
#ifdef __cplusplus
extern "C" {
#endif
void rive_gl_cmd_buf_flush(void);
#ifdef __cplusplus
}
#endif
#else
static inline void rive_gl_cmd_buf_flush(void) {}
#endif
