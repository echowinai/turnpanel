/**
 * Package paths are portable: forward slashes, no way out of the package, and nothing that two
 * platforms would treat as the same file or that Windows can't create (extensions.md §1).
 */
const RESERVED_WINDOWS_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what is refused
const FORBIDDEN_CHARACTERS = /[\\:*?"<>|%#\u0000-\u001f\u007f]/;

export function isSafePackagePath(value: string, allowDirectory = false): boolean {
  if (!value || value.length > 240 || value !== value.normalize("NFC")) return false;
  if (value.startsWith("/") || FORBIDDEN_CHARACTERS.test(value)) return false;
  const path = allowDirectory && value.endsWith("/") ? value.slice(0, -1) : value;
  return path
    .split("/")
    .every(
      (part) =>
        part !== "" &&
        part !== "." &&
        part !== ".." &&
        !/[. ]$/.test(part) &&
        !RESERVED_WINDOWS_NAME.test(part) &&
        !/^(\.git|\.svn|node_modules)$/i.test(part),
    );
}

/** Whether `file` is the resource's own path or inside it (a resource path ending in "/" is a folder). */
export function isUnder(file: string, resourcePath: string): boolean {
  if (!resourcePath.endsWith("/")) return file === resourcePath;
  return file.startsWith(resourcePath);
}
