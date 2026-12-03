/** Internal local-identity addresses can also be inherited as names from account creation. */
export function personDisplayName(name: string | null | undefined, personal: boolean): string {
  if (personal && (!name?.trim() || /@personal\.invalid$/i.test(name.trim()))) return "You";
  return name ?? "Someone";
}
