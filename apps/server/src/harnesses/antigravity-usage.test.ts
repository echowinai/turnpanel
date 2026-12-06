import { describe, expect, it, vi } from "vitest";
import {
  antigravityAccessToken,
  antigravityQuotaWindows,
  type GrpcCall,
  protoFields,
  readAntigravityUsage,
} from "./antigravity-usage.js";

/** Google's FetchQuotaStatus answer for a Google AI Pro account, as agy 1.5.18 received it (2026-12-06). */
const ANSWER = Buffer.from(
  "0a420d0000803f120608a38cd5d80622330a0f636c617564652d6f7075732d352d35120f436c61756465204f70757320352e351a0f436c61756465204f70757320352e350a480d0000803f120608a38cd5d80622390a11636c617564652d736f6e6e65742d352d351211436c6175646520536f6e6e657420352e351a11436c6175646520536f6e6e657420352e350a5f0d0000803f120608a38cd5d80622500a1667656d696e692d332e312d666c6173682d696d616765121647656d696e6920332e3120466c61736820496d6167651a1e47656d696e6920332e3120466c61736820496d61676520507265766965770a540d0000803f120608a38cd5d80622450a1567656d696e692d332e352d666c6173682d6c697465121547656d696e6920332e3520466c617368204c6974651a1547656d696e6920332e3520466c617368204c6974650a450d0000803f120608a38cd5d80622360a1067656d696e692d332e382d666c617368121047656d696e6920332e3820466c6173681a1047656d696e6920332e3820466c61736812f3050afb0257697468696e20656163682067726f75702c206d6f64656c732073686172652061207765656b6c79206c696d697420616e64206120352d686f7572206c696d69742e2051756f746120697320636f6e73756d65642070726f706f7274696f6e616c6c7920746f2074686520636f7374206f662074686520746f6b656e732e20546875732c206c696d6974732077696c6c206c617374206c6f6e67657220776974682073686f72746572207461736b73206f72207573696e67206d6f726520636f73742d656666656374697665206d6f64656c732e2054686520352d686f7572206c696d697420736d6f6f746873206f7574206167677265676174652064656d616e6420746f20666169726c79206469737472696275746520676c6f62616c206361706163697479206163726f737320616c6c2075736572732c207768696c6520796f7572207765656b6c79206c696d69742069732074696564206469726563746c7920746f20796f757220696e646976696475616c20746965722e12ba010a0d47656d696e69204d6f64656c7312324d6f64656c732077697468696e20746869732067726f75703a2047656d696e6920466c6173682c2047656d696e692050726f1a3c0a0d67656d696e692d7765656b6c7912165765656b6c79204c696d69742052656d61696e696e6722067765656b6c792d0000803f3a0608d3f4f8d8061a370a0967656d696e692d356812194669766520486f7572204c696d69742052656d61696e696e67220235682d0000803f3a0608a38cd5d80612b5010a15436c6175646520616e6420475054206d6f64656c73123d4d6f64656c732077697468696e20746869732067726f75703a20436c61756465204f7075732c20436c6175646520536f6e6e65742c204750542d4f53531a300a0933702d7765656b6c7912165765656b6c79204c696d69742052656d61696e696e6722067765656b6c792d0000803f1a2b0a0533702d356812194669766520486f7572204c696d69742052656d61696e696e67220235682d0000803f",
  "hex",
);

/** A protobuf varint's bytes. */
const varint = (n: number): number[] => {
  const out: number[] = [];
  for (; n >= 0x80; n = Math.floor(n / 128)) out.push((n % 128) | 0x80);
  return [...out, n];
};

const NOW = Date.parse("2026-12-06T06:30:00Z");
const file = (expiry: string) =>
  JSON.stringify({ token: { access_token: "ya29.secret", expiry }, auth_method: "consumer" });

describe("antigravityQuotaWindows", () => {
  it("reads each group's 5-hour and weekly bucket, named by the group", () => {
    expect(antigravityQuotaWindows(ANSWER)).toEqual([
      { id: "gemini-weekly", label: "Gemini · Weekly", usedPercent: 0, resetsAt: "2026-12-13T06:25:23.000Z" },
      { id: "gemini-5h", label: "Gemini · 5 hours", usedPercent: 0, resetsAt: "2026-12-06T11:25:23.000Z" },
      { id: "3p-weekly", label: "Claude & GPT · Weekly", usedPercent: 0, resetsAt: null },
      { id: "3p-5h", label: "Claude & GPT · 5 hours", usedPercent: 0, resetsAt: null },
    ]);
  });

  it("turns the remaining fraction into the percentage used", () => {
    // Group "Gemini Models" with one bucket: id "gemini-5h", window "5h", remaining 0.75 (float32), reset 1796556323.
    const bucket = Buffer.concat([
      Buffer.from([0x0a, 9]),
      Buffer.from("gemini-5h"),
      Buffer.from([0x22, 2]),
      Buffer.from("5h"),
      Buffer.from([0x2d]),
      Buffer.from(new Float32Array([0.75]).buffer),
      Buffer.from([0x3a, 6, 0x08, ...varint(1796556323)]),
    ]);
    const group = Buffer.concat([
      Buffer.from([0x0a, 13]),
      Buffer.from("Gemini Models"),
      Buffer.from([0x1a, bucket.length]),
      bucket,
    ]);
    const summary = Buffer.concat([Buffer.from([0x12, group.length]), group]);
    const message = Buffer.concat([Buffer.from([0x12, summary.length]), summary]);
    expect(antigravityQuotaWindows(message)).toEqual([
      {
        id: "gemini-5h",
        label: "Gemini · 5 hours",
        usedPercent: 25,
        resetsAt: new Date(1796556323 * 1000).toISOString(),
      },
    ]);
  });

  it("refuses a malformed answer instead of guessing", () => {
    expect(() => protoFields(Buffer.from([0x12, 50, 1, 2]))).toThrow();
    expect(antigravityQuotaWindows(Buffer.alloc(0))).toEqual([]);
  });
});

describe("antigravityAccessToken", () => {
  it("reads agy's kept file and says when the token has run out", () => {
    expect(antigravityAccessToken(file("2026-12-06T07:00:00Z"), NOW)).toEqual({
      token: "ya29.secret",
      expired: false,
    });
    expect(antigravityAccessToken(file("2026-12-06T06:30:30Z"), NOW)?.expired).toBe(true);
    expect(antigravityAccessToken("not json", NOW)).toBeUndefined();
    expect(antigravityAccessToken("{}", NOW)).toBeUndefined();
  });
});

describe("readAntigravityUsage", () => {
  const url = "https://aicode.example/google.gca.aicode.v1alpha.PredictionService/FetchQuotaStatus";

  it("asks Google's quota service with the kept token and returns its windows", async () => {
    const call = vi.fn<GrpcCall>(async () => ({ status: 0, message: ANSWER }));
    const reading = await readAntigravityUsage({
      url,
      file: file("2026-12-06T07:00:00Z"),
      now: NOW,
      timeoutMs: 1000,
      call,
    });
    expect(call).toHaveBeenCalledWith(url, "ya29.secret", 1000);
    expect(reading).toMatchObject({ kind: "windows" });
    expect(reading.kind === "windows" && reading.windows).toHaveLength(4);
  });

  it("calls nothing for a token that has run out, and reads a refused one as expired", async () => {
    const call = vi.fn<GrpcCall>(async () => ({ status: 16, message: new Uint8Array() }));
    expect(
      await readAntigravityUsage({
        url,
        file: file("2026-12-06T06:00:00Z"),
        now: NOW,
        timeoutMs: 1000,
        call,
      }),
    ).toEqual({
      kind: "expired",
    });
    expect(call).not.toHaveBeenCalled();
    expect(
      await readAntigravityUsage({
        url,
        file: file("2026-12-06T07:00:00Z"),
        now: NOW,
        timeoutMs: 1000,
        call,
      }),
    ).toEqual({
      kind: "expired",
    });
  });

  it("says why when there is nothing to show, never with the token", async () => {
    const call = vi.fn<GrpcCall>(async () => ({ status: 12, message: new Uint8Array() }));
    const failed = await readAntigravityUsage({
      url,
      file: file("2026-12-06T07:00:00Z"),
      now: NOW,
      timeoutMs: 1000,
      call,
    });
    expect(failed).toEqual({ kind: "unavailable", reason: "Google's quota service answered 12" });
    expect(
      await readAntigravityUsage({ url, file: undefined, now: NOW, timeoutMs: 1000, call }),
    ).toMatchObject({
      kind: "unavailable",
    });
  });
});
