import type { Metadata, Viewport } from "next";
import { Toaster } from "sonner";
import { AppDialogHost } from "@/components/AppDialog";
import { AppearanceProvider } from "@/components/AppearanceProvider";
import { IconStyleProvider } from "@/components/ui/IconStyle";
import "./globals.css";

export const metadata: Metadata = {
  title: "荐智·企业AI",
  description: "开门荐智，工作省事",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN" className="h-full antialiased">
      {/* data-appearance 是外观配置的作用域锚点：
          默认主题走 :root，未来可按租户写 body[data-appearance="xxx"]{...} 覆盖 */}
      <body className="h-full overflow-hidden" data-appearance="default" suppressHydrationWarning>
        {/* 外观配置中心入口：不传 config 时不输出任何样式，全部走 tokens.css 默认值 */}
        <AppearanceProvider />
        {/* 全站图标设置：风格 / 粗细 / 动效 / 尺寸
            默认值在 IconStyle.tsx，运行时可在「设置 → 外观」里调整并持久化 */}
        <IconStyleProvider>
          {children}
          <Toaster position="top-right" richColors />
          <AppDialogHost />
        </IconStyleProvider>
      </body>
    </html>
  );
}
