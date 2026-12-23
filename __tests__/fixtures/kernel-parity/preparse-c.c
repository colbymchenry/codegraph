/* Every rewrite of C's pre-parse hook, one shape each (kernel-preparse-parity.test.ts). */
#include <glib.h>
#ifdef __cplusplus
extern "C" {
#endif

G_BEGIN_DECLS

typedef NS_ENUM(NSInteger, Kind) {
  KindA,
  KindB
};

#define FMT_API FMT_VISIBILITY("default")
#define verbose(env, fmt, args...) pr(env, fmt, ##args)
#define LONG_DEF \
  __user y

static const char *raw_text = R"x(a "b" )y" )x";

static int __init audit_init(void) { return 0; }
void __user *user_buffer;
int late_value __ro_after_init;
static notrace void tick(void) {}
struct file *opened __free(fput) = NULL;
static void __printf(4, 0) log_it(const char *fmt);

static DEFINE_PER_CPU(struct llist_head, rstat_backlog_list);
static DEFINE_PER_CPU(struct cpuhp_cpu_state, cpuhp_state) = {
	.fail = CPUHP_INVALID,
};

CJSON_PUBLIC(char *) cJSON_Print(const cJSON *item);
REDIS_NO_SANITIZE("bounds")
int sanitized(void) { return 0; }
SEC_ATTR UINT32 LostName(VOID) { return 0; }

__global__ void kernel_fn(float *a) {}

static int callback(int argc UNUSED, const char **argv UNUSED)
{
  auto hb = argc;
  const char *s;
  struct foo *p = container_of(argv, struct foo, member);
  void *q = kzalloc_obj(struct bpf_mount_opts);
  RESET_CONFIG(pidProfile_t, profile,
    .pid = { [PID_ROLL] = 1 },
    .limit = 2,
  );
  ql_foreach(iter, &list, link) {
    visit(iter);
  }
  s = va_arg(ap, const char *);
  kernel_fn<<<1, 256>>>(q);
  if (hb) {
    use(p);
  }
#ifdef FEATURE
  else if (s) {
    use(s);
  }
#endif
  return 0;
}

#ifdef __cplusplus
}
#endif
