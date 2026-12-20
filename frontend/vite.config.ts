import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { readFile, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), {
    name: 'local-labels',
    configureServer(server) {
      server.middlewares.use('/local-labels', async (req, res) => {
        const host = req.headers.host ?? ''
        const peer = req.socket.remoteAddress ?? ''
        if (req.method !== 'POST' || req.headers['x-labels-request'] !== '1' ||
            !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer) ||
            !/^(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(host) ||
            req.headers.origin !== 'http://' + host) {
          res.writeHead(403).end()
          return
        }
        try {
          let path = ''
          req.setEncoding('utf8')
          for await (const chunk of req) {
            path += chunk
            if (path.length > 4096) throw new Error()
          }
          if (!isAbsolute(path) || /^[\\/]{2}/.test(path) || !/\.csv$/i.test(path)) throw new Error()
          const info = await stat(path)
          if (!info.isFile() || info.size > 32 * 1024 * 1024) throw new Error()
          const csv = await readFile(path, 'utf8')
          if (!/^\uFEFF?run_id,raster_id,class_name\r?\n/.test(csv)) throw new Error()
          res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }).end(csv)
        } catch {
          res.writeHead(400).end()
        }
      })
    },
  }],
})
