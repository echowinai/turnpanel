import { QueryClient } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { confirmWidgetData } from "./widget-action";

it("keeps an action's confirmed data when an older background read finishes later", async () => {
  const client = new QueryClient();
  const key = ["widget", "allowance"];
  client.setQueryData(key, { used: 10 });
  let finish: ((value: { used: number }) => void) | undefined;
  const old = client
    .fetchQuery({
      queryKey: key,
      queryFn: () =>
        new Promise<{ used: number }>((resolve) => {
          finish = resolve;
        }),
    })
    .catch(() => undefined);
  await confirmWidgetData(client, key, { used: 42 });
  finish?.({ used: 10 });
  await old;
  expect(client.getQueryData(key)).toEqual({ used: 42 });
});
