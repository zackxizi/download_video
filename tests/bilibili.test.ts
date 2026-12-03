import { describe, expect, it } from "vitest";
import { biliInspection, biliPage, biliTrackUrl } from "../src/bilibili";

const media = (file: string) =>
  `https://cdn.bilivideo.com/upgcxcode/${file}.m4s?token=A%2BB`;

describe("B 站分轨", () => {
  it("保留分 P 和签名，隔离其他站点", () => {
    expect(
      biliPage(
        "https://www.bilibili.com/video/BV1u1pq62EMv/?p=2&spm_id_from=foo",
      ),
    ).toBe("https://www.bilibili.com/video/BV1u1pq62EMv/?p=2");
    expect(biliPage("blob:https://www.bilibili.com/id")).toBeUndefined();
    expect(
      biliPage("https://www.bilibili.com.example.com/video/BV1u1pq62EMv/"),
    ).toBeUndefined();
    expect(biliTrackUrl("https://notbilivideo.com/a.m4s")).toBeUndefined();
    expect(biliTrackUrl(media("v"))).toBe(media("v"));
  });
  it("只有同时找到两种轨道才列出选项，同清晰度优先 AVC", () => {
    const video = [
      { id: 64, height: 720, codecs: "hvc1", url: media("hevc") },
      { id: 32, height: 480, codecs: "avc1", url: media("low") },
      {
        id: 64,
        height: 720,
        codecs: "avc1",
        url: "https://example.org/bad.m4s",
        backups: [media("avc"), media("backup")],
      },
    ];
    expect(biliInspection({ video, audio: [] })).toBeUndefined();
    const info = biliInspection({
      video,
      audio: [{ id: 30280, url: media("audio"), bandwidth: 192000 }],
    });
    expect(info?.videos.map((v) => v.id)).toEqual([
      "64:avc1",
      "64:hvc1",
      "32:avc1",
    ]);
    expect(info?.videos[0].segments).toEqual([
      { url: media("avc"), backups: [media("backup")] },
    ]);
    expect(info?.audios[0].segments?.[0].url).toBe(media("audio"));
  });
  it("受保护的视频不提供可下载轨道", () => {
    expect(
      biliInspection({
        protected: true,
        video: [{ url: media("v") }],
        audio: [{ url: media("a") }],
      }),
    ).toMatchObject({
      videos: [],
      audios: [],
      error: expect.stringContaining("受保护"),
    });
  });
});
