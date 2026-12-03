import { describe, expect, it } from "vitest";
import {
  EchoPolicy,
  EchoReconciler,
  isSensitivePrompt,
  ReattachCoalescer,
  type SafetyContext,
  safePresentation,
  syncState,
} from "./echo";

const calm: SafetyContext = { alternateScreen: false, mouseTracking: false, sensitivePrompt: false };

/** A policy that has seen "a" typed and echoed, which is what makes guessing safe. */
function learned(): EchoPolicy {
  const policy = new EchoPolicy();
  policy.observeInput("a", calm);
  policy.observeAuthoritative("a", calm);
  return policy;
}

describe("EchoPolicy", () => {
  it("guesses nothing until it has seen a typed character echoed back unchanged", () => {
    const policy = new EchoPolicy();
    expect(policy.presentation("b", calm)).toBeNull();
    policy.observeInput("a", calm);
    expect(policy.presentation("b", calm)).toBeNull();
    policy.observeAuthoritative("a", calm);
    expect(policy.state).toBe("safe");
    expect(policy.presentation("b", calm)).toBe("b");
  });

  it("does not learn from a paste or from output that isn't the echo", () => {
    const pasted = new EchoPolicy();
    pasted.observeInput("hello", calm);
    pasted.observeAuthoritative("hello", calm);
    expect(pasted.state).toBe("unknown");
    const other = new EchoPolicy();
    other.observeInput("a", calm);
    other.observeAuthoritative("z", calm);
    expect(other.state).toBe("unknown");
  });

  it("suspends on a password prompt, a full-screen program and mouse tracking, and has to learn again", () => {
    for (const unsafe of [
      { ...calm, sensitivePrompt: true },
      { ...calm, alternateScreen: true },
      { ...calm, mouseTracking: true },
    ]) {
      const policy = learned();
      expect(policy.presentation("b", unsafe)).toBeNull();
      expect(policy.state).toBe("unknown");
      expect(policy.presentation("b", calm)).toBeNull();
    }
  });

  it("stops on output with a control sequence it doesn't model", () => {
    const policy = learned();
    policy.observeAuthoritative("\x1b[?2004h", calm);
    expect(policy.state).toBe("unknown");
    const bell = learned();
    bell.observeAuthoritative("\x07", calm);
    expect(bell.state).toBe("unknown");
  });

  it("stops when the shell echoes something other than what was guessed", () => {
    const policy = learned();
    expect(policy.presentation("b", calm)).toBe("b");
    policy.observeAuthoritative("c", calm);
    expect(policy.state).toBe("unknown");
  });

  it("learns again after a submitted line, and after a timeout", () => {
    const policy = learned();
    expect(policy.presentation("\r", calm)).toBe("\r\n");
    expect(policy.state).toBe("unknown");
    const slow = learned();
    slow.timeout();
    expect(slow.state).toBe("unknown");
  });

  it("guesses only edits that are certain", () => {
    expect(safePresentation("x")).toBe("x");
    expect(safePresentation("\x7f")).toBe("\b \b");
    expect(safePresentation("\x1b[D")).toBe("\x1b[D");
    expect(safePresentation("\x1b[A")).toBeNull();
    expect(safePresentation("\x03")).toBeNull();
    expect(safePresentation("\t")).toBeNull();
    expect(safePresentation("ab")).toBeNull();
  });
});

describe("isSensitivePrompt", () => {
  it("recognises lines that ask for something secret", () => {
    expect(isSensitivePrompt("[sudo] password for sam: ")).toBe(true);
    expect(isSensitivePrompt("Enter passphrase for key '/home/sam/.ssh/id_ed25519': ")).toBe(true);
    expect(isSensitivePrompt("Verification code: ")).toBe(true);
    expect(isSensitivePrompt("sam@box:~$ ")).toBe(false);
    expect(isSensitivePrompt("cat password.txt")).toBe(false);
  });
});

describe("EchoReconciler", () => {
  it("keeps the real screen and adds the real output to it, never removing anything", () => {
    const r = new EchoReconciler();
    expect(r.pending).toBe(false);
    expect(r.appendAuthoritative("x")).toBeNull();
    r.begin("$ ls");
    expect(r.pending).toBe(true);
    expect(r.appendAuthoritative(" -l")).toBe("$ ls -l");
    expect(r.appendAuthoritative("\r\n")).toBe("$ ls -l\r\n");
    expect(r.rollback()).toBe("$ ls -l\r\n");
    r.clear();
    expect(r.pending).toBe(false);
    expect(r.rollback()).toBeNull();
  });
});

describe("ReattachCoalescer", () => {
  it("runs one at a time and keeps a single follow-up for requests that arrive meanwhile", () => {
    const c = new ReattachCoalescer();
    expect(c.request()).toBe(true);
    expect(c.request()).toBe(false);
    expect(c.request()).toBe(false);
    expect(c.settled()).toBe(true);
    expect(c.request()).toBe(true);
    expect(c.settled()).toBe(false);
  });
});

describe("syncState", () => {
  it("reads the stream first, then whether the replay is on screen and no guess is showing", () => {
    expect(syncState("disconnected", true, false)).toBe("disconnected");
    expect(syncState("connecting", true, false)).toBe("connecting");
    expect(syncState("connected", false, false)).toBe("syncing");
    expect(syncState("connected", true, true)).toBe("syncing");
    expect(syncState("connected", true, false)).toBe("synced");
  });
});
