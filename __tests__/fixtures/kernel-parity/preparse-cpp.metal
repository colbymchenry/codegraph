#include <metal_stdlib>
using namespace metal;

struct VertexIn {
  float3 position [[attribute(0)]];
  float2 uv [[attribute(1)]];
};

struct VertexOut {
  float4 position [[position]];
  float2 uv;
};

vertex VertexOut vertex_main(VertexIn in [[stage_in]],
                             constant Uniforms &u [[buffer(1)]],
                             uint vid [[vertex_id]]) {
  VertexOut out;
  out.position = u.mvp * float4(in.position, 1.0);
  out.uv = in.uv;
  return out;
}

fragment float4 fragment_main(VertexOut in [[stage_in]],
                              texture2d<float> tex [[texture(0), raster_order_group(0)]]) {
  return tex.sample(sampler(filter::linear), in.uv);
}
