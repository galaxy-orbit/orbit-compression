# @galaxy-stack/orbit-compression

[![npm version](https://img.shields.io/npm/v/@galaxy-stack/orbit-compression.svg)](https://www.npmjs.com/package/@galaxy-stack/orbit-compression)
[![docs](https://img.shields.io/badge/docs-galaxy--orbit--framework.vercel.app-blue)](https://galaxy-orbit-framework.vercel.app)

Part of the [Orbit framework](https://github.com/galaxy-orbit/packages) — a NestJS-style backend framework for [Bun](https://bun.sh).
HTTP response compression middleware for Orbit using Bun's native `node:zlib`
(native C zlib + brotli). Negotiates `br`, `gzip` and `deflate` from the
client's `Accept-Encoding` header, respects a size threshold, skips
non-compressible responses, and sets `Content-Encoding`, `Content-Length` and
`Vary: Accept-Encoding`.

## Installation

```bash
bun add @galaxy-stack/orbit-compression
```

## Usage

```typescript
import { OrbitFactory, Module, Controller, Get } from '@galaxy-stack/orbit-core';
import { createCompressionMiddleware } from '@galaxy-stack/orbit-compression';

@Controller()
class AppController {
  @Get('/json')
  getJson() {
    return { data: 'x'.repeat(10_000) };
  }
}

@Module({ controllers: [AppController] })
class AppModule {}

const app = await OrbitFactory.create(AppModule);
app.use(createCompressionMiddleware({ threshold: 1024 }));
await app.listen(3000);
```

Or as a class middleware (usable with `MiddlewareConsumer` / `NestModule`):

```typescript
import { CompressionMiddleware } from '@galaxy-stack/orbit-compression';
app.use(new CompressionMiddleware({ threshold: 1024 }));
```

```bash
# Verify
curl -H 'Accept-Encoding: br' -sI http://localhost:3000/json
# content-encoding: br
# vary: Accept-Encoding
```

## Options

| Option | Type | Default | Description |
|---|---|---|---|
| `threshold` | `number` | `1024` | Minimum body size in bytes before compressing. |
| `encodings` | `('br' \| 'gzip' \| 'deflate')[]` | `['br', 'gzip', 'deflate']` | Server preference order. Client `q` values override order only when they differ; server order breaks ties. `q=0` explicitly rejects an encoding. |
| `gzipLevel` | `number` | `6` | zlib level (0–9) for gzip and deflate. |
| `brotliQuality` | `number` | `4` | Brotli quality (0–11). |
| `filter` | `(request, response) => boolean` | content-type + status + cache-control check | Return `false` to skip compression. |
| `compress` | `(body, encoding) => Uint8Array \| Promise<Uint8Array>` | zlib | Custom compressor (e.g. tune or test). |

## What gets compressed

- `text/*` (`text/html`, `text/plain`, `text/css`, …)
- `application/json`, `application/javascript`, `application/xml`, `application/xhtml+xml`, `application/rss+xml`, `application/atom+xml`, `application/wasm`, `application/graphql-response+json`
- `image/svg+xml`, `font/ttf`, `font/otf`

Skipped automatically: responses that already have `Content-Encoding`,
`Cache-Control: no-transform`, status 204/304, `HEAD` requests, empty bodies,
non-compressible content types (images/video/octet-stream), and responses
without `Accept-Encoding`.

## API

```typescript
export function createCompressionMiddleware(options?: CompressionOptions): (request: Request, next: () => Promise<Response>) => Promise<Response>
export const compression: typeof createCompressionMiddleware
export class CompressionMiddleware { constructor(options?: CompressionOptions); use(request, next): Promise<Response> }
export function parseAcceptEncoding(header: string | null): Map<string, number>
export function selectEncoding(acceptEncoding: string | null, encodings?: CompressionEncoding[]): CompressionEncoding | undefined
export function isCompressibleContentType(contentType: string | null): boolean
export type { CompressionEncoding, CompressionOptions }
```

## Notes

- Uses `node:zlib` (native in Bun, no userland JS dependency) and runs in
  worker-friendly async zlib calls.
- For high-throughput servers where CPU is the bottleneck, prefer `gzip` only
  or raise `threshold` — Brotli quality 4 is a good balance; quality 11 is
  slow.
- Compression happens after the route handler, so it composes with CORS,
  security headers and static file middleware.
- If you need streaming compression for very large responses, use
  `CompressionStream` / `Bun.gzipSync` in a custom middleware instead.

## License

MIT
