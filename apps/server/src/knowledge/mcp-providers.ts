import { ApiError } from "@turnpanel/api";
import type { SpaceKnowledge } from "./space-knowledge.js";

/** Plain data for MCP resources (api.md section 6); the lead wires these into the MCP server. */
export interface ResourceInfo {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}

export interface PromptInfo {
  name: string;
  description: string;
}

const base = (spaceId: string) => `turnpanel://spaces/${spaceId}`;

/** Memory files and skill files of one space. Access checks are the caller's: it must hold `read` on the space. */
export function listResources(knowledge: SpaceKnowledge, spaceId: string): ResourceInfo[] {
  const memories = knowledge
    .memory(spaceId)
    .list()
    .map((m) => ({
      uri: `${base(spaceId)}/memory/${m.name}`,
      name: `memory/${m.name}`,
      description: m.description,
      mimeType: "text/markdown",
    }));
  const skills = knowledge
    .skills(spaceId)
    .list()
    .map((s) => ({
      uri: `${base(spaceId)}/skills/${s.name}`,
      name: `skills/${s.name}`,
      description: s.description,
      mimeType: "text/markdown",
    }));
  return [...memories, ...skills];
}

/** Reads one resource listed above. A skill's other files are read with files.read. */
export function readResource(
  knowledge: SpaceKnowledge,
  spaceId: string,
  uri: string,
): { uri: string; text: string; mimeType: string } {
  const prefix = `${base(spaceId)}/`;
  if (uri.startsWith(`${prefix}memory/`)) {
    const name = uri.slice(`${prefix}memory/`.length);
    return { uri, text: knowledge.memory(spaceId).read(name).text, mimeType: "text/markdown" };
  }
  if (uri.startsWith(`${prefix}skills/`)) {
    return {
      uri,
      text: knowledge.skills(spaceId).use(uri.slice(`${prefix}skills/`.length)).instructions,
      mimeType: "text/markdown",
    };
  }
  throw new ApiError("not_found", `There is no resource ${uri} in this space.`);
}

/** Each skill is offered as a prompt (api.md section 6). */
export function listPrompts(knowledge: SpaceKnowledge, spaceId: string): PromptInfo[] {
  return knowledge
    .skills(spaceId)
    .list()
    .map((s) => ({ name: s.name, description: s.description }));
}

export function getPrompt(
  knowledge: SpaceKnowledge,
  spaceId: string,
  name: string,
): { description: string; messages: { role: "user"; text: string }[] } {
  const s = knowledge.skills(spaceId).use(name);
  return {
    description: s.description,
    messages: [{ role: "user", text: s.instructions }],
  };
}
