import { promisify } from 'node:util';
import { Readable, pipeline } from 'node:stream';
import {
  gzip,
  deflate,
  brotliCompress,
  createGzip,
  createDeflate,
  createBrotliCompress,
  constants as zlibConstants,
} from 'node:zlib';

const gzipAsync = promisify(gzip);
const deflateAsync = promisify(deflate);
const brotliAsync = promisify(brotliCompress);

export type CompressionEncoding = 'br' | 'gzip' | 'deflate';

export interface CompressionOptions {
  /**
   * Minimum response body size (bytes) before compressing. Responses smaller
   * than this are sent untouched. Default: 1024.
   *
   * In streaming mode (`stream: true`) the threshold can only be applied when
   * the upstream response declares a `Content-Length`. Streams with an unknown
   * length are always compressed (their size cannot be known up front).
   */
  threshold?: number;
  /**
   * Encodings the server may use, in server preference order.
   * Default: ['br', 'gzip', 'deflate'].
   */
  encodings?: CompressionEncoding[];
  /**
   * Compression level: zlib level for gzip/deflate (0-9) and brotli quality
   * (0-11). Default: gzip/deflate 6, brotli 4.
   */
  gzipLevel?: number;
  brotliQuality?: number;
  /**
   * Stream the response body through a native zlib transform instead of
   * buffering it in memory. Default: false (buffered).
   *
   * Streaming removes `Content-Length` (the compressed size is unknown until
   * the stream ends) and works with responses whose length is unknown up front.
   * If a custom `compress` function is provided it takes precedence and the
   * response falls back to the buffered path, because a whole-body compressor
   * cannot operate incrementally.
   */
  stream?: boolean;
  /**
   * Return false to skip compression for a given request/response (e.g. for
   * paths or content types not handled by the default filter).
   */
  filter?: (request: Request, response: Response) => boolean;
  /**
   * Custom compress function, useful for tuning or for tests. Receives the
   * raw body and selected encoding; must return compressed bytes. When set,
   * compression uses the buffered path even if `stream: true`.
   */
  compress?: (body: Uint8Array, encoding: CompressionEncoding) => Promise<Uint8Array> | Uint8Array;
}

const DEFAULT_ENCODINGS: CompressionEncoding[] = ['br', 'gzip', 'deflate'];
const COMPRESSIBLE_TYPES = [
  'text/',
  'application/json',
  'application/javascript',
  'application/x-javascript',
  'application/xml',
  'application/xhtml+xml',
  'application/rss+xml',
  'application/atom+xml',
  'application/wasm',
  'application/graphql-response+json',
  'image/svg+xml',
  'font/ttf',
  'font/otf',
];

/**
 * Parse an Accept-Encoding header into encoding -> quality (0..1).
 * `*` is kept as a wildcard entry.
 */
export function parseAcceptEncoding(header: string | null): Map<string, number> {
  const result = new Map<string, number>();
  if (!header) return result;
  for (const part of header.split(',')) {
    const [rawName, ...params] = part.trim().split(';');
    const name = rawName.trim().toLowerCase();
    if (!name) continue;
    let q = 1;
    for (const param of params) {
      const [key, value] = param.trim().split('=');
      if (key?.trim().toLowerCase() === 'q') {
        const parsed = Number.parseFloat(value);
        q = Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : 0;
      }
    }
    result.set(name, q);
  }
  return result;
}

function qualityOf(accepted: Map<string, number>, encoding: string): number {
  if (accepted.has(encoding)) return accepted.get(encoding)!;
  if (accepted.has('*')) return accepted.get('*')!;
  // Legacy clients send "x-gzip" or "x-deflate".
  if (encoding === 'gzip' && accepted.has('x-gzip')) return accepted.get('x-gzip')!;
  if (encoding === 'deflate' && accepted.has('x-deflate')) return accepted.get('x-deflate')!;
  return 0;
}

/**
 * Choose the best encoding for an Accept-Encoding header.
 *
 * Encoding order is server preference (default br > gzip > deflate), but a
 * client quality value of 0 explicitly rejects an encoding. Returns undefined
 * when the client accepts no supported encoding.
 */
export function selectEncoding(
  acceptEncoding: string | null,
  encodings: CompressionEncoding[] = DEFAULT_ENCODINGS
): CompressionEncoding | undefined {
  const accepted = parseAcceptEncoding(acceptEncoding);
  if (accepted.size === 0) return undefined;
  let best: CompressionEncoding | undefined;
  let bestQ = 0;
  for (const encoding of encodings) {
    const q = qualityOf(accepted, encoding);
    if (q > bestQ) {
      best = encoding;
      bestQ = q;
    }
  }
  return best;
}

/** True when the content type is worth compressing. */
export function isCompressibleContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  const type = contentType.split(';')[0].trim().toLowerCase();
  if (!type) return false;
  return COMPRESSIBLE_TYPES.some((prefix) => (prefix.endsWith('/') ? type.startsWith(prefix) : type === prefix));
}

function defaultFilter(request: Request, response: Response): boolean {
  if (response.status === 204 || response.status === 304) return false;
  if (response.headers.has('content-encoding')) return false;
  if (response.headers.get('cache-control')?.includes('no-transform')) return false;
  return isCompressibleContentType(response.headers.get('content-type'));
}

async function defaultCompress(
  body: Uint8Array,
  encoding: CompressionEncoding,
  options: CompressionOptions
): Promise<Uint8Array> {
  if (encoding === 'br') {
    return brotliAsync(body, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: options.brotliQuality ?? 4,
      },
    });
  }
  if (encoding === 'gzip') {
    return gzipAsync(body, { level: options.gzipLevel ?? 6 });
  }
  return deflateAsync(body, { level: options.gzipLevel ?? 6 });
}

/** Clone response headers, set Content-Encoding and merge Vary without duplicates. */
function applyCompressionHeaders(source: Headers, encoding: CompressionEncoding): Headers {
  const headers = new Headers(source);
  headers.set('content-encoding', encoding);
  headers.delete('content-length');
  const vary = headers.get('vary');
  if (vary) {
    if (!vary.toLowerCase().split(',').map((v) => v.trim()).includes('accept-encoding')) {
      headers.set('vary', vary + ', Accept-Encoding');
    }
  } else {
    headers.set('vary', 'Accept-Encoding');
  }
  return headers;
}

/** Buffered compression: reads the full body, compresses it, sets Content-Length. */
async function compressResponseBuffered(
  request: Request,
  response: Response,
  options: CompressionOptions,
  encoding: CompressionEncoding
): Promise<Response> {
  // Read the body once. Responses left untouched are rebuilt from the buffer so
  // the caller can still consume them (a Response body is single-use).
  const bodyBuffer = await response.arrayBuffer();
  const body = new Uint8Array(bodyBuffer);
  if (body.byteLength === 0) {
    return new Response(null, { status: response.status, statusText: response.statusText, headers: response.headers });
  }

  const threshold = options.threshold ?? 1024;
  if (body.byteLength < threshold) {
    return new Response(body as unknown as BodyInit, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  const compress = options.compress ?? ((raw, enc) => defaultCompress(raw, enc, options));
  const compressed = await compress(body, encoding);

  const headers = applyCompressionHeaders(response.headers, encoding);
  headers.set('content-length', String(compressed.byteLength));

  return new Response(compressed as unknown as BodyInit, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** Create the native zlib transform stream for an encoding. */
function createCompressorStream(encoding: CompressionEncoding, options: CompressionOptions) {
  if (encoding === 'br') {
    return createBrotliCompress({
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: options.brotliQuality ?? 4,
      },
    });
  }
  if (encoding === 'gzip') {
    return createGzip({ level: options.gzipLevel ?? 6 });
  }
  return createDeflate({ level: options.gzipLevel ?? 6 });
}

/** Build a Response whose body errors as soon as it is consumed. */
function erroredResponse(response: Response, error: unknown): Response {
  const err = error instanceof Error ? error : new Error(String(error));
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(err);
    },
  });
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/**
 * Read the first chunk of a Web ReadableStream so empty bodies can be detected
 * before committing to streaming compression. Returns:
 * - `{ kind: 'empty' }` when the stream ends without any bytes,
 * - `{ kind: 'error', error }` when the stream fails before its first byte,
 * - `{ kind: 'stream', stream }` with a replayable stream (first chunk included)
 *   whose cancellation propagates to the original stream.
 */
async function primeBodyStream(
  body: ReadableStream<Uint8Array>
): Promise<
  | { kind: 'empty' }
  | { kind: 'error'; error: unknown }
  | { kind: 'stream'; stream: ReadableStream<Uint8Array> }
> {
  const reader = body.getReader();
  let first: Awaited<ReturnType<typeof reader.read>>;
  try {
    first = await reader.read();
  } catch (error) {
    try {
      reader.releaseLock();
    } catch {
      // Ignore lock release failures on an errored stream.
    }
    return { kind: 'error', error };
  }
  if (first.done) {
    reader.releaseLock();
    return { kind: 'empty' };
  }

  let closed = false;
  const firstChunk = first.value as Uint8Array;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(firstChunk);
    },
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) {
          closed = true;
          controller.close();
          reader.releaseLock();
        } else {
          controller.enqueue(next.value);
        }
      } catch (error) {
        closed = true;
        controller.error(error);
        try {
          reader.releaseLock();
        } catch {
          // Ignore lock release failures.
        }
      }
    },
    async cancel(reason) {
      if (closed) return;
      closed = true;
      try {
        await reader.cancel(reason);
      } catch {
        // Cancelling an already-errored stream can reject; nothing to do.
      }
      try {
        reader.releaseLock();
      } catch {
        // Ignore lock release failures.
      }
    },
  });
  return { kind: 'stream', stream };
}

/**
 * Streaming compression: pipes the Web ReadableStream body through native zlib
 * and returns a new Response backed by the compressed stream. Content-Length is
 * dropped (the compressed size is unknown until the stream ends). Empty streams
 * are left untouched (no Content-Encoding), matching the buffered path.
 */
async function compressResponseStreaming(
  request: Request,
  response: Response,
  options: CompressionOptions,
  encoding: CompressionEncoding
): Promise<Response> {
  // The threshold is only meaningful when the upstream length is known. An
  // unknown-length stream is compressed regardless.
  const rawLength = response.headers.get('content-length');
  let knownLength: number | undefined;
  if (rawLength !== null && rawLength.trim() !== '') {
    const parsed = Number(rawLength);
    if (Number.isFinite(parsed) && parsed >= 0) knownLength = parsed;
  }
  const threshold = options.threshold ?? 1024;
  if (knownLength !== undefined && knownLength < threshold) return response;

  if (response.status === 204 || response.status === 304) return response;
  if (!response.body) return response;

  // Peek the first chunk: empty bodies must not be compressed (a zero-byte
  // gzip stream still adds headers and overhead), and streams that fail before
  // any byte must not look like a successful empty response.
  let primed: Awaited<ReturnType<typeof primeBodyStream>>;
  try {
    primed = await primeBodyStream(response.body);
  } catch {
    return response;
  }
  if (primed.kind === 'empty') {
    return new Response(null, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }
  if (primed.kind === 'error') {
    return erroredResponse(response, primed.error);
  }

  let source: Readable;
  try {
    source = Readable.fromWeb(primed.stream as any);
  } catch (error) {
    return erroredResponse(response, error);
  }

  const compressor = createCompressorStream(encoding, options);
  let output: Readable;
  try {
    output = pipeline(source, compressor, (error: NodeJS.ErrnoException | null) => {
      // Errors are delivered to the consumer through the destroyed output
      // stream. Swallow them here (including abort/cancel errors, which happen
      // when the client disconnects mid-stream) so they never become unhandled
      // pipeline rejections.
      if (error && process.env.ORBIT_COMPRESSION_DEBUG) {
        console.error('[orbit-compression] stream pipeline error:', error);
      }
    }) as unknown as Readable;
  } catch (error) {
    // Synchronous pipeline failure: destroy both streams and surface the error
    // through the response body.
    source.destroy();
    compressor.destroy();
    return erroredResponse(response, error);
  }

  const webStream = Readable.toWeb(output as any) as unknown as ReadableStream<Uint8Array>;
  const headers = applyCompressionHeaders(response.headers, encoding);
  return new Response(webStream, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function compressResponse(
  request: Request,
  response: Response,
  options: CompressionOptions
): Promise<Response> {
  const encodings = options.encodings ?? DEFAULT_ENCODINGS;
  const encoding = selectEncoding(request.headers.get('accept-encoding'), encodings);
  if (!encoding) return response;

  if (request.method === 'HEAD') return response;

  const filter = options.filter ?? defaultFilter;
  if (!filter(request, response)) return response;

  // A custom whole-body compressor cannot stream; honour it via buffered mode.
  if (options.stream && !options.compress) {
    return compressResponseStreaming(request, response, options, encoding);
  }
  return compressResponseBuffered(request, response, options, encoding);
}

/**
 * Create a middleware function that compresses responses.
 *
 * ```ts
 * app.use(createCompressionMiddleware({ threshold: 1024 }));
 * // Opt into streaming compression for large/unknown-length responses:
 * app.use(createCompressionMiddleware({ stream: true }));
 * ```
 */
export function createCompressionMiddleware(
  options: CompressionOptions = {}
): (request: Request, next: () => Promise<Response>) => Promise<Response> {
  return (request, next) => next().then((response) => compressResponse(request, response, options));
}

/**
 * Class-based compression middleware, usable with `app.use(new CompressionMiddleware())`
 * or with `MiddlewareConsumer` (NestModule).
 */
export class CompressionMiddleware {
  constructor(private readonly options: CompressionOptions = {}) {}

  use(request: Request, next: () => Promise<Response>): Promise<Response> {
    return next().then((response) => compressResponse(request, response, this.options));
  }
}

/** Shorthand: preconfigured middleware that negotiates br/gzip/deflate. */
export const compression = createCompressionMiddleware;