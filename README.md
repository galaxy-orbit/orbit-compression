# @galaxy-stack/orbit-compression

[![npm version](https://img.shields.io/npm/v/@galaxy-stack/orbit-compression.svg)](https://www.npmjs.com/package/@galaxy-stack/orbit-compression)
[![docs](https://img.shields.io/badge/docs-galaxy--orbit--framework.vercel.app-blue)](https://galaxy-orbit-framework.vercel.app)

Part of the [Orbit framework](https://github.com/galaxy-orbit/packages) — a NestJS-style backend framework for [Bun](https://bun.sh).
HTTP response compression middleware for Orbit using Bun's native `node:zlib`
(native C zlib + brotli). Negotiates `br`, `gzip` and `deflate` from the
client's `Accept-Encoding` header, respects a size threshold, skips
non-compressible responses, and sets `Content-Encoding`, `Content-Length` and
`Vary: Accept-Encoding`.

Both buffered compression (default) and streaming compression
(`stream: true`, piping the response body through native zlib transforms)
are supported.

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

### Streaming mode

For large or unknown-length responses, opt into streaming compression:

```typescript
app.use(createCompressionMiddleware({ stream: true }));
// or
app.use(new CompressionMiddleware({ stream: true }));
```

In streaming mode the response body is piped through
`createGzip()` / `createDeflate()` / `createBrotliCompress()` instead of being
buffered in memory:

- `Content-Length` is removed from the response because the compressed size is
  unknown until the stream ends (the server sends a chunked response; brotli
  output small enough to fit one chunk may get a server-assigned length equal
  to the compressed byte count).
- The `threshold` is only applied when the upstream response declares a known
  `Content-Length`. Unknown-length streams are always compressed. Use the
  `filter` option for size/path decisions on unknown-length streams.
- Empty streams/bodies are left untouched (no `Content-Encoding`).
- Upstream stream errors propagate to the consumer when the response body is
  read; client cancellation tears down the zlib pipeline and cancels the
  upstream stream. Neither produces unhandled rejections.
- A custom `compress` function cannot operate incrementally, so when `compress`
  is provided the middleware falls back to the buffered path (honouring the
  custom compressor and restoring `Content-Length`).
- `filter`, encoding negotiation (including `q=0`), `gzipLevel`,
  `brotliQuality` and `Vary` merging behave exactly as in buffered mode.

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
| `stream` | `boolean` | `false` | Stream the body through native zlib transforms instead of buffering. See [Streaming mode](#streaming-mode). |
| `compress` | `(body, encoding) => Uint8Array \| Promise<Uint8Array>` | zlib | Custom compressor (e.g. tune or test). When set, uses the buffered path. |

## What gets compressed

- `text/*` (`text/html`, `text/plain`, `text/css`, …)
- `application/json`, `application/javascript`, `application/xml`, `application/xhtml+xml`, `application/rss+xml`, `application/atom+xml`, `application/wasm`, `application/graphql-response+json`
- `image/svg+xml`, `font/ttf`, `font/otf`

Skipped automatically: responses that already have `Content-Encoding`,
`Cache-Control: no-transform`, status 204/304, `HEAD` requests, empty bodies,
non-compressible content types (images/video/octet-stream), and responses
without `Accept-Encoding`.

In streaming mode: responses without a body, empty streams, and streams whose
declared `Content-Length` is below `threshold` are skipped. In buffered mode
the threshold is applied to the buffered body length.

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
- Streaming mode works with Web `ReadableStream` response bodies, Node
  `Readable` bodies wrapped with `Readable.toWeb`, and Orbit controller
  responses (which are buffered into a `Response` before middleware runs).
- Streaming mode is not a replacement for backpressure-aware pipelines when the
  upstream is already streaming: the middleware primes the first chunk to detect
  empty bodies, then pipes through zlib with normal Node stream backpressure.
- A custom `compress` function always uses the buffered path; there is no
  partial streaming for custom compressors.

## License

MIT
