import { QueryClientProvider } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, useState } from "react";
import { createBrowserRouter } from "react-router";
import { RouterProvider } from "react-router/dom";
import { api } from "./api/client";
import { ApiProvider, createQueryClient, StreamProvider } from "./api/hooks";
import { StreamClient } from "./api/stream";
import { SETUP_FIRST, signInHere } from "./auth/personal";
import { clearSessionViews } from "./auth/session";
import { endSessionHere, onSignOutElsewhere, SIGNED_OUT_PATH } from "./auth/sign-out";
import { TipProvider } from "./design/tip";
import { Toaster } from "./design/toast";
import { useKeyboardOpen } from "./design/useKeyboardOpen";
import { usePageVisibilityClass } from "./design/visibility";
import { MotionProvider } from "./motion";
import { type MovingDetails, movingDetails } from "./move/types";
import { routes } from "./routes";
import { ErrorBoundary, RouteError } from "./shell/ErrorBoundary";
import { OrganizationTabIcon } from "./shell/favicon";
import { OrganizationInstalledApp } from "./shell/installed-app";
import { useStaleBuildCheck } from "./shell/stale-build";

const MoveTakeover = lazy(() => import("./move/MoveTakeover").then((m) => ({ default: m.MoveTakeover })));

const PUBLIC_PATHS = [
  "/sign-in",
  "/setup",
  "/password-link",
  "/forgot-password",
  "/reset-password",
  "/sign-in-link",
  "/invite",
  "/help",
];

export function App() {
  useKeyboardOpen();
  usePageVisibilityClass();
  useStaleBuildCheck();
  const [router] = useState(() => createBrowserRouter([{ errorElement: <RouteError />, children: routes }]));
  const [stream] = useState(() => new StreamClient());
  // The source of a move answers 503 "moving" during the switch and 410 "moved" after it: the app gives way to
  // the move's page (migration.md sections 6.1 and 6.4).
  const [moving, setMoving] = useState<MovingDetails | null>(null);
  const [queryClient] = useState(() =>
    createQueryClient(
      () => {
        clearSessionViews(stream);
        const { pathname, search } = window.location;
        if (PUBLIC_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`))) return;
        // Personal on this computer needs no sign-in: ask for the owner's session once, and only then show the page.
        void signInHere(api).then((outcome) => {
          if (outcome === "reloading") return;
          if (!outcome.ok && outcome.code === SETUP_FIRST) void router.navigate("/setup", { replace: true });
          else
            void router.navigate(`/sign-in?next=${encodeURIComponent(pathname + search)}`, { replace: true });
        });
      },
      (error) => setMoving((now) => now ?? movingDetails(error)),
    ),
  );
  // Signing out in another tab signs this one out too (identity.md section 4): the server has already ended the
  // session, so this tab forgets what it held and goes to the signed-out page, which doesn't sign straight back in.
  useEffect(
    () =>
      onSignOutElsewhere(() => {
        endSessionHere(stream, queryClient);
        const { pathname } = window.location;
        if (PUBLIC_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`))) return;
        void router.navigate(SIGNED_OUT_PATH, { replace: true });
      }),
    [stream, queryClient, router],
  );

  return (
    <ErrorBoundary>
      <MotionProvider>
        <ApiProvider client={api}>
          <QueryClientProvider client={queryClient}>
            <StreamProvider client={stream}>
              <TipProvider delayDuration={300}>
                <OrganizationTabIcon />
                <OrganizationInstalledApp />
                {moving ? (
                  <Suspense fallback={null}>
                    <MoveTakeover details={moving} />
                  </Suspense>
                ) : (
                  <RouterProvider router={router} />
                )}
                <Toaster />
              </TipProvider>
            </StreamProvider>
          </QueryClientProvider>
        </ApiProvider>
      </MotionProvider>
    </ErrorBoundary>
  );
}
