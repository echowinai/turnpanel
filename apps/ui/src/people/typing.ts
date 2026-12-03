/**
 * "Mia is typing", "Mia and Bea are typing", "Mia, Bea and Cy are typing",
 * "Mia, Bea and 2 others are typing". Past three people, two names lead and the rest are a number.
 */
export function typingSentence(names: readonly string[]): string {
  const total = names.length;
  if (total === 0) return "";
  const [a = "", b = "", c = ""] = names;
  if (total === 1) return `${a} is typing`;
  if (total === 2) return `${a} and ${b} are typing`;
  if (total === 3) return `${a}, ${b} and ${c} are typing`;
  const rest = total - 2;
  return `${a}, ${b} and ${rest} ${rest === 1 ? "other" : "others"} are typing`;
}
