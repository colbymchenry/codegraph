/*
 * Windows only (build.rs compiles this file for Windows targets alone).
 *
 * The tree-sitter runtime's assertions and the grammars' are live in the
 * kernel (no NDEBUG): a failed one is a bug, and stopping beats carrying on
 * with a corrupt parse. But the C runtime this addon links (the dynamic UCRT)
 * reports a failed assertion with a modal dialog unless it knows it runs in a
 * console program, and node.exe, which carries its own static CRT, never tells
 * it. Inside an indexer or an MCP server nobody sees that dialog and the
 * process blocks behind it for good. With the error mode set to stderr the
 * assertion prints its message there and the process ends (abort()).
 *
 * The mode belongs to the UCRT instance, so it also applies to any other
 * module in the process that links the dynamic UCRT; node.exe itself does
 * not.
 */
#include <stdlib.h>

void cg_crt_errors_to_stderr(void) {
    _set_error_mode(_OUT_TO_STDERR);
}
