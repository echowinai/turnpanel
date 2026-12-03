import { Navigate, useLocation } from "react-router";
import { useSpace } from "../spaces/SpaceLayout";

/** Keep saved links and review targets working after Ports moved into space settings. */
export function PortsRedirect() {
  const space = useSpace();
  const { search, hash } = useLocation();
  return <Navigate to={`/spaces/${space.id}/settings/ports${search}${hash}`} replace />;
}
