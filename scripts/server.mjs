import http from "node:http";
import { createReadStream, statSync } from "node:fs";
import { resolve, extname, sep } from "node:path";
const root = resolve("fixtures");
const attempts = new Map();
const server = http.createServer((req, res) => {
  const u = new URL(req.url, "http://localhost");
  if (u.pathname === "/forbidden") {
    res.writeHead(403).end();
    return;
  }
  if (u.pathname === "/expired") {
    res.writeHead(410).end();
    return;
  }
  let path = u.pathname;
  if (path === "/retry.mp4" || path === "/retry") {
    const count = attempts.get(path) || 0;
    attempts.set(path, count + 1);
    if (count < 2) {
      res.writeHead(503).end();
      return;
    }
    path = "/media/sample.mp4";
  }
  if (path === "/large") path = "/media/large.mp4";
  if (path === "/slow") path = "/media/sample.mp4";
  if (path === "/no-extension" || path === "/no-range")
    path = "/media/sample.mp4";
  if (path === "/") path = "/index.html";
  const file = resolve(root, "." + path);
  if (!file.startsWith(root + sep)) {
    res.writeHead(403).end();
    return;
  }
  try {
    const size = statSync(file).size;
    const types = {
      ".html": "text/html; charset=utf-8",
      ".js": "text/javascript",
      ".mp4": "video/mp4",
      ".webm": "video/webm",
      ".m3u8": "application/vnd.apple.mpegurl",
      ".mpd": "application/dash+xml",
      ".ts": "video/mp2t",
      ".m4s": "application/octet-stream",
    };
    const headers = {
      "Content-Type": types[extname(file)] || "application/octet-stream",
      "Accept-Ranges": "bytes",
      "Access-Control-Allow-Origin": "*",
    };
    let start = 0,
      end = size - 1;
    const range = req.headers.range;
    if (range && u.pathname !== "/no-range") {
      const m = /bytes=(\d+)-(\d*)/.exec(range);
      if (!m) {
        res.writeHead(416).end();
        return;
      }
      start = Number(m[1]);
      end = m[2] ? Math.min(Number(m[2]), end) : end;
      if (start >= size || end < start) {
        res.writeHead(416, { "Content-Range": `bytes */${size}` }).end();
        return;
      }
      headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
    }
    headers["Content-Length"] = end - start + 1;
    res.writeHead(range && u.pathname !== "/no-range" ? 206 : 200, headers);
    if (req.method === "HEAD") res.end();
    else if (u.pathname === "/slow") {
      const stream = createReadStream(file, {
        start,
        end,
        highWaterMark: 4096,
      });
      stream.on("data", (chunk) => {
        stream.pause();
        res.write(chunk);
        setTimeout(() => stream.resume(), 150);
      });
      stream.on("end", () => res.end());
      res.on("close", () => stream.destroy());
    } else createReadStream(file, { start, end }).pipe(res);
  } catch {
    res.writeHead(404).end();
  }
});
const port = Number(process.env.VIDEO_FIXTURE_PORT || 8765);
server.listen(port, "127.0.0.1", () =>
  console.log(`Test page: http://127.0.0.1:${port}`),
);
