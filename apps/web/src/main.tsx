import React from "react";
import ReactDOM from "react-dom/client";
import "./index.css";
import { RouterProvider, createRouter } from "@tanstack/react-router";
import { QueryClientProvider } from "@tanstack/react-query";
import { Provider } from "jotai";
import { queryClient } from "@/lib/query-client";
import { createReactErrorHooks, installGlobalErrorListeners } from "@/lib/monitoring";
import { store } from "@/lib/store";
import { promotePrintStylesheet } from "@/lib/promote-print-stylesheet";
import { RouteErrorPage } from "@/components/route-error-page";
import { registerServiceWorker } from "@/lib/register-service-worker";
import { parseSearch, stringifySearch } from "@/lib/search-params";
import { routeTree } from "./routeTree.gen";

// First, so a failure in the rest of the boot is reported too.
installGlobalErrorListeners();

// Boot-time fallback for the non-blocking stylesheet trick — see the
// function's own doc comment for why this cannot be left to the `onload`
// handler alone. A plain call, not an atom or effect: this runs once, before
// React even mounts, on a `document` global no store or component owns.
promotePrintStylesheet();
registerServiceWorker();

// The single router for the app, built from the Vite-generated route tree.
// Its search codec hands every route its query values as text; see
// lib/search-params.ts for why the router's JSON parsing cannot be kept.
const router = createRouter({
  routeTree,
  parseSearch,
  stringifySearch,
  defaultErrorComponent: RouteErrorPage,
  // A page's code arrives while the pointer, finger or focus is still on its link.
  defaultPreload: "intent",
});

// Registers the router's generated types (routeTree.gen.ts) with TanStack
// Router, which is what makes typed navigation, params and search resolve
// in every file.
declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

ReactDOM.createRoot(document.getElementById("root")!, createReactErrorHooks()).render(
  <React.StrictMode>
    <Provider store={store}>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </Provider>
  </React.StrictMode>,
);
