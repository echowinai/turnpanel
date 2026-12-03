import {
  ArchiveBoxIcon,
  CodeBracketIcon,
  DocumentIcon,
  DocumentMagnifyingGlassIcon,
  DocumentTextIcon,
  FilmIcon,
  FolderIcon,
  LinkIcon,
  MusicalNoteIcon,
  PhotoIcon,
} from "@heroicons/react/24/outline";
import { FolderIcon as SolidFolderIcon } from "@heroicons/react/24/solid";
import type { ComponentType } from "react";
import type { FileCategory } from "./model";

const ICONS: Record<Exclude<FileCategory, "folder">, ComponentType<{ className?: string }>> = {
  image: PhotoIcon,
  video: FilmIcon,
  audio: MusicalNoteIcon,
  pdf: DocumentMagnifyingGlassIcon,
  code: CodeBracketIcon,
  archive: ArchiveBoxIcon,
  text: DocumentTextIcon,
  link: LinkIcon,
  other: DocumentIcon,
};

/** The icon of a folder or of a file's type; `large` is a grid tile's. */
export function CategoryIcon({ category, large = false }: { category: FileCategory; large?: boolean }) {
  const size = large ? "size-12 coarse:size-10" : "size-5";
  if (category === "folder")
    return large ? (
      <SolidFolderIcon aria-hidden="true" className={`${size} text-splash`} />
    ) : (
      <FolderIcon aria-hidden="true" className={`${size} shrink-0 text-splash`} />
    );
  const Icon = ICONS[category];
  return <Icon aria-hidden="true" className={`${size} shrink-0 text-ink-subtle`} />;
}
