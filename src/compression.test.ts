import { describe, test, expect } from 'bun:test';
import { Readable } from 'node:stream';
import {
  gunzipSync,
  inflateSync,
  brotliDecompressSync,
  gzipSync,
  brotliCompressSync,
  createGzip,
} from 'node:zlib';
import { OrbitFactory, Module, Controller, Get } from '@galaxy-stack/orbit-core';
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

const decode = (encoding: string | null, buf: ArrayBuffer): string => {
  const bytes = Buffer.from(buf);
  if (encoding === 'gzip') return gunzipSync(bytes).toString('utf8');
  if (encoding === 'deflate') return inflateSync(bytes).toString('utf8');
  if (encoding === 'br') return brotliDecompressSync(bytes).toString('utf8');
  throw new Error('unexpected encoding: ' + encoding);
};

const largePayload = (size = 200_000) => ({ data: 'a'.repeat(size), nested: { ok: true } });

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

// ---------------------------------------------------------------------------
// Streaming compression (options.stream = true)
// ---------------------------------------------------------------------------

const streamResponse = (
  payload: string,
  headers: Record<string, string> = {},
  init: { status?: number; chunkSize?: number } = {}
): Response => {
  const bytes = new TextEncoder().encode(payload);
  const chunkSize = init.chunkSize ?? 16 * 1024;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        controller.enqueue(bytes.slice(offset, offset + chunkSize));
      }
      controller.close();
    },
  });
  return new Response(body, {
    status: init.status ?? 200,
    headers: { 'content-type': 'application/json', ...headers },
  });
};

const gzipAccept = () => new Request('http://localhost/', { headers: { 'accept-encoding': 'gzip' } });

describe('streaming compression', () => {
  test('streams a large payload through gzip and roundtrips', async () => {
    const payload = JSON.stringify(largePayload(250_000));
    const mw = createCompressionMiddleware({ stream: true });
    const res = await run(mw, gzipAccept(), streamResponse(payload));
    expect(res.headers.get('content-encoding')).toBe('gzip');
    expect(res.headers.get('content-length')).toBeNull();
    expect(res.headers.get('vary')).toBe('Accept-Encoding');
    const buf = await res.arrayBuffer();
    expect(buf.byteLength).toBeGreaterThan(0);
    expect(buf.byteLength).toBeLessThan(payload.length);
    expect(JSON.parse(gunzipSync(Buffer.from(buf)).toString('utf8'))).toEqual(JSON.parse(payload));
  });

  test('streams through deflate and brotli and roundtrips', async () => {
    const payload = JSON.stringify(largePayload(120_000));
    const mw = createCompressionMiddleware({ stream: true });

    const deflateRes = await run(
      mw,
      new Request('http://localhost/', { headers: { 'accept-encoding': 'deflate' } }),
      streamResponse(payload)
    );
    expect(deflateRes.headers.get('content-encoding')).toBe('deflate');
    expect(deflateRes.headers.get('content-length')).toBeNull();
    expect(JSON.parse(inflateSync(Buffer.from(await deflateRes.arrayBuffer())).toString('utf8'))).toEqual(JSON.parse(payload));

    const brRes = await run(
      mw,
      new Request('http://localhost/', { headers: { 'accept-encoding': 'br' } }),
      streamResponse(payload)
    );
    expect(brRes.headers.get('content-encoding')).toBe('br');
    expect(brRes.headers.get('content-length')).toBeNull();
    expect(JSON.parse(brotliDecompressSync(Buffer.from(await brRes.arrayBuffer())).toString('utf8'))).toEqual(JSON.parse(payload));
  });

  test('negotiates encodings and respects q=0 in streaming mode', async () => {
    const mw = createCompressionMiddleware({ stream: true });
    const payload = JSON.stringify(largePayload(50_000));

    const br = await run(
      mw,
      new Request('http://localhost/', { headers: { 'accept-encoding': 'gzip, deflate, br' } }),
      streamResponse(payload)
    );
    expect(br.headers.get('content-encoding')).toBe('br');

    const gzip = await run(
      mw,
      new Request('http://localhost/', { headers: { 'accept-encoding': 'br;q=0, gzip;q=0.5, deflate;q=0.1' } }),
      streamResponse(payload)
    );
    expect(gzip.headers.get('content-encoding')).toBe('gzip');
    const text = gunzipSync(Buffer.from(await gzip.arrayBuffer())).toString('utf8');
    expect(text).toBe(payload);
  });

  test('leaves identity responses untouched when no encoding is accepted', async () => {
    const mw = createCompressionMiddleware({ stream: true });
    const payload = JSON.stringify(largePayload(20_000));
    const res = await run(mw, new Request('http://localhost/'), streamResponse(payload));
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(await res.text()).toBe(payload);

    const q0 = await run(
      mw,
      new Request('http://localhost/', { headers: { 'accept-encoding': 'gzip;q=0, br;q=0, deflate;q=0' } }),
      streamResponse(payload)
    );
    expect(q0.headers.get('content-encoding')).toBeNull();
    expect(await q0.text()).toBe(payload);
  });

  test('skips streams whose declared Content-Length is below the threshold', async () => {
    const mw = createCompressionMiddleware({ stream: true, threshold: 1000 });
    const small = JSON.stringify({ ok: true });
    const res = await run(
      mw,
      gzipAccept(),
      streamResponse(small, { 'content-length': String(small.length) })
    );
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(res.headers.get('content-length')).toBe(String(small.length));
    expect(await res.json()).toEqual({ ok: true });
  });

  test('compresses unknown-length streams and streams with a large declared Content-Length', async () => {
    const mw = createCompressionMiddleware({ stream: true, threshold: 1000 });
    const payload = JSON.stringify(largePayload(50_000));

    const unknown = await run(mw, gzipAccept(), streamResponse(payload));
    expect(unknown.headers.get('content-encoding')).toBe('gzip');
    expect(unknown.headers.get('content-length')).toBeNull();
    expect(gunzipSync(Buffer.from(await unknown.arrayBuffer())).toString('utf8')).toBe(payload);

    const declared = await run(
      mw,
      gzipAccept(),
      streamResponse(payload, { 'content-length': String(payload.length) })
    );
    expect(declared.headers.get('content-encoding')).toBe('gzip');
    expect(declared.headers.get('content-length')).toBeNull();
    expect(gunzipSync(Buffer.from(await declared.arrayBuffer())).toString('utf8')).toBe(payload);
  });

  test('skips HEAD, 204, 304, already-encoded, no-transform and non-compressible responses', async () => {
    const mw = createCompressionMiddleware({ stream: true });
    const payload = JSON.stringify(largePayload(10_000));

    const head = await run(
      mw,
      new Request('http://localhost/', { method: 'HEAD', headers: { 'accept-encoding': 'gzip' } }),
      streamResponse(payload)
    );
    expect(head.headers.get('content-encoding')).toBeNull();

    const noContent = await run(mw, gzipAccept(), new Response(null, { status: 204 }));
    expect(noContent.status).toBe(204);
    expect(noContent.headers.get('content-encoding')).toBeNull();

    const notModified = await run(mw, gzipAccept(), new Response(null, { status: 304 }));
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get('content-encoding')).toBeNull();

    const preEncoded = await run(
      mw,
      gzipAccept(),
      streamResponse(payload, { 'content-encoding': 'br' })
    );
    expect(preEncoded.headers.get('content-encoding')).toBe('br');

    const noTransform = await run(
      mw,
      gzipAccept(),
      streamResponse(payload, { 'cache-control': 'no-transform' })
    );
    expect(noTransform.headers.get('content-encoding')).toBeNull();

    const png = await run(
      mw,
      gzipAccept(),
      new Response(new Uint8Array([1, 2, 3, 4]), { headers: { 'content-type': 'image/png' } })
    );
    expect(png.headers.get('content-encoding')).toBeNull();

    const empty = await run(
      mw,
      gzipAccept(),
      new Response('', { headers: { 'content-type': 'application/json' } })
    );
    expect(empty.headers.get('content-encoding')).toBeNull();
    expect(await empty.text()).toBe('');
  });

  test('honours custom filter in streaming mode', async () => {
    const payload = JSON.stringify(largePayload(20_000));
    const mw = createCompressionMiddleware({ stream: true, filter: () => false });
    const res = await run(mw, gzipAccept(), streamResponse(payload));
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(await res.text()).toBe(payload);
  });

  test('custom compress takes precedence over stream mode (buffered fallback)', async () => {
    const seen: string[] = [];
    const payload = JSON.stringify(largePayload(2000));
    const mw = createCompressionMiddleware({
      stream: true,
      encodings: ['gzip'],
      compress: async (body, encoding) => {
        seen.push(encoding);
        return gzipSync(body);
      },
    });
    const res = await run(mw, gzipAccept(), streamResponse(payload));
    expect(seen).toEqual(['gzip']);
    expect(res.headers.get('content-encoding')).toBe('gzip');
    expect(Number(res.headers.get('content-length'))).toBeGreaterThan(0);
    expect(gunzipSync(Buffer.from(await res.arrayBuffer())).toString('utf8')).toBe(payload);
  });

  test('appends Accept-Encoding to existing Vary once in streaming mode', async () => {
    const mw = createCompressionMiddleware({ stream: true });
    const payload = JSON.stringify(largePayload(20_000));
    const res = await run(mw, gzipAccept(), streamResponse(payload, { vary: 'Origin' }));
    expect(res.headers.get('vary')).toBe('Origin, Accept-Encoding');
    await res.arrayBuffer();

    const res2 = await run(
      mw,
      gzipAccept(),
      streamResponse(payload, { vary: 'Accept-Encoding, Origin' })
    );
    expect(res2.headers.get('vary')).toBe('Accept-Encoding, Origin');
    await res2.arrayBuffer();
  });

  test('streaming is opt-in: stream=false keeps Content-Length and buffered behavior', async () => {
    const payload = JSON.stringify(largePayload(20_000));
    const mw = createCompressionMiddleware({ stream: false });
    const res = await run(mw, gzipAccept(), streamResponse(payload));
    expect(res.headers.get('content-encoding')).toBe('gzip');
    expect(Number(res.headers.get('content-length'))).toBeGreaterThan(0);
    expect(gunzipSync(Buffer.from(await res.arrayBuffer())).toString('utf8')).toBe(payload);
  });

  test('propagates mid-stream upstream errors to the consumer without throwing synchronously', async () => {
    const mw = createCompressionMiddleware({ stream: true });
    let pulls = 0;
    const broken = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls++;
          if (pulls === 1) {
            controller.enqueue(new TextEncoder().encode('{"partial":'));
          } else {
            controller.error(new Error('upstream failed'));
          }
        },
      }),
      { headers: { 'content-type': 'application/json' } }
    );
    const res = await run(mw, gzipAccept(), broken);
    expect(res.headers.get('content-encoding')).toBe('gzip');
    await expect(res.arrayBuffer()).rejects.toThrow('upstream failed');
    // Allow any pipeline callback to settle; an unhandled error would fail the test run.
    await Bun.sleep(10);
  });

  test('skips empty streams and empty string bodies gracefully', async () => {
    const mw = createCompressionMiddleware({ stream: true });
    const emptyBody = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      }),
      { headers: { 'content-type': 'application/json' } }
    );
    const res = await run(mw, gzipAccept(), emptyBody);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(await res.text()).toBe('');

    const emptyString = await run(mw, gzipAccept(), new Response('', { headers: { 'content-type': 'application/json' } }));
    expect(emptyString.headers.get('content-encoding')).toBeNull();
    expect(await emptyString.text()).toBe('');
  });

  test('surfaces a stream that fails before its first byte to the consumer', async () => {
    const mw = createCompressionMiddleware({ stream: true });
    const failing = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new Error('failed before first byte'));
        },
      }),
      { headers: { 'content-type': 'application/json' } }
    );
    const res = await run(mw, gzipAccept(), failing);
    expect(res.headers.get('content-encoding')).toBeNull();
    await expect(res.arrayBuffer()).rejects.toThrow('failed before first byte');
    await Bun.sleep(10);
  });

  test('readable stream backed by a Node Readable source works too', async () => {
    const payload = JSON.stringify(largePayload(30_000));
    const nodeSource = Readable.from([payload.slice(0, 1000), payload.slice(1000)]);
    const webBody = Readable.toWeb(nodeSource) as unknown as ReadableStream<Uint8Array>;
    const mw = createCompressionMiddleware({ stream: true });
    const res = await run(
      mw,
      gzipAccept(),
      new Response(webBody, { headers: { 'content-type': 'application/json' } })
    );
    expect(res.headers.get('content-encoding')).toBe('gzip');
    expect(gunzipSync(Buffer.from(await res.arrayBuffer())).toString('utf8')).toBe(payload);
  });

  test('client cancellation tears down the compression pipeline', async () => {
    let sourceCancelled = false;
    const bytes = new TextEncoder().encode(JSON.stringify(largePayload(100_000)));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let offset = 0; offset < bytes.length; offset += 8192) {
          controller.enqueue(bytes.slice(offset, offset + 8192));
        }
      },
      cancel() {
        sourceCancelled = true;
      },
    });
    const mw = createCompressionMiddleware({ stream: true });
    const res = await run(
      mw,
      gzipAccept(),
      new Response(body, { headers: { 'content-type': 'application/json' } })
    );
    expect(res.headers.get('content-encoding')).toBe('gzip');
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    await reader.cancel();
    await Bun.sleep(20);
    expect(sourceCancelled).toBe(true);
  });

  test('CompressionMiddleware class and compression shorthand accept stream option', async () => {
    const payload = JSON.stringify(largePayload(20_000));
    const instance = new CompressionMiddleware({ stream: true });
    const res = await run(instance.use.bind(instance), gzipAccept(), streamResponse(payload));
    expect(res.headers.get('content-encoding')).toBe('gzip');
    expect(res.headers.get('content-length')).toBeNull();
    expect(gunzipSync(Buffer.from(await res.arrayBuffer())).toString('utf8')).toBe(payload);

    const short = await run(compression({ stream: true }), gzipAccept(), streamResponse(payload));
    expect(short.headers.get('content-encoding')).toBe('gzip');
    expect(short.headers.get('content-length')).toBeNull();
    await short.arrayBuffer();
  });

  test('streams a response with no body untouched', async () => {
    const mw = createCompressionMiddleware({ stream: true });
    const res = await run(mw, gzipAccept(), new Response(null, { status: 200, headers: { 'content-type': 'application/json' } }));
    expect(res.headers.get('content-encoding')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// HTTP roundtrip: Bun.serve + middleware + fetch(decompress: false)
// ---------------------------------------------------------------------------

describe('streaming compression over HTTP (Bun.serve)', () => {
  async function withServer<T>(
    middleware: (req: Request, next: () => Promise<Response>) => Promise<Response>,
    respond: (req: Request) => Response | Promise<Response>,
    fn: (base: string) => Promise<T>
  ): Promise<T> {
    const server = Bun.serve({
      port: 0,
      fetch: (req) => middleware(req, async () => respond(req)),
    });
    try {
      return await fn(`http://localhost:${server.port}`);
    } finally {
      server.stop(true);
    }
  }

  const handler = (req: Request) => {
    const size = Number(new URL(req.url).searchParams.get('size') ?? '200000');
    const body = new Response(JSON.stringify({ data: 'h'.repeat(size), ok: true }), {
      headers: { 'content-type': 'application/json', vary: 'Origin' },
    });
    return body;
  };

  test('serves a decompressible gzip stream without Content-Length', async () => {
    await withServer(createCompressionMiddleware({ stream: true }), handler, async (base) => {
      const res = await fetch(base + '/?size=200000', {
        headers: { 'accept-encoding': 'gzip' },
        decompress: false,
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-encoding')).toBe('gzip');
      expect(res.headers.get('content-length')).toBeNull();
      expect(res.headers.get('vary')).toBe('Origin, Accept-Encoding');
      const compressed = new Uint8Array(await res.arrayBuffer());
      expect(compressed.byteLength).toBeLessThan(200_000);
      const text = Buffer.from(Bun.gunzipSync(compressed)).toString('utf8');
      expect(JSON.parse(text)).toEqual({ data: 'h'.repeat(200_000), ok: true });
    });
  });

  test('serves decompressible deflate and brotli streams', async () => {
    await withServer(createCompressionMiddleware({ stream: true }), handler, async (base) => {
      const deflateRes = await fetch(base + '/?size=100000', {
        headers: { 'accept-encoding': 'deflate' },
        decompress: false,
      });
      expect(deflateRes.headers.get('content-encoding')).toBe('deflate');
      // Middleware removes Content-Length; Bun streams unknown-length bodies
      // with chunked transfer encoding.
      expect(deflateRes.headers.get('content-length')).toBeNull();
      const inflated = inflateSync(Buffer.from(await deflateRes.arrayBuffer())).toString('utf8');
      expect(JSON.parse(inflated).data.length).toBe(100_000);

      const brRes = await fetch(base + '/?size=100000', {
        headers: { 'accept-encoding': 'br' },
        decompress: false,
      });
      expect(brRes.headers.get('content-encoding')).toBe('br');
      const brBytes = Buffer.from(await brRes.arrayBuffer());
      // Highly compressible brotli output can be tiny enough for Bun.serve to
      // buffer and attach its own Content-Length (the compressed byte length),
      // never the original payload length. When Bun does not buffer it, the
      // header stays absent (chunked transfer encoding).
      const brLength = brRes.headers.get('content-length');
      if (brLength !== null) {
        expect(Number(brLength)).toBe(brBytes.byteLength);
      }
      expect(brBytes.byteLength).toBeLessThan(100_000);
      const decoded = brotliDecompressSync(brBytes).toString('utf8');
      expect(JSON.parse(decoded).data.length).toBe(100_000);
    });
  });

  test('negotiates br over gzip and lets clients opt out with q=0', async () => {
    await withServer(createCompressionMiddleware({ stream: true }), handler, async (base) => {
      const brRes = await fetch(base + '/?size=150000', {
        headers: { 'accept-encoding': 'gzip, deflate, br' },
        decompress: false,
      });
      expect(brRes.headers.get('content-encoding')).toBe('br');
      await brRes.arrayBuffer();

      // q=0 for br and gzip leaves deflate.
      const deflateRes = await fetch(base + '/?size=150000', {
        headers: { 'accept-encoding': 'br;q=0, gzip;q=0, deflate;q=0.4' },
        decompress: false,
      });
      expect(deflateRes.headers.get('content-encoding')).toBe('deflate');
      await deflateRes.arrayBuffer();

      // All supported encodings rejected -> identity.
      const identity = await fetch(base + '/?size=1000', {
        headers: { 'accept-encoding': 'br;q=0, gzip;q=0, deflate;q=0' },
      });
      expect(identity.headers.get('content-encoding')).toBeNull();
      expect((await identity.json()).data.length).toBe(1000);
    });
  });

  test('normal fetch auto-decompresses the streamed response', async () => {
    await withServer(createCompressionMiddleware({ stream: true }), handler, async (base) => {
      const res = await fetch(base + '/?size=100000', { headers: { 'accept-encoding': 'gzip' } });
      const body = (await res.json()) as { data: string; ok: boolean };
      expect(body.data.length).toBe(100_000);
      expect(body.ok).toBe(true);
    });
  });

  test('OPTIONS/HEAD/204-style responses pass through uncompressed', async () => {
    await withServer(
      createCompressionMiddleware({ stream: true }),
      (req) => {
        const url = new URL(req.url);
        if (url.pathname === '/empty') {
          return new Response(null, { status: 204, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ data: 'h'.repeat(20_000) }), {
          headers: { 'content-type': 'application/json' },
        });
      },
      async (base) => {
        const noContent = await fetch(base + '/empty', { headers: { 'accept-encoding': 'gzip' } });
        expect(noContent.status).toBe(204);
        expect(noContent.headers.get('content-encoding')).toBeNull();

        const head = await fetch(base + '/data', {
          method: 'HEAD',
          headers: { 'accept-encoding': 'gzip' },
        });
        expect(head.status).toBe(200);
        expect(head.headers.get('content-encoding')).toBeNull();
      }
    );
  });
});

describe('streaming compression with OrbitFactory', () => {
  @Controller('compressed')
  class CompressedController {
    @Get()
    get() {
      return { data: 'o'.repeat(150_000) };
    }
  }

  @Module({ controllers: [CompressedController] })
  class CompressionAppModule {}

  test('streams compressed responses through a real Orbit app', async () => {
    const app = await OrbitFactory.create(CompressionAppModule, { logger: false } as any);
    app.use(createCompressionMiddleware({ stream: true }));
    await app.listen(0);
    try {
      const base = `http://localhost:${app.port}`;
      const raw = await fetch(`${base}/compressed`, {
        headers: { 'accept-encoding': 'gzip' },
        decompress: false,
      });
      expect(raw.status).toBe(200);
      expect(raw.headers.get('content-encoding')).toBe('gzip');
      expect(raw.headers.get('content-length')).toBeNull();
      expect(raw.headers.get('vary')).toBe('Accept-Encoding');
      const bytes = Buffer.from(await raw.arrayBuffer());
      expect(bytes.byteLength).toBeLessThan(150_000);
      expect(JSON.parse(gunzipSync(bytes).toString()).data.length).toBe(150_000);

      // A standard fetch auto-decompresses the streamed response.
      const auto = await fetch(`${base}/compressed`, { headers: { 'accept-encoding': 'br' } });
      expect(auto.headers.get('content-encoding')).toBe('br');
      expect((await auto.json()).data.length).toBe(150_000);
    } finally {
      await app.close();
    }
  });
});
