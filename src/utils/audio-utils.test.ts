import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  fetchAudioBlob,
  getAudioMimeTypeFromUrl,
  getBrowserHelp,
  normalizeAudioUrl,
} from "./audio-utils";

// [Reason] A wrong shortcut would mislead users, so cover each browser/OS combination shown in the error.
describe("getBrowserHelp", () => {
  const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)";
  const win = "Mozilla/5.0 (Windows NT 10.0; Win64; x64)";
  const webkit = "AppleWebKit/537.36 (KHTML, like Gecko)";
  const safari = `${mac} AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15`;
  const cases: [string, number, string, string | null][] = [
    [safari, 0, "Safari", "Cmd + Option + R"],
    [safari, 5, "Safari", null],
    [`${mac} ${webkit} Chrome/140.0.0.0 Safari/537.36`, 0, "Chrome", "Cmd + Shift + R"],
    [`${win} ${webkit} Chrome/140.0.0.0 Safari/537.36`, 10, "Chrome", "Ctrl + Shift + R"],
    [`${win} ${webkit} Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0`, 0, "Edge", "Ctrl + Shift + R"],
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0", 0, "Firefox", "Ctrl + Shift + R"],
    [`Mozilla/5.0 (Linux; Android 10; K) ${webkit} Chrome/140.0.0.0 Mobile Safari/537.36`, 5, "Chrome", null],
  ];
  for (const [ua, touch, browser, hardRefresh] of cases) {
    it(`${browser}, touch ${touch}: ${hardRefresh ?? "no shortcut"} (${ua.slice(13, 30)})`, () => {
      assert.deepEqual(getBrowserHelp(ua, touch), { browser, hardRefresh });
    });
  }
});

// [Reason] Cover the recovery download that replaces false "format not supported" errors.
describe("fetchAudioBlob", () => {
  const url = "https://example.com/a.wav";

  it("retries a network failure, bypasses cache, and sets the wav type", async (t) => {
    let calls = 0;
    t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
      calls += 1;
      assert.equal(init?.cache, "reload");
      if (calls === 1) throw new TypeError("Failed to fetch");
      return new Response("data");
    });
    const blob = await fetchAudioBlob(url, { retryDelaysMs: [0] });
    assert.equal(calls, 2);
    assert.equal(blob.type, "audio/wav");
    assert.equal(blob.size, 4);
  });

  it("does not retry a missing file", async (t) => {
    const mock = t.mock.method(
      globalThis,
      "fetch",
      async () => new Response("", { status: 404 })
    );
    await assert.rejects(fetchAudioBlob(url, { retryDelaysMs: [0] }), /HTTP 404/);
    assert.equal(mock.mock.callCount(), 1);
  });

  it("reports a connection problem after the last retry", async (t) => {
    t.mock.method(globalThis, "fetch", async () => {
      throw new TypeError("Failed to fetch");
    });
    await assert.rejects(
      fetchAudioBlob(url, { retryDelaysMs: [0] }),
      /Check your connection/
    );
  });
});

describe("normalizeAudioUrl", () => {
  it("trims surrounding whitespace", () => {
    assert.equal(
      normalizeAudioUrl("  https://example.com/a.wav  "),
      "https://example.com/a.wav"
    );
  });

  it("returns empty string for missing values", () => {
    assert.equal(normalizeAudioUrl(null), "");
    assert.equal(normalizeAudioUrl(undefined), "");
  });
});

describe("getAudioMimeTypeFromUrl", () => {
  it("detects wav after trimming", () => {
    assert.equal(
      getAudioMimeTypeFromUrl(" https://monlam-ai-stt.s3.amazonaws.com/x.wav "),
      "audio/wav"
    );
  });
});
