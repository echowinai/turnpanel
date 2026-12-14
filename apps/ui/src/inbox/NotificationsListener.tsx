import { ChatBubbleLeftEllipsisIcon, HandRaisedIcon } from "@heroicons/react/24/outline";
import { notificationTools } from "@turnpanel/api";
import { useCallback, useLayoutEffect, useRef } from "react";
import { useLocation, useMatch, useNavigate } from "react-router";
import { useStreamTopic, useTool } from "../api/hooks";
import { dismissToast, MAX_VISIBLE_TOASTS, toast } from "../design/toast";
import { inDesktopShell, nativeNotify } from "../shell/desktop";
import { useRefreshInbox } from "./InboxList";
import { type Notification, notificationBody, popupRoute } from "./notify";

const isApproval = (n: Notification) =>
  n.request?.kind === "approval" || n.kind === "job.needs_approval" || n.kind === "automation.needs_approval";

const popupIcon = (kind: string) =>
  kind === "job.question" || kind === "job.input" ? ChatBubbleLeftEllipsisIcon : HandRaisedIcon;

/**
 * Listens to `workspace:notifications` for the whole signed-in frame, and draws nothing: it keeps the inbox lists
 * and badges fresh, pops up a job that needs the person while they look elsewhere, and in the desktop app raises
 * the system's own notification when the window isn't in front (in a browser, Web Push does that). Mounted once.
 */
export function NotificationsListener() {
  const refresh = useRefreshInbox();
  const prefs = useTool("notifications.preferences.get", {}, { staleTime: 60_000, retry: false });
  const location = useLocation();
  const navigate = useNavigate();

  const inDirector = Boolean(useMatch("/director/*"));
  const approvals = useRef(new Map<string, { notice: Notification; toastId?: number }>());
  const popups = prefs.data?.popups ?? true;
  const show = useCallback(
    (n: Notification) => {
      const route = popupRoute(n, location.pathname, popups);
      if (!route) return undefined;
      return toast({
        title: n.title,
        body: notificationBody(n) || undefined,
        tone: "warning",
        icon: popupIcon(n.kind),
        action: { label: "Open", run: () => void navigate(route) },
      });
    },
    [location.pathname, navigate, popups],
  );

  // Pause only approval pop-ups. A read event also arrives when Director answers a request.
  useLayoutEffect(() => {
    for (const [id, entry] of approvals.current) {
      if (!popups || inDirector) {
        const visible = entry.toastId === undefined || dismissToast(entry.toastId);
        if (!popups || !visible) approvals.current.delete(id);
        else entry.toastId = undefined;
      } else if (entry.toastId === undefined) {
        entry.toastId = show(entry.notice);
        if (entry.toastId === undefined) approvals.current.delete(id);
      }
    }
  }, [inDirector, popups, show]);

  useStreamTopic("workspace:notifications", undefined, (raw) => {
    const parsed = notificationTools.notificationStreamEvent.safeParse(raw);
    if (!parsed.success) return;
    refresh();
    const event = parsed.data;
    if (event.type === "inbox.tasks.changed") return;
    const pending = approvals.current;
    if (event.type !== "notification.created") {
      for (const [id, entry] of pending) {
        if (
          event.type === "notification.read" ? event.ids.includes(id) : event.spaceId === entry.notice.spaceId
        ) {
          if (entry.toastId !== undefined) dismissToast(entry.toastId);
          pending.delete(id);
        }
      }
      return;
    }
    const n = event.notification;
    if (isApproval(n)) {
      if (popups && !n.readAt && !pending.has(n.id)) {
        const toastId = inDirector ? undefined : show(n);
        if (inDirector || toastId !== undefined) pending.set(n.id, { notice: n, toastId });
        if (pending.size > MAX_VISIBLE_TOASTS) {
          const oldest = pending.keys().next().value;
          if (oldest !== undefined) pending.delete(oldest);
        }
      }
    } else show(n);
    if (inDesktopShell() && document.hidden) void nativeNotify(n.title, notificationBody(n));
  });
  return null;
}
