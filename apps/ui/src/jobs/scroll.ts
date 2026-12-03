/**
 * How the transcript follows its end (ported from v1's chat-scroll-position). A near-bottom threshold absorbs
 * sub-pixel and streaming growth only while the person is following; once they scroll up, following stays off
 * until the view actually returns to the bottom.
 */
export const BOTTOM_THRESHOLD_PX = 80;
export const BOTTOM_REACHED_PX = 1;

export const shouldFollowAfterScroll = (distanceFromBottom: number, scrolledAway: boolean): boolean =>
  distanceFromBottom <= BOTTOM_REACHED_PX || (!scrolledAway && distanceFromBottom < BOTTOM_THRESHOLD_PX);

/**
 * The jump-to-latest control appears once the view sits well above the newest message and leaves only near the
 * bottom. The gap between the two distances is hysteresis, so small adjustments never flicker it. A transcript
 * that barely overflows has nothing worth jumping to.
 */
export const SHOW_LATEST_PX = 220;
export const HIDE_LATEST_PX = BOTTOM_THRESHOLD_PX;

export const shouldShowJumpToLatest = ({
  distanceFromBottom,
  maxScrollTop,
  shown,
}: {
  distanceFromBottom: number;
  maxScrollTop: number;
  shown: boolean;
}): boolean =>
  maxScrollTop > HIDE_LATEST_PX && distanceFromBottom > (shown ? HIDE_LATEST_PX : SHOW_LATEST_PX);
