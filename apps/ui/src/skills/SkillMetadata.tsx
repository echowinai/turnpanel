import type { skillTools } from "@turnpanel/api";
import { Chip } from "../design/kit";
import { Time } from "../design/time";

export function SkillMetadata({
  skill,
  showTriggers = false,
}: {
  skill: skillTools.SkillSummary;
  showTriggers?: boolean;
}) {
  const sources = skill.sources ?? [];
  const scopes = skill.nativeId ? [...new Set(sources.map((source) => source.scope))] : ["space"];
  const synced = sources.some((source) => source.synced);
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-micro text-ink-muted">
      {!skill.nativeId ? <Chip tone="splash">TurnPanel</Chip> : null}
      {sources.map((source) => (
        <span key={`${source.harness}:${source.path}`} title={source.path}>
          <Chip>{source.harness}</Chip>
        </span>
      ))}
      {scopes.map((scope) => (
        <Chip key={scope}>{scope === "space" ? "Space" : scope === "org" ? "Organization" : "User"}</Chip>
      ))}
      <Chip tone={synced ? "success" : "neutral"}>
        {synced
          ? "Synced"
          : sources.some((source) => source.sharedName)
            ? "Changed since sync"
            : skill.nativeId
              ? "Native only"
              : "Shared with all harnesses"}
      </Chip>
      {skill.readOnly ? <Chip>Read only</Chip> : null}
      {skill.modifiedAt ? (
        <span>
          Edited <Time iso={skill.modifiedAt} />
        </span>
      ) : null}
      {showTriggers ? skill.triggers.map((trigger) => <Chip key={trigger}>{trigger}</Chip>) : null}
    </div>
  );
}
