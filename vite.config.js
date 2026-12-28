import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from "path"
import { downloaderPlugin } from "./server/downloader.js"

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), downloaderPlugin()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
})
