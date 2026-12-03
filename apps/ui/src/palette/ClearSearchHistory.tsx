import { Button } from "../design/button";
import { Group, SettingRow, SettingsList } from "../design/kit";
import { toast } from "../design/toast";
import { useClearSearchHistory } from "./history";

export function ClearSearchHistory() {
  const clear = useClearSearchHistory();
  return (
    <Group title="Search history">
      <SettingsList label="Search history">
        <SettingRow
          label="Recently opened items"
          hint="TurnPanel uses your private history to rank quick search on your devices."
        >
          <Button
            size="sm"
            disabled={clear.isPending}
            onClick={() =>
              clear.mutate(
                {},
                {
                  onSuccess: () => toast("Search history cleared"),
                  onError: () => toast({ title: "Couldn't clear search history", tone: "error" }),
                },
              )
            }
          >
            Clear search history
          </Button>
        </SettingRow>
      </SettingsList>
    </Group>
  );
}
