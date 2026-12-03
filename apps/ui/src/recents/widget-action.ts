import type { QueryClient, QueryKey } from "@tanstack/react-query";

/** An action's confirmed answer wins over a cache read started before that action finished. */
export async function confirmWidgetData<T>(client: QueryClient, queryKey: QueryKey, data: T) {
  await client.cancelQueries({ queryKey, exact: true });
  client.setQueryData(queryKey, data);
}
