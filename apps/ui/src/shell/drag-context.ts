import { createContext, useContext } from "react";

/**
 * Whether the sidebar it is inside offers drag and drop. The desktop columns do; the phone drawer is a touch
 * sidebar with no drag sources or drop targets (v1's SidebarDragContext).
 */
export const SidebarDragContext = createContext(true);
export const useSidebarDragEnabled = () => useContext(SidebarDragContext);
