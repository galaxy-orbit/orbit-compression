import { promisify } from 'node:util';
import { gzip, deflate, brotliCompress, constants as zlibConstants } from 'node:zlib';

const gzipAsync = promisify(gzip);
const deflateAsync = promisify(deflate);
const brotliAsync = promisify(brotliCompress);

export type CompressionEncoding = 'br' | 'gzip' | 'deflate';

export interface CompressionOptions {
  /**
   * Minimum response body size (bytes) before compressing. Responses smaller
   * than this are sent untouched. Default: 1024.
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
   * Return false to skip compression for a given request/response (e.g. for
   * paths or content types not handled by the default filter).
   */
  filter?: (request: Request, response: Response) => boolean;
  /**
   * Custom compress function, useful for tuning or for tests. Receives the
   * raw body and selected encoding; must return compressed bytes.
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

  const headers = new Headers(response.headers);
  headers.set('content-encoding', encoding);
  headers.delete('content-length');
  headers.set('content-length', String(compressed.byteLength));
  const vary = headers.get('vary');
  if (vary) {
    if (!vary.toLowerCase().split(',').map((v) => v.trim()).includes('accept-encoding')) {
      headers.set('vary', vary + ', Accept-Encoding');
    }
  } else {
    headers.set('vary', 'Accept-Encoding');
  }

  return new Response(compressed as unknown as BodyInit, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Create a middleware function that compresses responses.
 *
 * ```ts
 * app.use(createCompressionMiddleware({ threshold: 1024 }));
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