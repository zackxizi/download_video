import {
  Input,
  UrlSource,
  BlobSource,
  ALL_FORMATS,
  Output,
  Mp4OutputFormat,
  StreamTarget,
  Conversion,
} from "mediabunny";
import type { Job, Segment } from "./types";
import { request, humanError, limitConcurrency, saveResponse } from "./net";
import { validateHls, attrs } from "./manifests";
const limited = limitConcurrency(4);
let controller: AbortController;
let inputs: Input[] = [];
let conversions: Conversion[] = [];
const report = (phase: string, progress: number) =>
  postMessage({ type: "progress", phase, progress });
// Some CDNs cap even an open-ended range. Continue from the returned byte
// offset until the complete fragmented MP4 representation is on disk.
async function downloadBiliTrack(part: FileSystemFileHandle, segment: Segment) {
  let failure: unknown;
  for (const url of [segment.url, ...(segment.backups || [])]) {
    controller.signal.throwIfAborted();
    const writer = await part.createWritable();
    let offset = 0;
    let total: number | undefined;
    try {
      do {
        const response = await request(url, {
          signal: controller.signal,
          credentials: "omit",
          redirect: "error",
          headers: { Range: `bytes=${offset}-` },
        });
        try {
          if (!response.body) throw new Error("B 站轨道响应为空");
          if (response.status === 200 && offset === 0) {
            const size = response.headers.get("Content-Length");
            if (size) total = Number(size);
            await response.body.pipeTo(writer, { signal: controller.signal });
            break;
          }
          const range = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(
            response.headers.get("Content-Range") || "",
          );
          if (
            response.status !== 206 ||
            !range ||
            Number(range[1]) !== offset ||
            Number(range[2]) < offset ||
            Number(range[2]) >= Number(range[3]) ||
            !Number.isSafeInteger(Number(range[3])) ||
            (total !== undefined && Number(range[3]) !== total)
          )
            throw new Error("B 站返回了无效的轨道字节范围");
          total = Number(range[3]);
          const next = Number(range[2]) + 1;
          let received = 0;
          const counted = response.body.pipeThrough(
            new TransformStream<Uint8Array, Uint8Array>({
              transform(chunk, sink) {
                received += chunk.byteLength;
                sink.enqueue(chunk);
              },
            }),
          );
          await counted.pipeTo(writer, {
            preventClose: true,
            preventAbort: true,
            signal: controller.signal,
          });
          if (received !== next - offset) throw new Error("B 站轨道传输不完整");
          offset = next;
          if (offset === total) await writer.close();
        } catch (e) {
          await response.body?.cancel().catch(() => {});
          throw e;
        }
      } while (offset < (total ?? Infinity));
      if (total !== undefined && (await part.getFile()).size !== total)
        throw new Error("B 站轨道传输不完整");
      return;
    } catch (e) {
      failure = e;
      await writer.abort().catch(() => {});
    }
  }
  throw failure || new Error("B 站轨道下载失败");
}
async function stage(
  dir: FileSystemDirectoryHandle,
  name: string,
  segments: Segment[],
  start: number,
  end: number,
  bili = false,
) {
  const handle = await dir.getFileHandle(name, { create: true });
  const target = await handle.createWritable();
  let done = 0;
  try {
    for (let batch = 0; batch < segments.length; batch += 4) {
      const group = segments.slice(batch, batch + 4);
      const settled = await Promise.allSettled(
        group.map(async (s, i) => {
          const part = await dir.getFileHandle(`part-${name}-${i}`, {
            create: true,
          });
          if (bili) {
            await downloadBiliTrack(part, s);
            return part;
          }
          const writer = await part.createWritable();
          try {
            const r = await request(s.url, {
              signal: controller.signal,
              headers: s.range ? { Range: `bytes=${s.range}` } : {},
            });
            if (s.range && r.status !== 206)
              throw new Error("服务器未正确响应分片字节范围请求");
            if (!r.body) throw new Error("媒体响应为空");
            await r.body.pipeTo(writer, { signal: controller.signal });
          } catch (e) {
            await writer.abort().catch(() => {});
            throw e;
          }
          return part;
        }),
      );
      const failure = settled.find((r) => r.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
      const files = settled.map(
        (r) => (r as PromiseFulfilledResult<FileSystemFileHandle>).value,
      );
      for (let i = 0; i < files.length; i++) {
        const file = await files[i].getFile();
        const reader = file.stream().getReader();
        while (true) {
          controller.signal.throwIfAborted();
          const r = await reader.read();
          if (r.done) break;
          await target.write(r.value);
        }
        await dir.removeEntry(`part-${name}-${i}`);
        report("下载分片", start + (end - start) * (++done / segments.length));
      }
    }
    await target.close();
    return new Input({
      source: new BlobSource(await handle.getFile()),
      formats: ALL_FORMATS,
    });
  } catch (e) {
    await target.abort().catch(() => {});
    throw e;
  }
}
async function run(job: Job) {
  controller = new AbortController();
  inputs = [];
  conversions = [];
  let receivedBytes = 0;
  let emitProgress = () => {};
  let root: FileSystemDirectoryHandle | undefined;
  try {
    root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(job.id, { create: true });
    report("准备视频", 0);
    const pairs: { input: Input; video: boolean; audio: boolean }[] = [];
    if (job.media.kind === "dash" || job.media.kind === "bilibili") {
      const bili = job.media.kind === "bilibili";
      if (bili && !job.audio?.segments?.length)
        throw new Error("未找到 B 站音轨");
      if (!job.video?.segments) throw new Error("请先选择视频清晰度");
      const v = await stage(dir, "video", job.video.segments, 0, 0.35, bili);
      inputs.push(v);
      pairs.push({ input: v, video: true, audio: false });
      if (job.audio?.segments) {
        const a = await stage(
          dir,
          "audio",
          job.audio.segments,
          0.35,
          0.55,
          bili,
        );
        inputs.push(a);
        pairs.push({ input: a, video: false, audio: true });
      }
    } else if (job.media.kind === "file") {
      const input = await stage(
        dir,
        "original",
        [{ url: job.media.url }],
        0,
        0.55,
      );
      inputs.push(input);
      pairs.push({ input, video: true, audio: true });
    } else {
      let responseIndex = 0;
      const initializationUrls = new Set<string>();
      const selected = job.video?.url || job.media.url;
      const master =
        job.media.kind === "hls" && job.audio?.url
          ? `#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="selected",DEFAULT=YES,AUTOSELECT=YES,URI="${job.audio.url}"\n#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="audio"\n${selected}\n`
          : null;
      const sourceUrl = master ? job.media.url : selected;
      const input = new Input({
        source: new UrlSource(sourceUrl, {
          maxCacheSize: 8 * 1024 * 1024,
          parallelism: 4,
          getRetryDelay: () => null,
          fetchFn: async (url, init) =>
            limited(async () => {
              controller.signal.throwIfAborted();
              const href = url instanceof Request ? url.url : String(url);
              if (master && href === sourceUrl)
                return new Response(master, {
                  headers: { "Content-Type": "application/vnd.apple.mpegurl" },
                });
              // Disk-backed responses keep individual network bodies out of the JS heap.
              const handle = await dir.getFileHandle(
                `response-${responseIndex++}`,
                { create: true },
              );
              const writer = await handle.createWritable();
              let r: Response;
              try {
                r = await saveResponse(
                  url,
                  {
                    ...init,
                    signal: AbortSignal.any([
                      controller.signal,
                      ...(init?.signal ? [init.signal] : []),
                    ]),
                  },
                  writer,
                  (bytes) => {
                    receivedBytes += bytes;
                    emitProgress();
                  },
                );
              } catch (e) {
                await writer.abort().catch(() => {});
                throw e;
              }
              const file = await handle.getFile();
              if (
                (await file.slice(0, 64).text())
                  .trimStart()
                  .startsWith("#EXTM3U")
              ) {
                const playlist = await file.text();
                validateHls(playlist);
                for (const line of playlist.split(/\r?\n/))
                  if (line.startsWith("#EXT-X-MAP:")) {
                    const a = attrs(line);
                    if (a.URI && !a.BYTERANGE)
                      initializationUrls.add(
                        new URL(a.URI, r.url || href).href,
                      );
                  }
              }
              if (
                initializationUrls.has(href) &&
                !r.headers.get("Content-Range")?.match(/bytes [1-9]/)
              ) {
                for (let pos = 0; pos + 8 <= file.size;) {
                  const header = new DataView(
                    await file.slice(pos, pos + 8).arrayBuffer(),
                  );
                  const size = header.getUint32(0);
                  const type = String.fromCharCode(
                    ...new Uint8Array(header.buffer, 4, 4),
                  );
                  if (type === "moof" || type === "mdat")
                    throw new Error(
                      "HLS 初始化分片包含媒体样本，暂不支持，已停止以避免丢失视频片段",
                    );
                  if (size < 8) break;
                  pos += size;
                }
              }
              const response = new Response(file.stream(), {
                status: r.status,
                headers: r.headers,
              });
              Object.defineProperties(response, {
                url: { value: r.url },
                redirected: { value: r.redirected },
                type: { value: r.type },
              });
              return response;
            }, controller.signal),
        }),
        formats: ALL_FORMATS,
      });
      inputs.push(input);
      pairs.push({ input, video: true, audio: true });
    }
    const outputHandle = await dir.getFileHandle("output.mp4", {
      create: true,
    });
    const writer = await outputHandle.createWritable();
    const output = new Output({
      format: new Mp4OutputFormat({ fastStart: "fragmented" }),
      target: new StreamTarget(
        new WritableStream({
          async write(chunk) {
            controller.signal.throwIfAborted();
            await writer.write({
              type: "write",
              position: chunk.position,
              data: chunk.data,
            });
          },
        }),
        { chunked: true, chunkSize: 1024 * 1024 },
      ),
    });
    try {
      for (const pair of pairs) {
        if (pair.video && !(await pair.input.getPrimaryVideoTrack()))
          throw new Error("未找到有效的视频轨");
        if (
          job.audio &&
          pair.audio &&
          !(await pair.input.getPrimaryAudioTrack())
        )
          throw new Error("所选音轨没有有效的音频数据");
        const c = await Conversion.init({
          input: pair.input,
          output,
          composable: true,
          tracks: "primary",
          copy: { mode: "forced" },
          video: pair.video ? {} : { discard: true },
          audio: pair.audio ? {} : { discard: true },
          showWarnings: false,
          trim:
            job.media.kind === "dash" || job.media.kind === "bilibili"
              ? { start: 0 }
              : undefined,
        });
        if (
          !c.isValid ||
          c.discardedTracks.some(
            (x) =>
              (x.track.type === "video" && pair.video) ||
              (x.track.type === "audio" && pair.audio),
          )
        )
          throw new Error(
            "视频或音频编码不能无损封装为 MP4，已停止，避免输出缺失音轨的文件",
          );
        conversions.push(c);
      }
      await output.start();
      let last = 0;
      const fractions = conversions.map(() => 0);
      const times = conversions.map(() => 0);
      const streaming = job.media.kind === "hls";
      emitProgress = () => {
        const now = Date.now();
        if (now - last < 500) return;
        last = now;
        const fraction = Math.min(...fractions);
        const seconds = Math.floor(Math.min(...times));
        const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
        report(
          streaming
            ? `下载并合并 · 已接收 ${(receivedBytes / 1048576).toFixed(1)} MB · 已处理 ${time}`
            : `无损合并为 MP4 · 已处理 ${time}`,
          (streaming ? 0 : 0.55) + (streaming ? 0.95 : 0.4) * fraction,
        );
      };
      conversions.forEach((c, i) => {
        c.onProgress = (fraction, time) => {
          fractions[i] = Number.isFinite(fraction)
            ? Math.max(0, Math.min(1, fraction))
            : 0;
          times[i] = time;
          emitProgress();
        };
      });
      emitProgress();
      // A single conversion already synchronizes its tracks. For separate inputs,
      // retain bounded interleaving, but finish based on actual EOF rather than raw input timestamps.
      for (
        let until = 5;
        conversions.some((c) => c.state !== "done");
        until += 5
      ) {
        controller.signal.throwIfAborted();
        await Promise.all(
          conversions
            .filter((c) => c.state !== "done")
            .map((c) => c.execute(conversions.length === 1 ? {} : { until })),
        );
      }
      report("正在完成 MP4 文件", 0.96);
      await output.finalize();
      await writer.close();
    } catch (e) {
      await writer.abort().catch(() => {});
      throw e;
    }
    inputs.forEach((x) => x.dispose());
    postMessage({ type: "ready", jobId: job.id });
  } catch (e) {
    inputs.forEach((x) => x.dispose());
    await root?.removeEntry(job.id, { recursive: true }).catch(() => {});
    postMessage({
      type: "error",
      error: humanError(e),
      cancelled: controller.signal.aborted,
    });
  }
}
onmessage = (e) => {
  if (e.data.type === "cancel") {
    controller?.abort();
    inputs.forEach((x) => x.dispose());
    conversions.forEach((x) => void x.cancel());
  } else if (e.data.type === "run") void run(e.data.job);
};
