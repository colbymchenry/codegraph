// Every rewrite of C++'s pre-parse hook, at least once (kernel-preparse-parity.test.ts, 3d).
#include <string>
#define FMT_API FMT_VISIBILITY("default")
#define interface struct

typedef NS_ENUM(NSInteger, Kind) {
  KindA,
  KindB
};

const char *kRaw = R"cpp(class FOO_API Hidden {};)cpp";

interface IFoo : public IUnknown {
  virtual void Run() = 0;
};

class PROTOBUF_EXPORT Any final : public Message {
 JSON_PRIVATE_UNLESS_TESTED:
  int hidden_;
 Q_SIGNALS:
  void changed();
 public:
  Any() noexcept
#ifdef JSON_NO_THREAD_LOCAL
      : m_okay(false)
#else
      : m_okay(true)
#endif
  {}
  FORCEINLINE FString GetName() const;
  ENGINE_API virtual void Tick(float DeltaTime);
  void SetMode(UPARAM(ref) int& mode);
  const Descriptor* PROTOBUF_NONNULL descriptor() const;
  void Wait() LOCKS_EXCLUDED(mu_) { cv_.Wait(); }
  ~Any() PROTOBUF_FINAL;
  port::CondVar cv_ GUARDED_BY(mu_);
  UPROPERTY(EditAnywhere, Category = "x")
  float Speed;
  PROTOBUF_FUTURE_ADD_EARLY_NODISCARD absl::string_view name() const { return n_; }
  [[nodiscard]] PROTOBUF_NDEBUG_INLINE Ptr<T> Make(int n);
};

SEC_ATTR UINT32 LostName(VOID) { return 0; }

FMT_BEGIN_NAMESPACE

FMT_API void vprint(std::string fmt);

__global__ void kernel(float* x) { x[0] = 1; }

void launch(float* x) { kernel<<<1, 256>>>(x); }

FMT_END_NAMESPACE
