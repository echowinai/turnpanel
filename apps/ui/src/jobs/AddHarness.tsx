import { PlusIcon } from "@heroicons/react/24/outline";
import { useNavigate } from "react-router";
import { useCan } from "../api/capabilities";
import { useSpace } from "../spaces/SpaceLayout";

export function AddHarness() {
  const space = useSpace();
  const can = useCan(space);
  const navigate = useNavigate();
  if (!can("harnesses.login") && !can("harnesses.install") && !can("providers.set")) return null;
  return (
    <button
      type="button"
      aria-label="Add a harness"
      title="Add a harness"
      onClick={() => navigate(`/spaces/${space.id}/settings/tools`)}
      className="flex min-h-14 min-w-11 items-center justify-center gap-2 rounded-md border border-dashed border-line bg-well/50 p-3 text-ui font-medium text-ink-muted transition-colors hover:border-line-strong hover:bg-wash hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky/40"
    >
      <PlusIcon className="size-4 shrink-0" aria-hidden="true" />
      <span className="truncate">Add harness</span>
    </button>
  );
}
