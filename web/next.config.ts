import type { NextConfig } from "next";

// kubai-icons 官方 */dynamic 装载器内含 5345 个静态 import()，会把全量图标拉进构建图
//（5300+ chunk，构建从约 1 分钟膨胀到 8 分钟）。替换为运行时按名加载的装载器，
// 图标文件由 scripts/copy-kubai-icons.mjs 复制到 public/kubai-icons（见 src/lib/kubai-loaders/）。
const kubaiDynamicAlias = {
  "kubai-icons/line/dynamic": "./src/lib/kubai-loaders/line.ts",
  "kubai-icons/duotone/dynamic": "./src/lib/kubai-loaders/duotone.ts",
  "kubai-icons/dynamic": "./src/lib/kubai-loaders/layered.ts",
};

const nextConfig: NextConfig = {
  output: "standalone",
  allowedDevOrigins: ["192.168.110.27", "*.local"],
  turbopack: {
    resolveAlias: { ...kubaiDynamicAlias },
  },
  webpack: (config) => {
    Object.assign(config.resolve.alias, kubaiDynamicAlias);
    return config;
  },
  async headers() {
    return [
      {
        // HTML 文档不缓存：静态预渲染页面默认带 s-maxage=31536000，
        // 手机/代理缓存旧 HTML 会导致新功能（如移动模式）长期不生效
        source: "/((?!_next/static|_next/image|favicon|icon.png|apple-icon.png).*)",
        headers: [
          { key: "Cache-Control", value: "public, max-age=0, must-revalidate" },
        ],
      },
    ];
  },
  async rewrites() {
    const mainUrl = process.env.MAIN_BACKEND_URL || 'http://localhost:1111';
    return [
      // NestJS backend API
      { source: '/api/:path*', destination: `${mainUrl}/api/:path*` },
      // Socket.IO (default path)
      { source: '/socket.io/:path*', destination: `${mainUrl}/socket.io/:path*` },
      // KB direct access (file download) — kbs 已并入主台，转发到主台知识库 API
      { source: '/kb-api/:path*', destination: `${mainUrl}/api/kb/:path*` },
    ];
  },
};

export default nextConfig;
