#include <cuda_runtime.h>

__constant__ float kScale[4];

__device__ __forceinline__ float scale(float x) { return x * kScale[0]; }

__global__ void __launch_bounds__(256, 2) step(float* __restrict__ out, const float* in, int n) {
  __shared__ float tile[256];
  int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i < n) tile[threadIdx.x] = scale(in[i]);
  __syncthreads();
  if (i < n) out[i] = tile[threadIdx.x];
}

template <typename T, int B>
__global__ void fill(T* out, T v) { out[threadIdx.x] = v; }

void run(float* out, const float* in, int n, cudaStream_t stream) {
  step<<<(n + 255) / 256, 256, 0, stream>>>(out, in, n);
  fill<float, 256><<<dim3{1, 1, 1}, dim3{256, 1, 1}>>>(out, 1.0f);
  auto body = [=] __device__ (int k) { return k; };
}
