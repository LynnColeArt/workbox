import type { NextConfig } from "next";

const linuxPackage = process.env.WORKBOX_LINUX_PACKAGE === "1";
const nextConfig: NextConfig = {
  ...(linuxPackage ? {
    output: "standalone",
    generateBuildId: async () => {
      const id = process.env.WORKBOX_PACKAGE_SOURCE;
      if (!id || !/^[a-f0-9]{40,64}$/.test(id)) throw new Error("Workbox Linux packaging requires a source ID");
      return id;
    },
  } : {}),
  cacheComponents: true,
  partialPrefetching: true,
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
