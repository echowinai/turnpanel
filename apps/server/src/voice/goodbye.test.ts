import { expect, it } from "vitest";
import { endsVoice } from "./goodbye.js";

it.each([
  "Bye bye!",
  "Goodbye, Director.",
  "OK, thanks, see you later.",
  "Talk to you later.",
  "Please end this voice session.",
  "Could you please stop listening now?",
  "Switch back to text.",
  "Hang up.",
  "Let's turn off voice mode.",
  "Good night.",
])("ends voice for %s", (s) => expect(endsVoice(s)).toBe(true));
it.each([
  "Don't stop listening.",
  "Do not end this call!",
  "Say goodbye to Sam.",
  "She said bye bye.",
  "'bye bye'",
  "“Goodbye”",
  "What does goodbye mean?",
  "Stop the build.",
  "End the job.",
  "Bye for now and check the status.",
  "If I say stop listening, what happens?",
  "Thanks.",
  "Stop.",
  "I don't want to hang up.",
])("keeps listening for %s", (s) => expect(endsVoice(s)).toBe(false));
