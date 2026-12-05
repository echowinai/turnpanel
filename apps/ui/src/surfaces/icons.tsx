import {
  ArrowDownTrayIcon,
  ArrowPathIcon,
  ArrowUpTrayIcon,
  BellIcon,
  BoltIcon,
  ChartBarIcon,
  CheckIcon,
  ClockIcon,
  CloudIcon,
  Cog6ToothIcon,
  DocumentTextIcon,
  ExclamationCircleIcon,
  ExclamationTriangleIcon,
  EyeIcon,
  FolderIcon,
  GlobeAltIcon,
  InformationCircleIcon,
  KeyIcon,
  LinkIcon,
  LockClosedIcon,
  MagnifyingGlassIcon,
  MinusIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  ShieldCheckIcon,
  SparklesIcon,
  StarIcon,
  TrashIcon,
  UserIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import type { IconName } from "@turnpanel/ui-schema";
import type { ComponentType, SVGProps } from "react";

const ICONS: Record<IconName, ComponentType<SVGProps<SVGSVGElement>>> = {
  check: CheckIcon,
  close: XMarkIcon,
  plus: PlusIcon,
  minus: MinusIcon,
  info: InformationCircleIcon,
  warning: ExclamationTriangleIcon,
  error: ExclamationCircleIcon,
  search: MagnifyingGlassIcon,
  settings: Cog6ToothIcon,
  refresh: ArrowPathIcon,
  download: ArrowDownTrayIcon,
  upload: ArrowUpTrayIcon,
  play: PlayIcon,
  pause: PauseIcon,
  lock: LockClosedIcon,
  key: KeyIcon,
  user: UserIcon,
  folder: FolderIcon,
  document: DocumentTextIcon,
  chart: ChartBarIcon,
  bolt: BoltIcon,
  cloud: CloudIcon,
  globe: GlobeAltIcon,
  link: LinkIcon,
  trash: TrashIcon,
  pencil: PencilIcon,
  eye: EyeIcon,
  clock: ClockIcon,
  bell: BellIcon,
  star: StarIcon,
  shield: ShieldCheckIcon,
  sparkles: SparklesIcon,
};

/** An emoji/symbol or a glyph from the built-in surface vocabulary. Decorative unless it has a label. */
export function SurfaceIcon({
  name,
  label,
  className = "size-5",
}: {
  name: string;
  label?: string | undefined;
  className?: string;
}) {
  const Icon = ICONS[name as IconName];
  if (!Icon) {
    return label ? (
      <span
        role="img"
        aria-label={label}
        className="inline-flex shrink-0 items-center justify-center text-[1.05em] leading-none"
      >
        {name}
      </span>
    ) : (
      <span
        aria-hidden="true"
        className="inline-flex shrink-0 items-center justify-center text-[1.05em] leading-none"
      >
        {name}
      </span>
    );
  }
  return label ? (
    <Icon role="img" aria-label={label} className={className} />
  ) : (
    <Icon aria-hidden="true" className={className} />
  );
}
