import { createServer } from "node:net";
import tls from "node:tls";
import { describe, expect, it } from "vitest";
import { httpDestination, parseClientHello, parseHttpHead, splitHostPort } from "./sniff.js";

/** A real ClientHello, captured from node's own TLS client. */
function clientHello(servername: string | undefined): Promise<Buffer> {
  return new Promise((resolve) => {
    const server = createServer((socket) => {
      socket.once("data", (d) => {
        resolve(d);
        socket.destroy();
        server.close();
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      const c = tls.connect({ host: "127.0.0.1", port, ...(servername ? { servername } : {}) });
      c.on("error", () => {});
    });
  });
}

describe("parseClientHello", () => {
  it("reads the server name", async () => {
    const hello = parseClientHello(await clientHello("API.Example.org"));
    expect(hello).toEqual({ status: "ok", serverName: "api.example.org" });
  });

  it("reports a hello without a server name", async () => {
    const hello = parseClientHello(await clientHello(undefined));
    expect(hello).toEqual({ status: "ok", serverName: undefined });
  });

  it("asks for more bytes when the record is cut short", async () => {
    const buf = await clientHello("api.example.org");
    expect(parseClientHello(buf.subarray(0, 3)).status).toBe("need_more");
    expect(parseClientHello(buf.subarray(0, buf.length - 10)).status).toBe("need_more");
  });

  it("says plain text is not TLS", () => {
    expect(parseClientHello(Buffer.from("GET / HTTP/1.1\r\n")).status).toBe("not_tls");
  });

  it("does not trust a record that lies about its lengths", async () => {
    const buf = Buffer.from(await clientHello("api.example.org"));
    buf.writeUInt16BE(0xffff, 5 + 4 + 2 + 32 + 1 + 32); // an impossible cipher suite count, after a 32-byte session id
    expect(parseClientHello(buf).status).not.toBe("ok");
  });
});

describe("parseHttpHead", () => {
  const request = "GET /a?b=1 HTTP/1.1\r\nHost: Api.Example.org:8080\r\nX-One: 1\r\n\r\nbody";

  it("parses the request line and headers", () => {
    const head = parseHttpHead(Buffer.from(request));
    expect(head.status).toBe("ok");
    if (head.status !== "ok") return;
    expect(head.method).toBe("GET");
    expect(head.target).toBe("/a?b=1");
    expect(head.headBytes).toBe(request.length - 4);
    expect(httpDestination(head)).toEqual({ host: "api.example.org", port: 8080 });
  });

  it("waits for the blank line", () => {
    expect(parseHttpHead(Buffer.from("GET / HTTP/1.1\r\nHost: a")).status).toBe("need_more");
  });

  it("rejects what is not HTTP", () => {
    expect(parseHttpHead(Buffer.from("hello\r\n\r\n")).status).toBe("invalid");
  });

  it("takes the destination of an absolute-form target", () => {
    const head = parseHttpHead(
      Buffer.from("GET http://files.example.org:81/x HTTP/1.1\r\nHost: other\r\n\r\n"),
    );
    if (head.status !== "ok") throw new Error("not parsed");
    expect(httpDestination(head)).toEqual({ host: "files.example.org", port: 81 });
  });
});

describe("splitHostPort", () => {
  it("handles names, ports and IPv6", () => {
    expect(splitHostPort("Example.org.", 443)).toEqual({ host: "example.org", port: 443 });
    expect(splitHostPort("example.org:8443", 443)).toEqual({ host: "example.org", port: 8443 });
    expect(splitHostPort("[2001:db8::1]:22", 443)).toEqual({ host: "2001:db8::1", port: 22 });
    expect(splitHostPort("example.org:99999", 443)).toBeUndefined();
  });
});
