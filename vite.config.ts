import { defineConfig } from "vite";

export default defineConfig({
  server: {
    host: "127.0.0.1",
    port: 4310,
    strictPort: true,
    cors: false,
    proxy: {
      "/api": {
        target: `http://127.0.0.1:${process.env.DASHBOARD_PORT ?? 4311}`,
        changeOrigin: false,
      },
    },
  },
});
