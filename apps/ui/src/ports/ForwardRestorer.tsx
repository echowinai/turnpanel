import { useEffect } from "react";
import { toast } from "../design/toast";
import { reconcile } from "./actions";
import { useForwardingContext } from "./usePorts";

/**
 * Mounted once in the signed-in app. In the desktop app it opens the forwards the person marked "keep" again (in
 * every space), takes up an agent's forward no device runs yet, and clears the ones an earlier run of the app left.
 * Nothing in a browser.
 */
export function ForwardRestorer() {
  const ctx = useForwardingContext();
  useEffect(() => {
    if (!ctx) return;
    let cancelled = false;
    void ctx.api
      .callTool("ports.mine", { device: ctx.device })
      .then(async ({ forwards }) => {
        if (cancelled) return;
        const failures = await reconcile(ctx, forwards);
        for (const f of failures) {
          const name = forwards.find((x) => x.spaceId === f.spaceId)?.spaceName ?? "a space";
          toast({
            title: `Couldn't open the forward of port ${f.port} from ${name}`,
            body: f.error instanceof Error ? f.error.message : String(f.error),
            tone: "error",
          });
        }
      })
      .catch(() => {
        // A server without port forwarding has nothing to restore.
      });
    return () => {
      cancelled = true;
    };
  }, [ctx]);
  return null;
}
