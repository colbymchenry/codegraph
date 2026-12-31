/*
 * The cfml (tag) external scanner as the native kernel compiles it:
 * cfml/src/scanner.c, unchanged (the bytes the shipped wasm is built from),
 * with the wide-character functions it calls (through common/scanner.h)
 * answering as the wasm runtime's do (cg_wctype.h). Native build only.
 */
#include "cg_wctype.h"
#include "cfml/src/scanner.c"
