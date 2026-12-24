import { defineConfig } from "vite";

const siteBuild = process.env.VITE_SITE_BUILD || "DEV";

export default defineConfig({
  base: "./",
  define: {
    __SITE_BUILD__: JSON.stringify(siteBuild),
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
