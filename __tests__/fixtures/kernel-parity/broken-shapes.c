/* Shapes of a C file whose tree has errors, one per block; each error kept local. */
#include <stdio.h>
#include "local.h"

/** A table read by the functions below. */
static const int MAX_RETRIES = 3;
static const char *NAMES[] = { "a", "b" };

/* An initializer with nothing after `=`. */
int empty_init = ;
int after_empty = 1;

/* A struct member that never ends, then a function pointer member. */
struct ops {
  int x
  void (*fn)(int);
};

static void on_open(int fd) { (void)fd; }
static void on_close(int fd) { (void)fd; }

/* A designated initializer with a missing value. */
static struct ops table = { .x = 1, .fn = on_open, };
static void (*handlers[])(int) = { on_open, &on_close, , };

/* A macro defined in a union body is the union's. */
union value {
#define VALUE_OF(v) ((v).i)
  int i;
  float f;
};

/* K&R definition, then a call that never closes. */
int kr(a, b)
  int a;
  char *b;
{
  return a + MAX_RETRIES;
}

int caller(void) {
  int n = kr(1, "x");
  printf("%d", n;
  return VALUE_OF(*(union value *)0);
}

/* A typedef of a function pointer whose parameter list never closes. */
typedef int (*cb_t)(int;
typedef enum { RED, GREEN = , BLUE } color;

int after_all(void) {
  cb_t cb = 0;
  return caller() + cb(1) + NAMES[0][0];
}
