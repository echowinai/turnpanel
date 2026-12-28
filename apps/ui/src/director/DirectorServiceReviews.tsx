import { useQueryClient } from "@tanstack/react-query";
import type { DirectorStatus } from "@turnpanel/api";
import { useEffect } from "react";
import { toolKey, useTool } from "../api/hooks";
import { ReviewUpdate } from "../automations/ServiceUpdateReview";
import { useServicesLive } from "../automations/services-live";
import { ErrorBlock, RowsSkeleton } from "../design/kit";

type Reviews = NonNullable<DirectorStatus["serviceReviews"]>;

function PendingReview({ review }: { review: Reviews[number] }) {
  const { spaceId, serviceId, proposalId } = review;
  const client = useQueryClient();
  useServicesLive(spaceId);
  const got = useTool(
    "services.get",
    { id: serviceId, lines: 0 },
    { space: spaceId, staleTime: 0, retry: false },
  );
  const proposal = got.data?.pendingUpdate;
  const stale = got.isFetchedAfterMount && got.isSuccess && proposal?.id !== proposalId;
  useEffect(() => {
    if (stale) void client.invalidateQueries({ queryKey: toolKey("director.get", null, {}) });
  }, [client, stale]);
  if (got.isError) return <ErrorBlock error={got.error} onRetry={() => void got.refetch()} />;
  if (!got.data || !got.isFetchedAfterMount)
    return <RowsSkeleton label="Loading proposed changes" rows={2} />;
  if (!proposal || proposal.id !== proposalId) return null;
  return (
    <ReviewUpdate
      inline
      service={got.data.service}
      spaceName={review.spaceName}
      proposal={proposal}
      spaceId={spaceId}
      refresh={() => {
        void client.invalidateQueries({ queryKey: toolKey("director.get", null, {}) });
        void client.invalidateQueries({ queryKey: ["tool", "director.overview"] });
        void client.invalidateQueries({
          queryKey: toolKey("services.get", spaceId, { id: serviceId, lines: 0 }),
        });
      }}
    />
  );
}

export function DirectorServiceReviews({
  reviews,
  layout = "composer",
}: {
  reviews: Reviews;
  layout?: "composer" | "panel";
}) {
  return (
    <section
      aria-label="Service approvals"
      className={
        layout === "panel"
          ? "grid gap-2"
          : "grid max-h-[min(25dvh,10rem)] gap-1.5 overflow-y-auto overscroll-contain px-3 pb-2 sm:px-6"
      }
    >
      {reviews.map((review) => (
        <PendingReview key={review.proposalId} review={review} />
      ))}
    </section>
  );
}
