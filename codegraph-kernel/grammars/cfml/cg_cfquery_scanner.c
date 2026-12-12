/*
 * The cfquery external scanner as the native kernel compiles it:
 * cfquery/src/scanner.c and the common/scanner.h it includes, unchanged (the
 * bytes the shipped wasm is built from), with the wide-character functions
 * they call answering as the wasm runtime's do (cg_wctype.h). Native build
 * only.
 */
#include "cg_wctype.h"
#include "cfquery/src/scanner.c"
