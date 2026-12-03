/**
 * The touch half of a context menu: the long-press gesture and the one-action
 * gate. Where the opened menu SITS and how tall it may be belongs to
 * `context-menu-geometry.ts`, one owner for pointer and touch alike.
 */
export type SidebarPressPoint = { x: number; y: number };

/** Short hold before the context menu appears (native-feeling, not a long wait). */
export const SIDEBAR_LONG_PRESS_MS = 320;

/** Finger travel beyond this cancels the long-press (the user is scrolling). */
export const SIDEBAR_LONG_PRESS_MOVE_PX = 12;

/**
 * Gesture state shared by the real sidebar hook and its ordering tests.
 *
 * React still owns the timer and DOM events. This object owns the part that is
 * easy to get subtly wrong on touch browsers: a menu may open while the finger
 * is down, its release must be consumed, and the delayed native contextmenu /
 * synthetic click must not repeat the gesture.
 */
export class SidebarLongPressGesture {
  private startPoint: SidebarPressPoint | null = null;
  private touchActive = false;
  private opened = false;
  private suppressClick = false;

  start(point: SidebarPressPoint): void {
    this.startPoint = point;
    this.touchActive = true;
    this.opened = false;
    this.suppressClick = false;
  }

  /** Returns true when movement cancelled a pending long-press. */
  move(point: SidebarPressPoint): boolean {
    if (!this.startPoint || this.opened) return false;
    const dx = point.x - this.startPoint.x;
    const dy = point.y - this.startPoint.y;
    if (dx * dx + dy * dy <= SIDEBAR_LONG_PRESS_MOVE_PX ** 2) return false;
    this.startPoint = null;
    return true;
  }

  /** Called by the hold timer. Returns the opening point exactly once. */
  open(): SidebarPressPoint | null {
    if (!this.startPoint || !this.touchActive || this.opened) return null;
    this.opened = true;
    this.suppressClick = true;
    return this.startPoint;
  }

  /** Returns true when the release belongs to a menu-opening long-press. */
  end(): boolean {
    const shouldSuppressRelease = this.opened;
    this.touchActive = false;
    this.startPoint = null;
    return shouldSuppressRelease;
  }

  cancel(): void {
    this.touchActive = false;
    this.startPoint = null;
  }

  /** Consume the browser's delayed native contextmenu after a touch hold. */
  consumeContextMenuSuppression(): boolean {
    if (!this.touchActive && !this.opened) return false;
    if (!this.touchActive) this.opened = false;
    return true;
  }

  /** Consume only the first synthetic click following a successful hold. */
  consumeClickSuppression(): boolean {
    if (!this.suppressClick) return false;
    this.suppressClick = false;
    this.opened = false;
    return true;
  }

  isTouchActive(): boolean {
    return this.touchActive;
  }
}

/**
 * One mounted menu accepts one action. The interaction flag fences off the
 * opening finger; the taken flag prevents duplicate touch/click dispatch from
 * executing an action twice.
 */
export class SidebarMenuActionGate {
  private interactive: boolean;
  private taken = false;

  constructor(interactive: boolean) {
    this.interactive = interactive;
  }

  setInteractive(interactive: boolean): void {
    this.interactive = interactive;
  }

  run(action: () => void): boolean {
    if (!this.interactive || this.taken) return false;
    this.taken = true;
    action();
    return true;
  }
}
