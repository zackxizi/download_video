export function humanError(error: unknown): string {
  const s = error instanceof Error ? error.message : String(error);
  if (/Quota|space/i.test(s)) return "浏览器临时存储空间不足，请释放磁盘空间。";
  if (/401|403/.test(s))
    return "服务器拒绝访问：登录状态、链接签名或防盗链限制，请刷新播放后重试。";
  if (/404|410/.test(s)) return "视频地址不存在或已过期，请刷新播放后重试。";
  return s;
}
export async function request(
  url: string | URL | Request,
  init: RequestInit = {},
): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await fetch(url, { credentials: "include", ...init });
      if (r.ok) return r;
      if (attempt < 3 && (r.status === 429 || r.status >= 500)) {
        await r.body?.cancel();
      } else throw new Error(`HTTP ${r.status}`);
    } catch (e) {
      if (init.signal?.aborted) throw new DOMException("已取消", "AbortError");
      if (attempt >= 3 || (e instanceof Error && /^HTTP /.test(e.message)))
        throw e;
    }
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(resolve, 500 * 2 ** attempt);
      init.signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(t);
          reject(new DOMException("已取消", "AbortError"));
        },
        { once: true },
      );
    });
  }
}

/** Bound idle network waits, including stalled response bodies, without limiting total download time. */
export async function saveResponse(
  url: string | URL | Request,
  init: RequestInit,
  target: WritableStream<Uint8Array>,
  onBytes: (bytes: number) => void,
  idleMs = 60000,
) {
  const timeout = new AbortController();
  const signal = AbortSignal.any([
    timeout.signal,
    ...(init.signal ? [init.signal] : []),
  ]);
  let timer: ReturnType<typeof setTimeout>;
  const reset = () => {
    clearTimeout(timer);
    timer = setTimeout(
      () =>
        timeout.abort(
          new Error("网络连续 60 秒没有返回数据，请检查连接后重新下载"),
        ),
      idleMs,
    );
  };
  reset();
  try {
    const response = await request(url, { ...init, signal });
    if (!response.body) throw new Error("媒体响应为空");
    reset();
    await response.body
      .pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, sink) {
            reset();
            onBytes(chunk.byteLength);
            sink.enqueue(chunk);
          },
        }),
      )
      .pipeTo(target, { signal });
    return response;
  } catch (e) {
    if (init.signal?.aborted) throw init.signal.reason;
    if (timeout.signal.aborted) throw timeout.signal.reason;
    throw e;
  } finally {
    clearTimeout(timer!);
  }
}

/** Holds a slot until the whole response has been written, not just its headers. */
export function limitConcurrency(max: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  async function acquire(signal: AbortSignal) {
    signal.throwIfAborted();
    if (active < max) {
      active++;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const grant = () => {
        signal.removeEventListener("abort", abort);
        resolve();
      };
      const abort = () => {
        const index = waiting.indexOf(grant);
        if (index >= 0) waiting.splice(index, 1);
        reject(signal.reason);
      };
      waiting.push(grant);
      signal.addEventListener("abort", abort, { once: true });
    });
  }
  return async function limited<T>(
    action: () => Promise<T>,
    signal: AbortSignal,
  ): Promise<T> {
    await acquire(signal);
    try {
      signal.throwIfAborted();
      return await action();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}
