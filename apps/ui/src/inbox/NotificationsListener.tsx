import { ChatBubbleLeftEllipsisIcon, HandRaisedIcon } from "@heroicons/react/24/outline";
import { notificationTools } from "@turnpanel/api";
import { useLocation, useNavigate } from "react-router";
import { useStreamTopic, useTool } from "../api/hooks";
import { toast } from "../design/toast";
import { inDesktopShell, nativeNotify } from "../shell/desktop";
import { useRefreshInbox } from "./InboxList";
import { notificationBody, popupRoute } from "./notify";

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

  useStreamTopic("workspace:notifications", undefined, (raw) => {
    const parsed = notificationTools.notificationStreamEvent.safeParse(raw);
    if (!parsed.success) return;
    refresh();
    if (parsed.data.type !== "notification.created") return;
    const n = parsed.data.notification;
    const route = popupRoute(n, location.pathname, prefs.data?.popups ?? true);
    if (route)
      toast({
        title: n.title,
        body: notificationBody(n) || undefined,
        tone: "warning",
        icon: popupIcon(n.kind),
        action: { label: "Open", run: () => void navigate(route) },
      });
    if (inDesktopShell() && document.hidden) void nativeNotify(n.title, notificationBody(n));
  });
  return null;
}
