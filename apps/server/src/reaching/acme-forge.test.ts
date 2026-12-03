import { generateKeyPairSync } from "node:crypto";
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";

// acme-client brings in node-forge. Load the copy it resolves, so this checks what actually ships.
const require = createRequire(createRequire(import.meta.url).resolve("acme-client"));
// biome-ignore lint/suspicious/noExplicitAny: node-forge has no bundled types and isn't a direct dependency.
type Forge = any;
const forge: Forge = require("node-forge");

const CA_TRUE = forge.util.hexToBytes("30030101ff");

function keys() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    privateKey: forge.pki.privateKeyFromPem(privateKey.export({ type: "pkcs1", format: "pem" })),
    publicKey: forge.pki.publicKeyFromPem(publicKey.export({ type: "spki", format: "pem" })),
  };
}

function certificate(
  subject: string,
  own: { publicKey: Forge },
  issuer: { name: string; privateKey: Forge },
  extensions: object[],
) {
  const cert = forge.pki.createCertificate();
  cert.publicKey = own.publicKey;
  cert.serialNumber = String(Math.floor(Math.random() * 1e9) + 1);
  cert.validity.notBefore = new Date(Date.now() - 60_000);
  cert.validity.notAfter = new Date(Date.now() + 86_400_000);
  cert.setSubject([{ name: "commonName", value: subject }]);
  cert.setIssuer([{ name: "commonName", value: issuer.name }]);
  cert.setExtensions(extensions);
  cert.sign(issuer.privateKey, forge.md.sha256.create());
  // Parse it back, as a verifier would see it, so every extension's fields are decoded.
  return forge.pki.certificateFromPem(forge.pki.certificateToPem(cert));
}

function chainWithIntermediate(extensions: object[]): () => boolean {
  const rootKeys = keys();
  const root = certificate("Root", rootKeys, { name: "Root", privateKey: rootKeys.privateKey }, [
    { name: "basicConstraints", cA: true, critical: true },
    { name: "keyUsage", keyCertSign: true, cRLSign: true },
  ]);
  const middleKeys = keys();
  const middle = certificate(
    "Not a CA",
    middleKeys,
    { name: "Root", privateKey: rootKeys.privateKey },
    extensions,
  );
  const leaf = certificate(
    "victim.example.org",
    keys(),
    { name: "Not a CA", privateKey: middleKeys.privateKey },
    [{ name: "basicConstraints", cA: false }],
  );
  return () => forge.pki.verifyCertificateChain(forge.pki.createCaStore([root]), [leaf, middle]);
}

// GHSA-5x38-2vff-x55p: node-forge <= 1.4.0 read basicConstraints from the deprecated 2.5.29.10 / 2.5.29.13
// extensions too, so an end-entity certificate could pass as a CA.
describe("node-forge chain verification (GHSA-5x38-2vff-x55p)", () => {
  it("rejects a non-CA certificate that hides behind a deprecated basicConstraints OID", () => {
    for (const id of ["2.5.29.10", "2.5.29.13"]) {
      const verify = chainWithIntermediate([
        { id, value: CA_TRUE },
        { name: "basicConstraints", cA: false },
      ]);
      expect(verify, id).toThrow();
    }
  });

  it("rejects a certificate whose only basicConstraints uses a deprecated OID", () => {
    expect(chainWithIntermediate([{ id: "2.5.29.10", value: CA_TRUE }])).toThrow();
  });

  it("still accepts a genuine CA intermediate", () => {
    const verify = chainWithIntermediate([
      { name: "basicConstraints", cA: true, critical: true },
      { name: "keyUsage", keyCertSign: true },
    ]);
    expect(verify()).toBe(true);
  });
});

// GHSA-7wch-p9px-956x: node-forge <= 1.4.0 split PEM messages with a regular expression that backtracks
// polynomially when no matching END line follows, so a few tens of kilobytes blocked the event loop.
describe("node-forge PEM decoding (GHSA-7wch-p9px-956x)", () => {
  it("rejects crafted PEM without a matching END line in linear time", () => {
    const inputs = [
      `${" -----BEGIN I-----G-----END B".repeat(1000)}\x00`,
      `-----BEGIN CERTIFICATE-----${"\n".repeat(32 * 1024)}`,
    ];
    for (const pem of inputs) {
      const started = performance.now();
      expect(() => forge.pki.certificateFromPem(pem)).toThrow();
      // 1.4.0 takes about 24 s and 1.5 s on these; 1.4.1 takes a few milliseconds.
      expect(performance.now() - started).toBeLessThan(500);
    }
  });

  it("still decodes a message with encapsulated headers", () => {
    const [message] = forge.pem.decode(
      "-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: DES-EDE3-CBC,0011223344556677\n\nAAEC\n-----END RSA PRIVATE KEY-----\n",
    );
    expect(message.type).toBe("RSA PRIVATE KEY");
    expect(message.procType).toEqual({ version: "4", type: "ENCRYPTED" });
    expect(message.dekInfo).toEqual({ algorithm: "DES-EDE3-CBC", parameters: "0011223344556677" });
    expect(message.body).toBe("\x00\x01\x02");
  });
});

// GHSA-jc66-7q78-782g: node-forge <= 1.4.0 took a PKCS#12 iteration count of 0 (or less) from the input, and
// the key derivation then returned a constant key, so a forged PFX MAC or PBE-encrypted key passed with any password.
describe("node-forge PKCS#12 key derivation (GHSA-jc66-7q78-782g)", () => {
  it("rejects fewer than one iteration", () => {
    const salt = forge.util.createBuffer("saltsalt");
    for (const iter of [0, -1]) {
      expect(() => forge.pkcs12.generateKey("secret", salt, 3, iter, 20), String(iter)).toThrow(
        /iteration count/,
      );
    }
    expect(forge.pkcs12.generateKey("secret", salt, 3, 1, 20).length()).toBe(20);
  });

  it("rejects a PFX whose MAC uses zero iterations", () => {
    const pfx = forge.pkcs12.toPkcs12Asn1(keys().privateKey, null, "secret", { algorithm: "3des", count: 1 });
    // MacData is the PFX's third element: SEQUENCE { DigestInfo, macSalt, iterations }.
    pfx.value[2].value[2] = forge.asn1.create(
      forge.asn1.Class.UNIVERSAL,
      forge.asn1.Type.INTEGER,
      false,
      "\x00",
    );
    const der = forge.asn1.fromDer(forge.asn1.toDer(pfx));
    expect(() => forge.pkcs12.pkcs12FromAsn1(der, "anything")).toThrow(/iteration count/);
  });
});

// GHSA-8hrf-8g6f-7xwp: node-forge <= 1.4.0 failed a connection that got another record type in the middle of a
// fragmented handshake message, then threw a TypeError out of process(). TurnPanel never calls forge.tls.
describe("node-forge TLS record processing (GHSA-8hrf-8g6f-7xwp)", () => {
  function connection(server: boolean) {
    const errors: { message: string; fatal: boolean }[] = [];
    const c = forge.tls.createConnection({
      server,
      verifyClient: false,
      connected() {},
      tlsDataReady() {},
      dataReady() {},
      closed() {},
      error(_c: unknown, e: { message: string; alert?: { level: number } }) {
        errors.push({ message: e.message, fatal: e.alert?.level === forge.tls.Alert.Level.fatal });
      },
    });
    return { c, errors };
  }

  // A handshake record holding 2 of the 16 bytes its message header announces.
  const fragment = (type: string) => `16030100060${type}0000100301`;
  const others = {
    change_cipher_spec: "140301000101",
    alert: "15030100020228",
    application_data: "17030100020000",
    heartbeat: "18030100020000",
  };

  for (const [mode, type] of [
    ["server", "1"],
    ["client", "2"],
  ] as const) {
    for (const [name, record] of Object.entries(others)) {
      it(`fails the ${mode} connection without throwing when ${name} interrupts a fragment`, () => {
        const { c, errors } = connection(mode === "server");
        expect(() => c.process(forge.util.hexToBytes(fragment(type) + record))).not.toThrow();
        expect(errors).toEqual([{ message: "Invalid fragmented record.", fatal: true }]);
      });
    }
  }
});

// GHSA-hqq3-7jhf-c5jx: node-forge <= 1.4.0 processed received TLS records recursively, one stack level per
// record, so one chunk of a few thousand small records threw RangeError out of process(). TurnPanel never calls
// forge.tls (acme-client checks tls-alpn-01 with Node's tls); this keeps the shipped copy fixed anyway.
describe("node-forge TLS record processing (GHSA-hqq3-7jhf-c5jx)", () => {
  it("processes thousands of records in one chunk without exhausting the stack", () => {
    const errors: string[] = [];
    const connection = forge.tls.createConnection({
      server: true,
      verifyClient: false,
      connected() {},
      tlsDataReady() {},
      dataReady() {},
      closed() {},
      error(_c: Forge, e: { message: string }) {
        errors.push(e.message);
      },
    });
    // 5,000 heartbeat_request records with empty payloads, 8 bytes each, sent before any handshake.
    const record = forge.util.hexToBytes("1803010003010000");
    expect(() => connection.process(record.repeat(5000))).not.toThrow();
    expect(errors).toEqual([]);
  });
});

// GHSA-86w9-cpqp-85rv: node-forge <= 1.4.0 accepted RSA PKCS#1 v1.5 signatures whose DigestAlgorithm sequence
// carried extra elements, room enough to forge signatures for low-exponent keys. acme-client's forge helpers never
// verify a signature and TurnPanel's ACME code uses acme-client's native crypto; this keeps the shipped copy fixed.
describe("node-forge RSA signature verification (GHSA-86w9-cpqp-85rv)", () => {
  const { privateKey, publicKey } = keys();
  const asn1 = forge.asn1;
  const digest = () => forge.md.sha256.create().update("message", "utf8").digest().getBytes();

  function verifies(algorithmExtras: Forge[]): boolean {
    const digestInfo = asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [
      asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [
        asn1.create(
          asn1.Class.UNIVERSAL,
          asn1.Type.OID,
          false,
          asn1.oidToDer(forge.pki.oids.sha256).getBytes(),
        ),
        asn1.create(asn1.Class.UNIVERSAL, asn1.Type.NULL, false, ""),
        ...algorithmExtras,
      ]),
      asn1.create(asn1.Class.UNIVERSAL, asn1.Type.OCTETSTRING, false, digest()),
    ]);
    // Block type 1 with the private key is the raw PKCS#1 v1.5 signing operation.
    const signature = forge.pki.rsa.encrypt(asn1.toDer(digestInfo).getBytes(), privateKey, 0x01);
    try {
      return publicKey.verify(digest(), signature);
    } catch {
      return false;
    }
  }

  it("rejects extra elements in the DigestAlgorithm sequence", () => {
    const garbage = asn1.create(asn1.Class.UNIVERSAL, asn1.Type.OCTETSTRING, false, "\x00".repeat(16));
    expect(verifies([garbage])).toBe(false);
  });

  it("still accepts a well-formed signature", () => {
    expect(verifies([])).toBe(true);
  });
});

// GHSA-525v-9gp9-w22h: node-forge <= 1.4.0 checked a property that is never set for a missing server certificate,
// so a server that skipped its Certificate message made the client throw a TypeError out of process() instead of
// failing the handshake. TurnPanel never calls forge.tls; this keeps the shipped copy fixed anyway.
describe("node-forge TLS client without a server certificate (GHSA-525v-9gp9-w22h)", () => {
  const serverKeys = keys();
  const serverCert = certificate(
    "server.example.org",
    serverKeys,
    { name: "server.example.org", ...serverKeys },
    [],
  );

  function handshake(dropCertificate: boolean, accept: (verified: unknown) => unknown) {
    const events: { verify: [unknown, number][]; errors: string[]; closed: boolean } = {
      verify: [],
      errors: [],
      closed: false,
    };
    let toServer = "";
    let toClient = "";
    const server = forge.tls.createConnection({
      server: true,
      verifyClient: false,
      getCertificate: () => forge.pki.certificateToPem(serverCert),
      getPrivateKey: () => forge.pki.privateKeyToPem(serverKeys.privateKey),
      connected() {},
      tlsDataReady(c: Forge) {
        toClient += c.tlsData.getBytes();
      },
      dataReady() {},
      closed() {},
      error() {},
    });
    const client = forge.tls.createConnection({
      server: false,
      verify(_c: Forge, verified: unknown, depth: number, certs: Forge[]) {
        events.verify.push([verified, certs.length]);
        return depth === 0 ? accept(verified) : verified;
      },
      connected() {},
      tlsDataReady(c: Forge) {
        toServer += c.tlsData.getBytes();
      },
      dataReady() {},
      closed() {
        events.closed = true;
      },
      error(_c: Forge, e: { message: string }) {
        events.errors.push(e.message);
      },
    });
    client.handshake();
    server.process(toServer);
    // Split the server's first flight into records and drop the one carrying the Certificate message (type 11).
    const records: string[] = [];
    for (let i = 0; i < toClient.length; ) {
      const end = i + 5 + ((toClient.charCodeAt(i + 3) << 8) | toClient.charCodeAt(i + 4));
      records.push(toClient.slice(i, end));
      i = end;
    }
    const isCertificate = (r: string) => r.charCodeAt(0) === 22 && r.charCodeAt(5) === 11;
    expect(records.some(isCertificate)).toBe(true);
    const flight = records.filter((r) => !(dropCertificate && isCertificate(r))).join("");
    expect(() => client.process(flight)).not.toThrow();
    return events;
  }

  const insufficientSecurity = forge.tls.Alert.Description.insufficient_security;

  it("fails the handshake with insufficient_security instead of throwing", () => {
    const events = handshake(true, (verified) => verified);
    expect(events.verify).toEqual([[insufficientSecurity, 0]]);
    expect(events.errors).toEqual(["No server certificate provided. Not enough security."]);
    expect(events.closed).toBe(true);
  });

  it("fails the handshake even when verify accepts the missing certificate", () => {
    const events = handshake(true, () => true);
    expect(events.verify).toEqual([[insufficientSecurity, 0]]);
    expect(events.errors).toHaveLength(1);
    expect(events.closed).toBe(true);
  });

  it("still verifies a server that sends its certificate", () => {
    const events = handshake(false, () => true);
    expect(events.verify).toEqual([["forge.pki.UnknownCertificateAuthority", 1]]);
    expect(events.errors).toEqual([]);
    expect(events.closed).toBe(false);
  });
});

// GHSA-6wvx-3r32-xmcg: node-forge <= 1.4.0 stored a Set-Cookie in its forge.http cookie jar as
// cookies[name][path] on plain objects, so a server answering `__proto__=x; path=polluted` wrote
// Object.prototype.polluted. forge.http isn't in node-forge's index: neither acme-client nor TurnPanel loads it.
// This loads it from the shipped copy anyway and keeps the jar to its own properties.
describe("node-forge HTTP cookie jar (GHSA-6wvx-3r32-xmcg)", () => {
  require("node-forge/lib/tlssocket");
  require("node-forge/lib/http");

  function receive(setCookies: string[]) {
    // createClient logs itself at debug level; the socket pool is never used because nothing is sent.
    vi.spyOn(console, "debug").mockImplementation(() => {});
    const client = forge.http.createClient({
      url: "https://victim.example.org",
      persistCookies: false,
      socketPool: { flashApi: null, createSocket: () => ({}) },
    });
    vi.restoreAllMocks();
    const response = forge.http.createResponse();
    response.fields["Set-Cookie"] = setCookies;
    // What the client does with each cookie of a response it reads.
    const stored = response.getCookies().map((cookie: Forge) => client.setCookie(cookie));
    return { client, stored };
  }

  it("doesn't let a __proto__ cookie name or path reach Object.prototype", () => {
    const { client, stored } = receive([
      "__proto__=x; path=polluted",
      "name=x; path=__proto__",
      "constructor=x; path=prototype",
    ]);
    try {
      expect(stored[0]).toBe(false);
      expect(stored[1]).toBe(false);
      expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(Object.prototype.constructor).toBe(Object);
      expect(client.getCookie("__proto__")).toBeNull();
      expect(client.getCookie("constructor", "prototype").value).toBe("x");
    } finally {
      delete (Object.prototype as Record<string, unknown>).polluted;
    }
  });

  it("doesn't look up inherited properties as cookies", () => {
    const { client } = receive(["session=abc; path=/"]);
    expect(client.getCookie("toString")).toBeNull();
    expect(client.getCookie("session", "toString")).toBeNull();
    expect(client.removeCookie("hasOwnProperty")).toBe(false);
    expect(client.getCookie("session", "/").value).toBe("abc");
  });
});

// GHSA-5cwg-6vw7-rj6p: node-forge <= 1.4.0 took AES-GCM's tagLength option without checking it, so tagLength 0 with an
// empty tag decrypted anything and tagLength 8 left a one-byte tag to guess. acme-client never calls forge.cipher and
// TurnPanel doesn't import forge; this keeps the shipped copy fixed anyway.
describe("node-forge AES-GCM tag length (GHSA-5cwg-6vw7-rj6p)", () => {
  const key = forge.random.getBytesSync(16);
  const iv = forge.random.getBytesSync(12);

  function encrypt(tagLength?: number) {
    const cipher = forge.cipher.createCipher("AES-GCM", key);
    cipher.start(tagLength === undefined ? { iv } : { iv, tagLength });
    cipher.update(forge.util.createBuffer("secret"));
    cipher.finish();
    return { ciphertext: cipher.output.getBytes(), tag: cipher.mode.tag.getBytes() };
  }

  function decrypt(ciphertext: string, options: { tag: string; tagLength?: unknown }) {
    const decipher = forge.cipher.createDecipher("AES-GCM", key);
    decipher.start({ iv, ...options });
    decipher.update(forge.util.createBuffer(ciphertext));
    return decipher.finish() ? decipher.output.getBytes() : null;
  }

  it("rejects tag lengths GCM doesn't allow", () => {
    const { ciphertext, tag } = encrypt();
    for (const [tagLength, bytes] of [
      [0, 0],
      [8, 1],
      [16, 2],
      ["16", 2],
      [127, 16],
      [256, 16],
    ] as const) {
      expect(() => decrypt(ciphertext, { tag: tag.slice(0, bytes), tagLength }), String(tagLength)).toThrow(
        "Invalid tag length.",
      );
    }
  });

  it("rejects a tag shorter than the tag length", () => {
    const { ciphertext, tag } = encrypt();
    expect(() => decrypt(ciphertext, { tag: tag.slice(0, 1) })).toThrow(
      "Authentication tag does not match tag length.",
    );
    expect(() => decrypt(ciphertext, { tag: "" })).toThrow("Authentication tag does not match tag length.");
  });

  it("still checks full and truncated tags", () => {
    const full = encrypt();
    expect(decrypt(full.ciphertext, { tag: full.tag })).toBe("secret");
    expect(decrypt(full.ciphertext, { tag: "\x00".repeat(16) })).toBeNull();
    const short = encrypt(96);
    expect(short.tag).toHaveLength(12);
    expect(decrypt(short.ciphertext, { tag: short.tag, tagLength: 96 })).toBe("secret");
    expect(decrypt(short.ciphertext, { tag: "\x00".repeat(12), tagLength: 96 })).toBeNull();
  });
});
