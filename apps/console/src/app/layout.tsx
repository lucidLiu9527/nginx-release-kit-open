import type { Metadata } from "next";
import "./globals.css";
import "./wizard.css";
export const metadata: Metadata = {
  title: "Nginx Release Kit · 发布工作台",
  description: "构建、预览、审查、发布与回退你的网页应用。",
};
export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  );
}
