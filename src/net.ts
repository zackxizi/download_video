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
