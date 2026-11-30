import { describe, expect, it } from "vitest";
import {
  autoplayCheck,
  browserFamily,
  displayOrigin,
  originCheck,
  wakeLockCheck,
} from "./environment";
import { TEST_VIDEOS, nextTestVideo } from "./test-videos";
import { parseKnownHosts } from "@/lib/known-hosts";

const loc = (hostname: string, port = "4001", protocol = "http:") => ({ hostname, port, protocol });
// An example install's names (ENCORE_KNOWN_HOSTS).
const HOSTS = parseKnownHosts("192.168.1.50.nip.io,100.64.0.7=karaoke-box.example.ts.net");

describe("originCheck", () => {
  it("passes a page opened by name", () => {
    expect(originCheck(loc("karaoke-box.example.ts.net"))).toEqual({
      kind: "named",
      host: "karaoke-box.example.ts.net",
    });
    expect(originCheck(loc("192.168.1.50.nip.io")).kind).toBe("named");
  });
  it("flags a bare IP and offers this install's name for it", () => {
    expect(originCheck(loc("192.168.1.50"), HOSTS)).toEqual({
      kind: "numeric",
      host: "192.168.1.50",
      named: "http://192.168.1.50.nip.io:4001",
    });
    expect(originCheck(loc("100.64.0.7"), HOSTS)).toMatchObject({
      named: "http://karaoke-box.example.ts.net:4001",
    });
  });
  it("flags an unknown IP without inventing a name", () => {
    expect(originCheck(loc("10.0.0.7"), HOSTS)).toEqual({
      kind: "numeric",
      host: "10.0.0.7",
      named: null,
    });
    expect(originCheck(loc("[::1]")).kind).toBe("numeric");
  });
});

describe("wakeLockCheck", () => {
  it("separates 'needs HTTPS' from 'this browser can't'", () => {
    expect(wakeLockCheck(true, true)).toBe("available");
    expect(wakeLockCheck(false, false)).toBe("needs-https");
    expect(wakeLockCheck(true, false)).toBe("unsupported");
  });
});

describe("autoplayCheck", () => {
  it("reports the browser's own answer", () => {
    expect(autoplayCheck({ getAutoplayPolicy: () => "allowed" })).toBe("allowed");
    expect(autoplayCheck({ getAutoplayPolicy: () => "allowed-muted" })).toBe("allowed-muted");
    expect(autoplayCheck({ getAutoplayPolicy: () => "disallowed" })).toBe("disallowed");
  });
  it("says 'unknown' when the browser doesn't say, rather than guessing", () => {
    expect(autoplayCheck({})).toBe("unknown");
    expect(autoplayCheck({ getAutoplayPolicy: () => "something-new" })).toBe("unknown");
    expect(
      autoplayCheck({
        getAutoplayPolicy: () => {
          throw new TypeError();
        },
      }),
    ).toBe("unknown");
  });
});

describe("browserFamily", () => {
  const UA = {
    chrome:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
    edge: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36 Edg/142.0.0.0",
    safariMac:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15",
    safariIos:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1",
    chromeIos:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/142.0 Mobile/15E148 Safari/604.1",
    firefox: "Mozilla/5.0 (X11; Linux x86_64; rv:145.0) Gecko/20100101 Firefox/145.0",
    opera:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36 OPR/125.0",
  };
  it("picks the advice to open first", () => {
    expect(browserFamily(UA.chrome)).toBe("chrome");
    expect(browserFamily(UA.edge)).toBe("edge");
    expect(browserFamily(UA.safariMac)).toBe("safari");
    expect(browserFamily(UA.safariIos)).toBe("safari");
    expect(browserFamily(UA.firefox)).toBe("firefox");
  });
  it("opens nothing for browsers it doesn't have steps for", () => {
    expect(browserFamily(UA.chromeIos)).toBe("other");
    expect(browserFamily(UA.opera)).toBe("other");
    expect(browserFamily("")).toBe("other");
  });
});

describe("helpers", () => {
  it("shows an origin without its scheme", () => {
    expect(displayOrigin("http://karaoke-box.example.ts.net:4001")).toBe(
      "karaoke-box.example.ts.net:4001",
    );
  });
  it("cycles through the test videos", () => {
    expect(nextTestVideo(TEST_VIDEOS[0].videoId)).toBe(TEST_VIDEOS[1]);
    expect(nextTestVideo(TEST_VIDEOS.at(-1)!.videoId)).toBe(TEST_VIDEOS[0]);
    expect(nextTestVideo(null)).toBe(TEST_VIDEOS[0]);
    expect(new Set(TEST_VIDEOS.map((v) => v.videoId)).size).toBe(TEST_VIDEOS.length);
  });
});
