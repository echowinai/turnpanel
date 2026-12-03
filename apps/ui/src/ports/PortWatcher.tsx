import { ApiError, type Space } from "@turnpanel/api";
import { useEffect, useRef } from "react";
import { useNavigate } from "react-router";
import { useCan } from "../api/capabilities";
import { useApi } from "../api/hooks";
import { toast } from "../design/toast";
import { forwardHere, reconcile } from "./actions";
import { useForwardingContext, usePortsList } from "./usePorts";

const message = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : String(e));

/**
 * Mounted while a space is open (vm-networking.md section 5a). In the desktop app it keeps this computer's listeners
 * in line with the person's forwards in the space. New listeners appear quietly on Ports. When the person
 * chose "Always forward", it forwards them to this computer in the desktop app, else on the TurnPanel server.
 * Agent requests are answered in the Ports page's request panel.
 */
export function PortWatcher({ space }: { space: Space }) {
  const can = useCan(space);
  const enabled = can("ports.list");
  const list = usePortsList(space.id, enabled);
  const ctx = useForwardingContext();
  const api = useApi();
  const navigate = useNavigate();
  const known = useRef<Set<number> | null>(null);
  const asked = useRef(new Set<string>());
  const mayForward = can("ports.forward");

  // A new space starts with no ports known, so only newly detected listeners are automatically forwarded.
  useEffect(() => {
    known.current = null;
    asked.current = new Set();
  }, [space.id]);

  const data = list.data;
  useEffect(() => {
    if (!data || !ctx) return;
    void reconcile(ctx, data.forwards, [space.id]).then((failures) => {
      for (const f of failures)
        toast({ title: `Couldn't forward port ${f.port}`, body: message(f.error), tone: "error" });
    });
  }, [data, ctx, space.id]);

  useEffect(() => {
    if (!data || !mayForward) return;
    const ports = data.listening.map((p) => p.port);
    if (known.current === null) {
      known.current = new Set(ports);
    } else {
      const forwarded = new Set(data.forwards.map((f) => f.port));
      for (const p of data.listening) {
        if (known.current.has(p.port)) continue;
        known.current.add(p.port);
        if (forwarded.has(p.port)) continue;
        if (!data.settings.autoForward) continue;
        // Automatic forwarding always stays on loopback, including when LAN sharing defaults on.
        const forward = ctx
          ? forwardHere(ctx, space.id, { port: p.port })
          : api.callTool("ports.forward", { port: p.port, host: "server" }, { space: space.id });
        void forward.catch((e) =>
          toast({ title: `Couldn't forward port ${p.port}`, body: message(e), tone: "error" }),
        );
      }
      for (const p of [...known.current]) if (!ports.includes(p)) known.current.delete(p);
    }
  }, [data, mayForward, ctx, api, space.id]);

  // An agent asking to share a forward on the local network: the answer is on the forward's row, beside what it
  // means, never a one-click toast.
  useEffect(() => {
    if (!data) return;
    for (const f of data.forwards) {
      if (!f.lanRequest || f.status !== "active") continue;
      const key = `lan:${f.port}:${f.lanRequest.at}`;
      if (asked.current.has(key)) continue;
      asked.current.add(key);
      toast({
        title: `An agent asks to share port ${f.port} on your local network`,
        body: "Other devices on your network could open it. It stays on your computer until you answer.",
        duration: 0,
        action: {
          label: "Review",
          run: () => navigate(`/spaces/${space.id}/settings/ports?port=${f.port}`),
        },
      });
    }
  }, [data, navigate, space.id]);

  return null;
}
