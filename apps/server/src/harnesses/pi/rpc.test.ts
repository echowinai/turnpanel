import { describe, expect, it } from "vitest";
import type { HarnessProcess } from "../types.js";
import { AsyncQueue, JsonlReader, RpcChannel, RpcCommandError } from "./rpc.js";

const bytes = (s: string) => new TextEncoder().encode(s);

describe("JsonlReader", () => {
  it("joins records split across chunks", () => {
    const r = new JsonlReader();
    expect(r.push('{"type":"a"')).toEqual([]);
    expect(r.push('}\n{"type":"b"}\n{"ty')).toEqual(['{"type":"a"}', '{"type":"b"}']);
    expect(r.push('pe":"c"}\n')).toEqual(['{"type":"c"}']);
  });

  it("handles a multibyte character split between chunks", () => {
    const all = bytes('{"t":"é"}\n');
    const r = new JsonlReader();
    expect(r.push(all.subarray(0, 7))).toEqual([]);
    expect(r.push(all.subarray(7))).toEqual(['{"t":"é"}']);
  });

  it("strips a CR before the LF but keeps CRLF escaped inside strings", () => {
    const r = new JsonlReader();
    const lines = r.push('{"t":"a\\r\\nb"}\r\n{"t":"c"}\n');
    expect(lines).toEqual(['{"t":"a\\r\\nb"}', '{"t":"c"}']);
    expect(JSON.parse(lines[0] ?? "")).toEqual({ t: "a\r\nb" });
  });

  it("does not split on U+2028 or U+2029", () => {
    const r = new JsonlReader();
    const line = `{"t":"a b c"}`;
    expect(r.push(`${line}\n`)).toEqual([line]);
  });

  it("skips blank lines and returns an unterminated last record at the end", () => {
    const r = new JsonlReader();
    expect(r.push('\n\r\n{"a":1}\n{"b":2}')).toEqual(['{"a":1}']);
    expect(r.end()).toEqual(['{"b":2}']);
  });
});

function fakeProcess() {
  const out = new AsyncQueue<Uint8Array>();
  const written: string[] = [];
  const process: HarnessProcess = {
    write: async (d) => {
      written.push(typeof d === "string" ? d : new TextDecoder().decode(d));
    },
    closeStdin: async () => {},
    stdout: out,
    stderr: new AsyncQueue<Uint8Array>(),
    signal: async () => {},
    exited: new Promise(() => {}),
  };
  return { process, out, written };
}

describe("RpcChannel", () => {
  it("matches responses to commands by id, even out of order", async () => {
    const { process, out, written } = fakeProcess();
    const rpc = new RpcChannel(process);
    const a = rpc.command("get_state");
    const b = rpc.command("abort");
    expect(written.map((w) => JSON.parse(w).id)).toEqual(["1", "2"]);
    out.push(
      bytes(
        '{"id":"2","type":"response","command":"abort","success":true}\r\n{"id":"1","type":"response","command":"get_state","success":true,"data":{"sessionId":"s"}}\n',
      ),
    );
    expect(await a).toEqual({ sessionId: "s" });
    expect(await b).toBeUndefined();
  });

  it("rejects with pi's message when a command fails, and passes other records through", async () => {
    const { process, out } = fakeProcess();
    const rpc = new RpcChannel(process);
    const failing = rpc.command("compact");
    out.push(
      bytes(
        '{"type":"agent_start"}\n{"id":"1","type":"response","command":"compact","success":false,"error":"Nothing to compact"}\n',
      ),
    );
    await expect(failing).rejects.toBeInstanceOf(RpcCommandError);
    await expect(failing).rejects.toThrow("Nothing to compact");
    const next = await rpc.records[Symbol.asyncIterator]().next();
    expect(next.value).toEqual({ type: "agent_start" });
  });

  it("rejects waiting commands when pi's output ends, and keeps unreadable lines visible", async () => {
    const { process, out } = fakeProcess();
    const rpc = new RpcChannel(process);
    const waiting = rpc.command("get_state");
    out.push(bytes("not json\n"));
    out.close();
    await expect(waiting).rejects.toThrow("pi stopped");
    expect(rpc.unreadable).toEqual(["not json"]);
    await expect(rpc.command("abort")).rejects.toThrow("no longer running");
  });
});
