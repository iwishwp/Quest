import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import net, { type Socket } from 'node:net';
import path from 'node:path';
import { URL } from 'node:url';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
};

export interface UiBridgeServerOptions {
  daemonBaseUrl: string;
  webDistDir: string;
  webDevUrl?: string;
  host?: string;
  port?: number;
}

export interface RunningUiBridgeServer {
  baseUrl: string;
  port: number;
  close(): Promise<void>;
}

function isLoopbackAddress(addr?: string): boolean {
  if (!addr) return false;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function sendPlainError(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(message);
}

function proxyHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  targetOrigin: URL,
): void {
  const upstreamUrl = new URL(req.url ?? '/', targetOrigin);
  const headers: http.OutgoingHttpHeaders = { ...req.headers };
  headers.host = upstreamUrl.host;

  const proxyReq = http.request(
    {
      protocol: upstreamUrl.protocol,
      hostname: upstreamUrl.hostname,
      port: upstreamUrl.port || (upstreamUrl.protocol === 'https:' ? 443 : 80),
      method: req.method,
      path: `${upstreamUrl.pathname}${upstreamUrl.search}`,
      headers,
    },
    (proxyRes) => {
      res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
      proxyRes.pipe(res);
    },
  );

  proxyReq.on('error', (err) => {
    sendPlainError(res, 502, `Upstream unavailable: ${err.message}`);
  });

  req.pipe(proxyReq);
}

function proxyUpgradeSocket(
  req: IncomingMessage,
  clientSocket: Socket,
  head: Buffer,
  targetOrigin: URL,
): void {
  const port = Number(targetOrigin.port || (targetOrigin.protocol === 'https:' ? 443 : 80));
  const upstream = net.connect(port, targetOrigin.hostname, () => {
    const rawHeaders: string[] = [];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const key = req.rawHeaders[i];
      const val = req.rawHeaders[i + 1];
      if (key.toLowerCase() === 'host') {
        rawHeaders.push(`Host: ${targetOrigin.host}`);
      } else {
        rawHeaders.push(`${key}: ${val}`);
      }
    }
    const requestLine = `${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/${req.httpVersion}\r\n`;
    upstream.write(`${requestLine}${rawHeaders.join('\r\n')}\r\n\r\n`);
    if (head.length > 0) {
      upstream.write(head);
    }
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  });

  const cleanup = () => {
    if (!clientSocket.destroyed) clientSocket.destroy();
    if (!upstream.destroyed) upstream.destroy();
  };

  upstream.on('error', cleanup);
  clientSocket.on('error', cleanup);
  upstream.on('close', () => {
    if (!clientSocket.destroyed) clientSocket.end();
  });
  clientSocket.on('close', () => {
    if (!upstream.destroyed) upstream.end();
  });
}

function resolveStaticFilePath(webDistDir: string, rawPathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return null;
  }
  const normalizedRoot = path.resolve(webDistDir);
  const relativePath = decoded.replace(/^\/+/, '');
  const candidate = path.resolve(normalizedRoot, relativePath || 'index.html');
  if (candidate !== normalizedRoot && !candidate.startsWith(normalizedRoot + path.sep)) {
    return null;
  }
  return candidate;
}

function serveStaticFile(
  req: IncomingMessage,
  res: ServerResponse,
  webDistDir: string,
  pathname: string,
): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendPlainError(res, 405, 'Method Not Allowed');
    return;
  }

  let filePath = resolveStaticFilePath(webDistDir, pathname);
  if (!filePath) {
    sendPlainError(res, 400, 'Invalid path');
    return;
  }

  let stat: fs.Stats | null = null;
  try {
    stat = fs.statSync(filePath);
    if (stat.isDirectory()) {
      filePath = path.join(filePath, 'index.html');
      stat = fs.statSync(filePath);
    }
  } catch {
    // SPA fallback for extensionless client routes
    if (!path.extname(pathname)) {
      const indexFile = path.join(path.resolve(webDistDir), 'index.html');
      try {
        stat = fs.statSync(indexFile);
        filePath = indexFile;
      } catch {
        stat = null;
      }
    }
  }

  if (!stat || !stat.isFile()) {
    sendPlainError(res, 404, 'Not Found');
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': stat.size,
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => {
    sendPlainError(res, 500, 'Failed to read static asset');
  });
  stream.pipe(res);
}

/**
 * Local loopback HTTP/WebSocket bridge server for Electron:
 * - Serves existing `apps/web/dist` (or proxies to Vite dev server when configured)
 * - Proxies `/api/*` and `/ws` transparently to the isolated Quest Daemon
 * This allows Electron to reuse `apps/web` verbatim with zero Web UI changes.
 */
export async function startUiBridgeServer(
  opts: UiBridgeServerOptions,
): Promise<RunningUiBridgeServer> {
  const host = opts.host ?? '127.0.0.1';
  const port = opts.port ?? 0;
  const daemonOrigin = new URL(opts.daemonBaseUrl);
  const webDevOrigin = opts.webDevUrl ? new URL(opts.webDevUrl) : null;
  const activeSockets = new Set<Socket>();

  const server = http.createServer((req, res) => {
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      sendPlainError(res, 403, 'Loopback access only');
      return;
    }

    const reqUrl = new URL(req.url ?? '/', `http://${host}`);
    if (reqUrl.pathname === '/api' || reqUrl.pathname.startsWith('/api/')) {
      proxyHttpRequest(req, res, daemonOrigin);
      return;
    }

    if (webDevOrigin) {
      proxyHttpRequest(req, res, webDevOrigin);
      return;
    }

    serveStaticFile(req, res, opts.webDistDir, reqUrl.pathname);
  });

  server.on('connection', (socket) => {
    activeSockets.add(socket);
    socket.on('close', () => {
      activeSockets.delete(socket);
    });
  });

  server.on('upgrade', (req, socket, head) => {
    const netSocket = socket as Socket;
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      netSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      netSocket.destroy();
      return;
    }

    const reqUrl = new URL(req.url ?? '/', `http://${host}`);
    if (reqUrl.pathname === '/ws') {
      proxyUpgradeSocket(req, netSocket, head, daemonOrigin);
      return;
    }
    if (webDevOrigin) {
      proxyUpgradeSocket(req, netSocket, head, webDevOrigin);
      return;
    }
    netSocket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    netSocket.destroy();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind UI bridge server to a TCP port');
  }

  return {
    baseUrl: `http://${host}:${addr.port}`,
    port: addr.port,
    close: async () => {
      for (const socket of activeSockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
