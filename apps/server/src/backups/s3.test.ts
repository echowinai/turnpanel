import { describe, expect, it } from "vitest";
import { checkBucket, objectUrl, signRequest } from "./s3.js";

describe("S3 for the connection check", () => {
  it("signs requests as AWS's own Signature Version 4 example does", () => {
    // docs.aws.amazon.com, "Signature Calculations for the Authorization Header", the GET Object example.
    const headers = signRequest({
      method: "GET",
      url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"),
      region: "us-east-1",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      now: new Date("2013-05-24T00:00:00Z"),
      payloadHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      headers: { Range: "bytes=0-9" },
    });
    expect(headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
  });

  it("addresses buckets by path or by host name", () => {
    const loc = {
      endpoint: "https://s3.example.test",
      bucket: "harbour-backups",
      region: "auto",
      accessKeyId: "a",
      secretAccessKey: "b",
    };
    expect(objectUrl({ ...loc, pathStyle: true }, "a b/c.txt").toString()).toBe(
      "https://s3.example.test/harbour-backups/a%20b/c.txt",
    );
    expect(objectUrl({ ...loc, pathStyle: false }, "", { prefix: "p/", "list-type": "2" }).toString()).toBe(
      "https://harbour-backups.s3.example.test/?list-type=2&prefix=p%2F",
    );
  });

  it("lists, writes and deletes, and says in words what failed", async () => {
    const seen: string[] = [];
    const ok = await checkBucket(
      {
        endpoint: "https://s3.example.test",
        bucket: "harbour-backups",
        region: "auto",
        pathStyle: true,
        accessKeyId: "a",
        secretAccessKey: "b",
      },
      "office/turnpanel/wsp_1",
      {
        fetch: async (url, init) => {
          seen.push(`${init.method} ${new URL(url).pathname}`);
          expect(init.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 /);
          return { status: 200, text: async () => "" };
        },
      },
    );
    expect(ok).toEqual([
      { step: "list", ok: true, message: "The bucket can be listed." },
      { step: "write", ok: true, message: "A test object was written and deleted." },
    ]);
    expect(seen[0]).toBe("GET /harbour-backups/");
    expect(seen[1]).toMatch(/^PUT \/harbour-backups\/office\/turnpanel\/wsp_1\/\.turnpanel-check-/);
    expect(seen[2]?.startsWith("DELETE ")).toBe(true);

    const refused = await checkBucket(
      {
        endpoint: "https://s3.example.test",
        bucket: "harbour-backups",
        region: "auto",
        pathStyle: true,
        accessKeyId: "a",
        secretAccessKey: "b",
      },
      "",
      { fetch: async () => ({ status: 403, text: async () => "<Error><Code>AccessDenied</Code></Error>" }) },
    );
    expect(refused).toEqual([
      { step: "list", ok: false, message: expect.stringContaining("refused the keys") },
    ]);

    const offline = await checkBucket(
      {
        endpoint: "https://s3.example.test",
        bucket: "b",
        region: "auto",
        pathStyle: true,
        accessKeyId: "a",
        secretAccessKey: "b",
      },
      "",
      {
        fetch: async () => {
          throw new Error("getaddrinfo ENOTFOUND s3.example.test");
        },
      },
    );
    expect(offline[0]?.message).toContain("couldn't reach s3.example.test");
  });
});
