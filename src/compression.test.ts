import { describe, test, expect } from 'bun:test';
import { gunzipSync, inflateSync, brotliDecompressSync } from 'node:zlib';
import {
  compression,
  createCompressionMiddleware,
  CompressionMiddleware,
  parseAcceptEncoding,
  selectEncoding,
  isCompressibleContentType,
} from './index';

const big = 'x'.repeat(4096);
const jsonResponse = (payload: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json', ...headers },
  });

async function run(
  middleware: (req: Request, next: () => Promise<Response>) => Promise<Response>,
  request: Request,
  response: Response
): Promise<Response> {
  return middleware(request, async () => response);
}

describe('parseAcceptEncoding', () => {
  test('parses encodings and default q=1', () => {
    const parsed = parseAcceptEncoding('gzip, deflate, br');
    expect(parsed.get('gzip')).toBe(1);
    expect(parsed.get('deflate')).toBe(1);
    expect(parsed.get('br')).toBe(1);
  });

  test('parses quality values and clamps them', () => {
    const parsed = parseAcceptEncoding('gzip;q=0.8, br;q=0.9, deflate;q=0, identity;q=1.5');
    expect(parsed.get('gzip')).toBe(0.8);
    expect(parsed.get('br')).toBe(0.9);
    expect(parsed.get('deflate')).toBe(0);
    expect(parsed.get('identity')).toBe(1);
  });

  test('handles empty/null/whitespace headers', () => {
    expect(parseAcceptEncoding(null).size).toBe(0);
    expect(parseAcceptEncoding('').size).toBe(0);
    expect(parseAcceptEncoding('  ,  ').size).toBe(0);
    expect(parseAcceptEncoding('GZIP').get('gzip')).toBe(1);
  });

  test('invalid q falls back to 0', () => {
    expect(parseAcceptEncoding('gzip;q=abc').get('gzip')).toBe(0);
  });
});

describe('selectEncoding', () => {
  test('prefers br > gzip > deflate by server order at equal quality', () => {
    expect(selectEncoding('gzip, deflate, br')).toBe('br');
    expect(selectEncoding('gzip, deflate')).toBe('gzip');
    expect(selectEncoding('deflate')).toBe('deflate');
  });

  test('respects client quality ranking', () => {
    expect(selectEncoding('br;q=0.1, gzip;q=0.9')).toBe('gzip');
    expect(selectEncoding('gzip;q=0, br')).toBe('br');
    expect(selectEncoding('gzip;q=0, br;q=0, deflate')).toBe('deflate');
  });

  test('supports wildcard and x- aliases', () => {
    expect(selectEncoding('*')).toBe('br');
    expect(selectEncoding('x-gzip')).toBe('gzip');
    expect(selectEncoding('x-deflate')).toBe('deflate');
    expect(selectEncoding('identity')).toBeUndefined();
  });

  test('returns undefined for missing header or rejected encodings', () => {
    expect(selectEncoding(null)).toBeUndefined();
    expect(selectEncoding('')).toBeUndefined();
    expect(selectEncoding('identity;q=1, *;q=0')).toBeUndefined();
    expect(selectEncoding('gzip;q=0, deflate;q=0')).toBeUndefined();
  });

  test('honours custom encoding order', () => {
    expect(selectEncoding('gzip, br', ['gzip', 'br'])).toBe('gzip');
  });
});

describe('isCompressibleContentType', () => {
  test('accepts text, json, xml, svg and wasm', () => {
    expect(isCompressibleContentType('text/html')).toBe(true);
    expect(isCompressibleContentType('text/plain; charset=utf-8')).toBe(true);
    expect(isCompressibleContentType('application/json')).toBe(true);
    expect(isCompressibleContentType('application/problem+json')).toBe(false);
    expect(isCompressibleContentType('application/xml')).toBe(true);
    expect(isCompressibleContentType('image/svg+xml')).toBe(true);
    expect(isCompressibleContentType('application/wasm')).toBe(true);
  });

  test('rejects binary and missing content types', () => {
    expect(isCompressibleContentType('image/png')).toBe(false);
    expect(isCompressibleContentType('application/octet-stream')).toBe(false);
    expect(isCompressibleContentType(null)).toBe(false);
    expect(isCompressibleContentType('')).toBe(false);
  });
});

describe('createCompressionMiddleware', () => {
  test('compresses JSON above threshold with brotli and sets headers', async () => {
    const mw = createCompressionMiddleware();
    const response = await run(
      mw,
      new Request('http://localhost/', { headers: { 'accept-encoding': 'gzip, br' } }),
      jsonResponse({ data: big })
    );
    expect(response.headers.get('content-encoding')).toBe('br');
    expect(response.headers.get('vary')).toBe('Accept-Encoding');
    expect(Number(response.headers.get('content-length'))).toBeGreaterThan(0);
    const text = brotliDecompressSync(Buffer.from(await response.arrayBuffer())).toString('utf8');
    expect(JSON.parse(text)).toEqual({ data: big });
  });

  test('compresses with gzip and deflate', async () => {
    const req = new Request('http://localhost/', { headers: { 'accept-encoding': 'gzip' } });
    const gz = await run(createCompressionMiddleware(), req, jsonResponse({ data: big }));
    expect(gz.headers.get('content-encoding')).toBe('gzip');
    expect(JSON.parse(gunzipSync(Buffer.from(await gz.arrayBuffer())).toString())).toEqual({ data: big });

    const reqDef = new Request('http://localhost/', { headers: { 'accept-encoding': 'deflate' } });
    const def = await run(createCompressionMiddleware(), reqDef, jsonResponse({ data: big }));
    expect(def.headers.get('content-encoding')).toBe('deflate');
    expect(JSON.parse(inflateSync(Buffer.from(await def.arrayBuffer())).toString())).toEqual({ data: big });
  });

  test('leaves responses below threshold untouched', async () => {
    const mw = createCompressionMiddleware({ threshold: 2048 });
    const req = new Request('http://localhost/', { headers: { 'accept-encoding': 'gzip' } });
    const res = await run(mw, req, jsonResponse({ ok: true }));
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(res.headers.get('vary')).toBeNull();
    expect(await res.json()).toEqual({ ok: true });
  });

  test('does not compress when client sends no accept-encoding', async () => {
    const res = await run(createCompressionMiddleware(), new Request('http://localhost/'), jsonResponse({ data: big }));
    expect(res.headers.get('content-encoding')).toBeNull();
  });

  test('skips non-compressible content types and pre-encoded responses', async () => {
    const req = new Request('http://localhost/', { headers: { 'accept-encoding': 'gzip' } });
    const png = new Response(new Uint8Array([1, 2, 3, 4]), { headers: { 'content-type': 'image/png' } });
    expect((await run(createCompressionMiddleware(), req, png)).headers.get('content-encoding')).toBeNull();

    const already = jsonResponse({ data: big }, { 'content-encoding': 'gzip' });
    expect((await run(createCompressionMiddleware(), req, already)).headers.get('content-encoding')).toBe('gzip');

    const noTransform = jsonResponse({ data: big }, { 'cache-control': 'no-transform' });
    expect((await run(createCompressionMiddleware(), req, noTransform)).headers.get('content-encoding')).toBeNull();
  });

  test('skips 204/304, HEAD requests and empty bodies', async () => {
    const req = new Request('http://localhost/', { headers: { 'accept-encoding': 'gzip' } });
    const noContent = new Response(null, { status: 204, headers: { 'content-type': 'application/json' } });
    expect((await run(createCompressionMiddleware(), req, noContent)).status).toBe(204);

    const notModified = new Response(null, { status: 304, headers: { 'content-type': 'application/json' } });
    expect((await run(createCompressionMiddleware(), req, notModified)).status).toBe(304);

    const headReq = new Request('http://localhost/', { method: 'HEAD', headers: { 'accept-encoding': 'gzip' } });
    const headRes = await run(createCompressionMiddleware(), headReq, jsonResponse({ data: big }));
    expect(headRes.headers.get('content-encoding')).toBeNull();

    const empty = new Response('', { headers: { 'content-type': 'application/json' } });
    expect((await run(createCompressionMiddleware(), req, empty)).headers.get('content-encoding')).toBeNull();
  });

  test('preserves existing Vary values and appends Accept-Encoding once', async () => {
    const req = new Request('http://localhost/', { headers: { 'accept-encoding': 'gzip' } });
    const withVary = await run(
      createCompressionMiddleware(),
      req,
      jsonResponse({ data: big }, { vary: 'Origin' })
    );
    expect(withVary.headers.get('vary')).toBe('Origin, Accept-Encoding');

    const alreadyVary = await run(
      createCompressionMiddleware(),
      req,
      jsonResponse({ data: big }, { vary: 'Accept-Encoding, Origin' })
    );
    expect(alreadyVary.headers.get('vary')).toBe('Accept-Encoding, Origin');
  });

  test('custom filter and custom compress functions are honoured', async () => {
    const seen: string[] = [];
    const mw = createCompressionMiddleware({
      encodings: ['gzip'],
      compress: async (body, encoding) => {
        seen.push(encoding);
        return new Uint8Array([9, 9, 9]);
      },
    });
    const req = new Request('http://localhost/', { headers: { 'accept-encoding': 'gzip' } });
    const res = await run(mw, req, jsonResponse({ data: big }));
    expect(seen).toEqual(['gzip']);
    expect(res.headers.get('content-length')).toBe('3');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([9, 9, 9]));

    const filtered = createCompressionMiddleware({ filter: () => false });
    const res2 = await run(filtered, req, jsonResponse({ data: big }));
    expect(res2.headers.get('content-encoding')).toBeNull();
  });

  test('custom compress can be synchronous and gzip/deflate levels are configurable', async () => {
    const syncMw = createCompressionMiddleware({
      encodings: ['gzip'],
      gzipLevel: 1,
      compress: (body) => body.slice(0, 4),
    });
    const req = new Request('http://localhost/', { headers: { 'accept-encoding': 'gzip' } });
    const res = await run(syncMw, req, jsonResponse({ data: big }));
    expect(res.headers.get('content-encoding')).toBe('gzip');
    expect((await res.arrayBuffer()).byteLength).toBe(4);
  });

  test('CompressionMiddleware class works as a middleware and via compression shorthand', async () => {
    const req = new Request('http://localhost/', { headers: { 'accept-encoding': 'gzip' } });
    const instance = new CompressionMiddleware({ threshold: 10 });
    const res = await run(instance.use.bind(instance), req, jsonResponse({ data: big }));
    expect(res.headers.get('content-encoding')).toBe('gzip');

    const short = await run(compression({ threshold: 10 }), req, jsonResponse({ data: big }));
    expect(short.headers.get('content-encoding')).toBe('gzip');
  });
});
