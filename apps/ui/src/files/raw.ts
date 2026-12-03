/**
 * The address of a space file's bytes (`GET /api/v1/spaces/<id>/files/raw`, api.md §2): what an image, a video or a
 * download points at, so a file of any size is shown or saved without passing through the page.
 */
export function rawFileUrl(spaceId: string, path: string, o: { download?: boolean } = {}): string {
  const query = new URLSearchParams({ path });
  if (o.download) query.set("download", "1");
  return `/api/v1/spaces/${encodeURIComponent(spaceId)}/files/raw?${query.toString()}`;
}

/** What a file can be shown as in the page, by its name. */
export function previewKind(path: string): "image" | "video" | "audio" | "pdf" | null {
  if (/\.(png|jpe?g|gif|webp|avif|svg|ico)$/i.test(path)) return "image";
  if (/\.(mp4|m4v|mov|webm|ogv)$/i.test(path)) return "video";
  if (/\.(mp3|m4a|wav|ogg|flac)$/i.test(path)) return "audio";
  if (/\.pdf$/i.test(path)) return "pdf";
  return null;
}

/** Names of text files without a telling extension. */
const TEXT_NAMES =
  /(^|\/)(readme|license|licence|notice|changelog|authors|makefile|dockerfile|gemfile|procfile)$/i;

/** Text and code the preview shows as plain text (HTML and XML among them, never rendered). */
const TEXT_EXTENSIONS =
  /\.(txt|text|log|md|markdown|json|jsonl|ndjson|csv|tsv|ya?ml|toml|ini|cfg|conf|env|xml|html?|css|scss|less|[cm]?jsx?|tsx?|py|rb|go|rs|java|kt|kts|swift|c|h|cc|cpp|hpp|cs|php|lua|r|pl|sh|bash|zsh|fish|ps1|sql|graphql|proto|diff|patch|vue|svelte|tex|rst|org|gitignore|dockerignore|editorconfig)$/i;

/**
 * What a file opened from a chat can be previewed as before it is downloaded (ticket #56): pictures (SVG drawn as
 * an image, so its scripts never run), video, audio and PDF from the file's address, or text read in part. Null
 * means it downloads as before.
 */
export function previewableKind(path: string): "image" | "video" | "audio" | "pdf" | "text" | null {
  const media = previewKind(path);
  if (media) return media;
  const name = path.split("/").pop() ?? path;
  return TEXT_EXTENSIONS.test(name) || TEXT_NAMES.test(name) ? "text" : null;
}

/** How much of a text file a preview reads, so a huge log never lands in the page whole. */
export const TEXT_PREVIEW_BYTES = 256 * 1024;
