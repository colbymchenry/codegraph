/*
 * The cfscript external scanner as the native kernel compiles it:
 * cfscript/src/scanner.c, unchanged (the bytes the shipped wasm is built
 * from), with the wide-character functions it calls answering as the wasm
 * runtime's do (cg_wctype.h). Native build only.
 */
#include "cg_wctype.h"
#include "cfscript/src/scanner.c"
