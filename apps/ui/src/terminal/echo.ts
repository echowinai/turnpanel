/**
 * Conservative, visual-only local echo for a terminal tab (screens.md section 2, Terminal).
 *
 * xterm stays the only encoder of input and the shell stays the authority. This module knows nothing about the
 * terminal grid: the session snapshots the real screen before it shows a guess, and replaces the guess with that
 * snapshot plus the real output as soon as output arrives, a quiet moment passes, or the guess expires. Browser
 * xterm can't see every terminal mode, so a control sequence nobody modelled switches guessing off instead of
 * risking a wrong character on screen.
 */

export type EchoEligibility = "unknown" | "safe";

/** What the readout on the terminal says. */
export type SyncState = "connecting" | "syncing" | "synced" | "disconnected";

export interface SafetyContext {
  alternateScreen: boolean;
  mouseTracking: boolean;
  /** The cursor's line asks for a password, token or the like: nothing typed there is ever drawn early. */
  sensitivePrompt: boolean;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: this classifies terminal controls
const UNSAFE_CONTROL = /\x1b|[\x00-\x08\x0b-\x1f\x7f]/u;
// biome-ignore lint/suspicious/noControlCharactersInRegex: this classifies terminal controls
const PRINTABLE_INPUT = /^[^\x00-\x1f\x7f\r\n]+$/u;
const SENSITIVE_PROMPT =
  /(?:password|passphrase|pin|token|secret|verification(?:\s|-)?code)[^\r\n]{0,80}[:?]\s*$/i;

/** Whether a line on screen asks for something secret (`[sudo] password for sam:`). */
export const isSensitivePrompt = (line: string): boolean => SENSITIVE_PROMPT.test(line);

/** The readout: the stream's state, whether the screen came from the server's replay, and whether a guess is showing. */
export function syncState(
  transport: "connecting" | "connected" | "disconnected",
  hydrated: boolean,
  predictionPending: boolean,
): SyncState {
  if (transport === "disconnected") return "disconnected";
  if (transport === "connecting") return "connecting";
  return hydrated && !predictionPending ? "synced" : "syncing";
}

/** The small edit that is safe to draw before the shell answers, or null when the input isn't one. */
export function safePresentation(data: string): string | null {
  if (Array.from(data).length === 1 && PRINTABLE_INPUT.test(data)) return data;
  if (data === "\x7f" || data === "\b") return "\b \b";
  if (data === "\r" || data === "\n") return "\r\n";
  if (data === "\x1b[D" || data === "\x1b[C") return data;
  return null;
}

/**
 * Learns only from a typed character the shell echoed back unchanged. It never makes up bytes or models the cursor.
 * Any unsafe context, and any output with a control sequence in it, clears what it learned. A new attachment starts
 * from nothing.
 */
export class EchoPolicy {
  private eligibility: EchoEligibility = "unknown";
  private learningInput: string | null = null;
  private predictedInput = "";
  private confirmedPrediction = "";

  reset(): void {
    this.eligibility = "unknown";
    this.learningInput = null;
    this.predictedInput = "";
    this.confirmedPrediction = "";
  }

  timeout(): void {
    this.reset();
  }

  get state(): EchoEligibility {
    return this.eligibility;
  }

  observeInput(data: string, context: SafetyContext): void {
    if (this.isUnsafe(context)) return;
    if (this.eligibility !== "unknown") return;
    // A paste or a compound payload can't show the shell is in a plain line editor.
    this.learningInput = Array.from(data).length === 1 && PRINTABLE_INPUT.test(data) ? data : null;
  }

  observeAuthoritative(data: string, context: SafetyContext): void {
    if (this.isUnsafe(context)) return;
    if (UNSAFE_CONTROL.test(data)) {
      this.reset();
      return;
    }
    if (this.predictedInput) {
      this.confirmedPrediction += data;
      if (!this.predictedInput.startsWith(this.confirmedPrediction)) {
        this.reset();
        return;
      }
      if (this.confirmedPrediction === this.predictedInput) {
        this.predictedInput = "";
        this.confirmedPrediction = "";
      }
    }
    if (this.eligibility === "unknown" && this.learningInput === data) this.eligibility = "safe";
    this.learningInput = null;
  }

  presentation(data: string, context: SafetyContext): string | null {
    if (this.eligibility !== "safe" || this.isUnsafe(context)) return null;
    const presentation = safePresentation(data);
    if (presentation === null) return null;
    this.predictedInput += data;
    // A submitted line changes what the shell is doing, so it has to be learned again before the next guess.
    if (data === "\r" || data === "\n") this.eligibility = "unknown";
    return presentation;
  }

  private isUnsafe(context: SafetyContext): boolean {
    if (!context.alternateScreen && !context.mouseTracking && !context.sensitivePrompt) return false;
    this.reset();
    return true;
  }
}

/**
 * Holds the serialized real screen while a guess is on screen. It never deletes cells: the real output is added to
 * that snapshot and the whole thing is what replaces the guess.
 */
export class EchoReconciler {
  private base: string | null = null;
  private output = "";

  begin(authoritativeSnapshot: string): void {
    this.base = authoritativeSnapshot;
    this.output = "";
  }

  get pending(): boolean {
    return this.base !== null;
  }

  appendAuthoritative(data: string): string | null {
    if (this.base === null) return null;
    this.output += data;
    return this.base + this.output;
  }

  rollback(): string | null {
    if (this.base === null) return null;
    return this.base + this.output;
  }

  clear(): void {
    this.base = null;
    this.output = "";
  }
}

/** Folds reattach requests that arrive while one is running into a single follow-up, so none is lost and none piles up. */
export class ReattachCoalescer {
  private inFlight = false;
  private followUp = false;

  /** True when the caller should start now; false when one is running and a follow-up is noted. */
  request(): boolean {
    if (this.inFlight) {
      this.followUp = true;
      return false;
    }
    this.inFlight = true;
    return true;
  }

  /** The running one finished; true when another request came in meanwhile and should run now. */
  settled(): boolean {
    const followUp = this.followUp;
    this.followUp = false;
    this.inFlight = false;
    return followUp;
  }
}
