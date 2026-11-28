// ProPresenter's official network API (ProPresenter 7.9.2 and later): JSON over plain HTTP on the
// port shown in ProPresenter › Settings › Network, with no login. Reads are GETs. The status stream
// is a POST to /v1/status/updates with a JSON list of endpoints; ProPresenter keeps the response
// open and writes one JSON object per change, `{"url": "<endpoint>", "data": …}`, each followed by a
// blank line (\r\n\r\n). Opening the stream is a read: it changes nothing in ProPresenter.

export const DEFAULT_PORT = 1025;

export class ProError extends Error {
  constructor(
    message: string,
    readonly status = 0
  ) {
    super(message);
  }
}

export interface StreamUpdate {
  url: string;
  data: unknown;
}

export class ProClient {
  constructor(
    readonly host: string,
    readonly port: number,
    readonly timeoutMs = 3000
  ) {}

  private url(path: string): string {
    const h = this.host.includes(':') ? `[${this.host}]` : this.host;
    return `http://${h}:${this.port}${path}`;
  }

  private async request(path: string, init: RequestInit = {}, timeoutMs = this.timeoutMs): Promise<Response> {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetch(this.url(path), { ...init, signal: ac.signal });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new ProError(`${res.status}${text ? `: ${text.slice(0, 120)}` : ''}`, res.status);
      }
      return res;
    } catch (e) {
      if (e instanceof ProError) throw e;
      throw new ProError(ac.signal.aborted ? 'no answer' : plain(e));
    } finally {
      clearTimeout(t);
    }
  }

  /** A read. Resolves to the parsed JSON, or null for an empty answer. */
  async get(path: string): Promise<unknown> {
    const res = await this.request(path);
    const text = await res.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  /** A command. Only called for an operator's action. */
  async send(path: string, method: 'GET' | 'PUT' | 'POST' | 'DELETE' = 'GET', body?: unknown): Promise<void> {
    const init: RequestInit = { method };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
      init.headers = { 'content-type': 'application/json' };
    }
    const res = await this.request(path, init);
    await res.arrayBuffer().catch(() => {});
  }

  /** An image (slide thumbnails). */
  async image(path: string, maxBytes = 200_000): Promise<{ type: string; data: Buffer }> {
    const res = await this.request(path, {}, Math.max(this.timeoutMs, 5000));
    const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (!/^image\/(jpeg|png|gif|webp|svg\+xml)$/.test(type)) throw new ProError(`not an image (${type || 'no type'})`);
    const data = Buffer.from(await res.arrayBuffer());
    if (data.length > maxBytes) throw new ProError('image too large');
    return { type, data };
  }

  /**
   * Opens the status stream. onUpdate gets every change; onClose is called once when the stream
   * ends or fails (the caller decides when to open it again). Returns a function that closes it.
   */
  stream(endpoints: string[], onUpdate: (u: StreamUpdate) => void, onOpen: () => void, onClose: (why: string) => void): () => void {
    const ac = new AbortController();
    let closed = false;
    const close = (why: string) => {
      if (closed) return;
      closed = true;
      onClose(why);
    };
    // The connection must answer like a normal request; after that it may stay quiet for a long time.
    const openTimer = setTimeout(() => ac.abort(), this.timeoutMs);
    (async () => {
      const res = await fetch(this.url('/v1/status/updates'), {
        method: 'POST',
        body: JSON.stringify(endpoints),
        headers: { 'content-type': 'application/json' },
        signal: ac.signal
      });
      clearTimeout(openTimer);
      if (!res.ok || !res.body) {
        const text = await res.text().catch(() => '');
        throw new ProError(`status stream refused: ${res.status} ${text.slice(0, 120)}`, res.status);
      }
      onOpen();
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        if (buf.length > 8_000_000) throw new ProError('status stream sent too much without a break');
        const parts = buf.split('\r\n\r\n');
        buf = parts.pop() ?? '';
        for (const part of parts) {
          if (!part.trim()) continue;
          try {
            const u = JSON.parse(part);
            if (u && typeof u.url === 'string') onUpdate({ url: u.url, data: u.data });
          } catch {
            // A broken chunk: skip it, the next update carries the whole value again.
          }
        }
      }
      close('ended');
    })().catch((e) => {
      clearTimeout(openTimer);
      close(ac.signal.aborted && closed ? 'closed' : plain(e));
    });
    return () => {
      if (closed) return;
      closed = true;
      clearTimeout(openTimer);
      ac.abort();
    };
  }
}

function plain(e: unknown): string {
  const err = e as { cause?: { code?: string }; message?: string };
  const code = err?.cause?.code;
  if (code === 'ECONNREFUSED') return 'connection refused (is the network API on in ProPresenter?)';
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return 'not reachable';
  if (code === 'ENOTFOUND') return 'unknown host';
  if (code === 'ECONNRESET') return 'connection reset';
  return err?.message ?? String(e);
}
