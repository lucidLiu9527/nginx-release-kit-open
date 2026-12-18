import type { NextConfig } from "next";
const config: NextConfig = {
  output: "standalone",
  transpilePackages: ["@nginx-release-kit/contracts"],
  poweredByHeader: false,
  devIndicators: false,
  logging: {
    incomingRequests: {
      ignore: [/^\/api\/worker/, /^\/api\/auth/],
    },
  },
};
export default config;
