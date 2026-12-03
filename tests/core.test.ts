import { describe, it, expect, vi, afterEach } from "vitest";
import { DOMParser } from "@xmldom/xmldom";
import { classify, filename } from "../src/types";
import { attrs, parseHls, parseDash } from "../src/manifests";
import { request } from "../src/net";
// Adapt the XML DOM in Node to the browser Element interface used by the parser.
const Original = DOMParser;
class BrowserParser {
  parseFromString(text: string, mime: any) {
    const doc = new Original().parseFromString(text, mime);
    function patch(el: any) {
      Object.defineProperty(el, "children", {
        get: () =>
          Array.from(el.childNodes).filter((x: any) => x.nodeType === 1),
      });
      for (const c of el.children) patch(c);
    }
    patch(doc.documentElement);
    (doc as any).querySelector = () => null;
    return doc;
  }
}
(globalThis as any).DOMParser = BrowserParser;
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
describe("识别与命名", () => {
  it("区分清单、文件和内部地址，过滤分片", () => {
    expect(classify("https://a/x", "application/vnd.apple.mpegurl")).toBe(
      "hls",
    );
    expect(classify("https://a/video", "video/mp4")).toBe("file");
    expect(classify("https://a/x.mpd")).toBe("dash");
    expect(classify("https://a/x.ts", "video/mp2t")).toBeNull();
    expect(classify("https://a/x.m4s")).toBeNull();
    expect(classify("blob:https://a/id")).toBe("blob");
    expect(classify("javascript:alert(1)")).toBeNull();
  });
  it("清理路径和非法字符", () => {
    expect(filename("../a:b.webm")).toBe(".._a_b.mp4");
    expect(filename("")).toBe("视频.mp4");
  });
});
describe("HLS", () => {
  it("保留签名并解析带逗号的音轨名", () => {
    const text =
      '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="中文,立体声",DEFAULT=YES,URI="audio.m3u8?token=abc"\n#EXT-X-STREAM-INF:BANDWIDTH=1000,RESOLUTION=320x180,AUDIO="a"\n../video.m3u8?sig=123';
    const x = parseHls(text, "https://a/path/master.m3u8");
    expect(x.videos[0].url).toBe("https://a/video.m3u8?sig=123");
    expect(x.audios[0].label).toBe("中文,立体声");
    expect(x.audios[0].default).toBe(true);
  });
  it("拒绝直播及受保护的媒体", () => {
    expect(() => parseHls("#EXTM3U\n#EXTINF:2\nx.ts", "https://a/x")).toThrow(
      "直播",
    );
    expect(() =>
      parseHls(
        '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="key"\n#EXT-X-ENDLIST',
        "https://a/x",
      ),
    ).toThrow("加密");
  });
  it("接受 AES-128 和普通点播", () => {
    expect(
      parseHls(
        '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key"\n#EXT-X-ENDLIST',
        "https://a/x",
      ).videos,
    ).toHaveLength(1);
    expect(attrs('URI="a,b",METHOD=AES-128').URI).toBe("a,b");
  });
});
const wrap = (body: string, attrs = "") =>
  `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" mediaPresentationDuration="PT6S" ${attrs}><Period><AdaptationSet mimeType="video/mp4">${body}</AdaptationSet></Period></MPD>`;
describe("DASH", () => {
  it("解析固定时长与模板补零", () => {
    const x = parseDash(
      wrap(
        '<SegmentTemplate timescale="1" duration="2" initialization="init-$RepresentationID$.mp4" media="$Number%03d$.m4s"/><Representation id="v" height="180"/>',
      ),
      "https://a/master.mpd",
    );
    expect(x.videos[0].segments?.map((x) => x.url)).toEqual([
      "https://a/init-v.mp4",
      "https://a/001.m4s",
      "https://a/002.m4s",
      "https://a/003.m4s",
    ]);
  });
  it("解析时间轴的 -1 重复和起始编号", () => {
    const x = parseDash(
      wrap(
        '<Representation id="v"><SegmentTemplate startNumber="5" timescale="1" initialization="init.mp4" media="$Time$-$Number$.m4s"><SegmentTimeline><S t="0" d="2" r="-1"/></SegmentTimeline></SegmentTemplate></Representation>',
      ),
      "https://a/x",
    );
    expect(x.videos[0].segments?.[3].url).toBe("https://a/4-7.m4s");
  });
  it("解析 SegmentList、BaseURL 与范围", () => {
    const x = parseDash(
      wrap(
        '<Representation id="v"><BaseURL>parts/</BaseURL><SegmentList><Initialization sourceURL="init.mp4" range="0-99"/><SegmentURL media="x.m4s?sig=1" mediaRange="100-199"/></SegmentList></Representation>',
      ),
      "https://a/x",
    );
    expect(x.videos[0].segments?.[1]).toEqual({
      url: "https://a/parts/x.m4s?sig=1",
      range: "100-199",
    });
  });
  it("拒绝直播、DRM、多 Period、SegmentBase", () => {
    expect(() =>
      parseDash(wrap("<Representation/>", 'type="dynamic"'), "https://a/x"),
    ).toThrow("直播");
    expect(() =>
      parseDash(wrap("<ContentProtection/><Representation/>"), "https://a/x"),
    ).toThrow("DRM");
    expect(() =>
      parseDash("<MPD><Period/><Period/></MPD>", "https://a/x"),
    ).toThrow("Period");
    expect(() =>
      parseDash(
        wrap("<Representation><SegmentBase/></Representation>"),
        "https://a/x",
      ),
    ).toThrow("寻址");
  });
});
describe("网络错误", () => {
  it("401 不重试", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response("", { status: 401 }));
    vi.stubGlobal("fetch", fetch);
    await expect(request("https://a")).rejects.toThrow("401");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("临时错误最多重试三次", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn().mockResolvedValue(new Response("", { status: 503 }));
    vi.stubGlobal("fetch", fetch);
    const result = request("https://a").catch((e) => e);
    await vi.runAllTimersAsync();
    expect((await result).message).toBe("HTTP 503");
    expect(fetch).toHaveBeenCalledTimes(4);
  });
  it("取消立即结束", async () => {
    const c = new AbortController();
    c.abort();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new DOMException("cancel", "AbortError")),
    );
    await expect(
      request("https://a", { signal: c.signal }),
    ).rejects.toHaveProperty("name", "AbortError");
  });
});

describe("下载并发限制", () => {
  it("请求完成前占用并发槽，取消等待不会泄漏槽", async () => {
    const { limitConcurrency } = await import("../src/net");
    const limited = limitConcurrency(1);
    let release!: () => void;
    const c = new AbortController();
    let running = false;
    const first = limited(async () => {
      running = true;
      await new Promise<void>((resolve) => (release = resolve));
      return 1;
    }, c.signal);
    await Promise.resolve();
    expect(running).toBe(true);
    const waiting = new AbortController();
    const second = limited(async () => 2, waiting.signal).catch((e) => e);
    waiting.abort();
    expect((await second).name).toBe("AbortError");
    release();
    expect(await first).toBe(1);
    expect(await limited(async () => 3, c.signal)).toBe(3);
  });
});

it("拒绝无法正确归一化的 DASH 时间偏移", () => {
  expect(() =>
    parseDash(
      wrap(
        '<Representation><SegmentTemplate presentationTimeOffset="100" initialization="init.mp4" media="$Number$.m4s" duration="2"/></Representation>',
      ),
      "https://a/x",
    ),
  ).toThrow("presentationTimeOffset");
});

it("HLS 响应体停滞会超时退出并取消读取", async () => {
  vi.useFakeTimers();
  const { saveResponse } = await import("../src/net");
  const cancelled = vi.fn();
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValue(
        new Response(new ReadableStream({ cancel: cancelled })),
      ),
  );
  const result = saveResponse(
    "https://a",
    {},
    new WritableStream(),
    () => {},
    1000,
  ).catch((e) => e);
  await vi.advanceTimersByTimeAsync(1001);
  expect((await result).message).toContain("没有返回数据");
  expect(cancelled).toHaveBeenCalled();
});

it("HLS 持续收到数据时重置空闲超时，允许长时间下载", async () => {
  vi.useFakeTimers();
  const { saveResponse } = await import("../src/net");
  let source!: ReadableStreamDefaultController<Uint8Array>;
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      new Response(
        new ReadableStream({
          start(c) {
            source = c;
          },
        }),
      ),
    ),
  );
  let bytes = 0;
  const result = saveResponse(
    "https://a",
    {},
    new WritableStream(),
    (n) => (bytes += n),
    1000,
  );
  for (let i = 0; i < 4; i++) {
    await vi.advanceTimersByTimeAsync(600);
    source.enqueue(new Uint8Array(10));
    await vi.advanceTimersByTimeAsync(0);
  }
  source.close();
  await result;
  expect(bytes).toBe(40);
});
