import { defineConfig } from "vite";
export default defineConfig({
  base: "./",
  build: {
    rollupOptions: {
      input: {
        popup: "popup.html",
        sidepanel: "sidepanel.html",
        tasks: "tasks.html",
        offscreen: "offscreen.html",
        background: "src/background.ts",
        content: "src/content.ts",
        "bili-page": "src/bili-page.ts",
      },
      output: {
        entryFileNames: "[name].js",
        chunkFileNames: "chunks/[name]-[hash].js",
      },
    },
    target: "es2022",
  },
  worker: { format: "es" },
});
