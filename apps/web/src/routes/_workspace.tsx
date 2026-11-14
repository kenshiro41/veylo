import { lazy, Suspense } from "react";
import { ClientOnly, createFileRoute } from "@tanstack/react-router";
const App = lazy(() =>
  import("../ui/app.client").then((module) => ({ default: module.RoutedApp })),
);
export const Route = createFileRoute("/_workspace")({
  ssr: false,
  component: WorkspaceRoute,
});

function WorkspaceRoute() {
  return (
    <ClientOnly fallback={<div className="loading">Veylo を準備しています…</div>}>
      <Suspense fallback={<div className="loading">ワークスペースを開いています…</div>}>
        <App />
      </Suspense>
    </ClientOnly>
  );
}
