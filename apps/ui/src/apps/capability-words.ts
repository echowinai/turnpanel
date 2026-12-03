/** A manifest capability in the plain words a person approves (apps.md §3). */
export function describeCapability(capability: string): string {
  const [kind, ...rest] = capability.split(":");
  const arg = rest.join(":");
  switch (kind) {
    case "storage":
      return "Keep its own data in this space";
    case "shared":
      return `Share the "${arg}" data with other apps and agents`;
    case "tools":
      return `Use the ${arg} tool`;
    case "files":
      return `Read files under ${arg}`;
    case "net":
      return `Send requests to ${arg}`;
    case "links":
      return `Open links to ${arg}`;
    case "agent.ask":
      return "Ask the space's model a question when you ask it to";
    default:
      return capability;
  }
}
