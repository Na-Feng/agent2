import type { NextConfig } from "next";
import path from "node:path";

const nextConfig: NextConfig = {
  turbopack: {
    // 消除 "inferred workspace root" 警告并允许 @backend / @raeval 指向 web 外的 ../src / ../rag_eval
    // root 需包含 web + 共享源码，故设为仓库根（web 的上一级）
    root: path.resolve(process.cwd(), ".."),
  },
};

export default nextConfig;
