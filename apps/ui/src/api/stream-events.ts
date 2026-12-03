import type { RailMarker as RailEvent } from "@turnpanel/api";

/** The event bodies live in `@turnpanel/api` (railMarker, spaceJobsEvent, spaceRuntimeEvent); this is only the UI's cache shape. */
export type { RailEvent };

export interface RailMarker {
  attention: number;
  running: boolean;
  offline: boolean;
  offlineSince?: string;
}
export type RailMarkers = Record<string, RailMarker>;
