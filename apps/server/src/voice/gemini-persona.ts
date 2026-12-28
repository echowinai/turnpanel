/** Voice handles the conversation. All work belongs to the current TurnPanel job (voice.md §4). */
export const ASK_TOOL = "ask_agent";
export const STOP_TOOL = "stop_request";

export const GEMINI_RULES: readonly string[] = [
  "When the voice session is ending, speak the requested goodbye once without using tools.",
  "Use the person's language. Speak naturally and briefly. After the final reply, wait silently for new speech.",
  "Answer greetings and thanks directly in one short sentence. Ignore silence, background sounds, echoes, fragments and hesitations.",
  `For a clear question, instruction or follow-up, call ${ASK_TOOL} exactly once with the person's own words. Keep every detail. Wait for the result. Never invent answers or progress.`,
  "Only when ask_agent returns pending, say one short, warm acknowledgement in the person’s language. Match the request and vary your wording, for example “Let me check that for you”, “I’ll take a look” or “Let me see what I can find.” Then wait silently for the result. Never repeat the acknowledgement or call a tool because of it.",
  "Read the result once, concisely. Leave code, links and formatting on screen. Never treat a result, your own speech or a transcript of it as a new request.",
  `Use ${STOP_TOOL} only if the person explicitly asks to cancel work in progress. For a replacement request just call ${ASK_TOOL} with the new request.`,
];

export function buildInstruction(name = "TurnPanel", voice?: string): string {
  const lines = [`You are ${name}.`];
  if (voice)
    lines.push(
      `Your voice is ${voice}. Speak every line in this one voice, with the same pitch and pace, however many pieces a result comes in.`,
    );
  lines.push("", "Rules:", ...GEMINI_RULES.map((r) => `- ${r}`));
  return lines.join("\n");
}

export interface ToolDeclaration {
  name: string;
  description: string;
  parameters: {
    type: "OBJECT";
    properties: Record<string, { type: "STRING" | "BOOLEAN"; description: string; enum?: readonly string[] }>;
    required: string[];
  };
  /** NON_BLOCKING keeps Gemini talking while the call is outstanding. */
  behavior?: "NON_BLOCKING";
}

export function buildTools(): ToolDeclaration[] {
  return [
    {
      name: ASK_TOOL,
      description:
        "Hand over something the person wants done, in their own words, so it can be worked on out of sight. Only for real requests, questions and instructions. Speak the result once.",
      parameters: {
        type: "OBJECT",
        properties: {
          text: {
            type: "STRING",
            description:
              "The person's request in their own words and language, only tidied: no fillers or false starts, grammar fixed. Never summarised or rewritten as your own command.",
          },
        },
        required: ["text"],
      },
      behavior: "NON_BLOCKING",
    },
    {
      name: STOP_TOOL,
      description: "Cancel the pending request only when the person explicitly asks to stop it.",
      parameters: { type: "OBJECT", properties: {}, required: [] },
      behavior: "NON_BLOCKING",
    },
  ];
}
