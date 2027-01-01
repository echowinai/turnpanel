import { readdirSync, readFileSync } from "node:fs";

// Alpine Pango skips web fonts even when fc-match finds them. Ship native TrueType with Desktop.
export function desktopFonts() {
  const files = new Map<string, Buffer>();
  const root = new URL("./desktop/fonts/", import.meta.url);
  for (const name of readdirSync(root)) {
    if (name.endsWith(".ttf") || name.endsWith("-LICENSE.txt"))
      files.set(`.local/share/fonts/turnpanel/${name}`, readFileSync(new URL(name, root)));
  }
  // A separate fragment leaves the member's own fonts.conf and application preferences intact.
  files.set(
    ".config/fontconfig/conf.d/55-turnpanel-desktop.conf",
    Buffer.from(`<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig>
  <alias><family>sans-serif</family><prefer><family>Instrument Sans</family></prefer></alias>
  <alias><family>monospace</family><prefer><family>IBM Plex Mono</family></prefer></alias>
</fontconfig>
`),
  );
  return files;
}
