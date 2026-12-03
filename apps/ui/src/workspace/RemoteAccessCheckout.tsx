import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { useToolMutation } from "../api/hooks";
import { Button } from "../design/button";
import { Outcome } from "../design/kit";
import { buttonLinkClass } from "../design/link-button";

/** Checkout opens another tab. Returning here refreshes the server's account entitlement, not just its cache. */
export function RemoteAccessCheckout({ purchaseUrl }: { purchaseUrl?: string | undefined }) {
  const client = useQueryClient();
  const refresh = useToolMutation("account.get", {
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["tool", "account.get"] });
      void client.invalidateQueries({ queryKey: ["tool", "tunnel.status"] });
    },
  });
  const { mutate } = refresh;
  useEffect(() => {
    const check = () => {
      if (document.visibilityState === "visible") mutate({ refresh: true });
    };
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [mutate]);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-2">
        {purchaseUrl ? (
          <a className={buttonLinkClass("primary")} href={purchaseUrl} target="_blank" rel="noreferrer">
            Add remote access · $8/month
          </a>
        ) : null}
        <Button disabled={refresh.isPending} onClick={() => mutate({ refresh: true })}>
          {purchaseUrl ? "I've subscribed, refresh" : "Refresh checkout link"}
        </Button>
      </div>
      <span className="text-micro text-ink-subtle">
        {purchaseUrl
          ? "After checkout, return to TurnPanel to choose this computer's address."
          : "The checkout link is unavailable. Refresh to check again."}
      </span>
      <Outcome error={refresh.error} />
    </div>
  );
}
