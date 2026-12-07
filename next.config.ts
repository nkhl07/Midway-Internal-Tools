import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Every page in this app is behind sign-in and shows live pipeline data, so
  // nothing is prerendered or cached. Cache Components (the Next 16 default in
  // new projects) is left off to keep pages plain request-time renders.
  cacheComponents: false,
  // pg-boss and pg are server-only and should not be bundled.
  serverExternalPackages: ["pg", "pg-boss"],
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
