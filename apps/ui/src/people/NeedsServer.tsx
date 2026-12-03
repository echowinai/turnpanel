import { useTool } from "../api/hooks";
import { Callout } from "../design/kit";
import { buttonLinkClass } from "../design/link-button";
import { openExternal } from "../shell/desktop";

/**
 * What People says in TurnPanel Personal (screens.md section 7, decided 2026-10-30): Personal is for one person, so
 * there are no lists or invitations, and the way to more people is TurnPanel Server. The buttons open the website
 * pages the server names; a build from source names none, and shows the words alone.
 */
export function NeedsServerNotice() {
  const links = useTool("machine.get", {}).data?.teamLinks ?? null;
  return (
    <Callout tone="info" title="People need TurnPanel Server">
      <p>
        TurnPanel Personal is for one person. TurnPanel Server is free on your own servers, or use TurnPanel
        Cloud and we run it for you.
      </p>
      {links ? (
        <div className="mt-3 flex flex-wrap gap-2">
          <a
            href={links.server}
            target="_blank"
            rel="noopener noreferrer"
            className={buttonLinkClass("primary")}
            onClick={(e) => {
              e.preventDefault();
              openExternal(links.server);
            }}
          >
            Get TurnPanel Server
          </a>
          <a
            href={links.cloud}
            target="_blank"
            rel="noopener noreferrer"
            className={buttonLinkClass("neutral")}
            onClick={(e) => {
              e.preventDefault();
              openExternal(links.cloud);
            }}
          >
            Try TurnPanel Cloud
          </a>
        </div>
      ) : null}
    </Callout>
  );
}
