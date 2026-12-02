import { defineConfig } from 'vite'

// The Pi's Jaeger sends no CORS headers: the live slides read it through this dev
// server instead (/pi/jaeger/... → http://<demo host>/jaeger/...). Dev server only.
const demoHost = process.env.VITE_DEMO_HOST || '192.168.8.2'

export default defineConfig({
  server: {
    // WSL on /mnt/c gets no inotify events from Windows — poll so HMR works
    watch: { usePolling: !!process.env.WSL_DISTRO_NAME, interval: 300 },
    proxy: {
      '/pi/': { target: `http://${demoHost}`, changeOrigin: true, rewrite: (path) => path.replace(/^\/pi/, '') },
    },
  },
})
