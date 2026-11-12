import { lazy, Suspense } from "react";
import { ClientOnly, createFileRoute } from "@tanstack/react-router";
const App = lazy(() => import("../ui/app.client"));
export const Route = createFileRoute("/")({
  ssr: false,
  component: () => (
    <ClientOnly fallback={<div className="loading">Veylo を準備しています…</div>}>
      <Suspense fallback={<div className="loading">ワークスペースを開いています…</div>}>
        <App />
      </Suspense>
    </ClientOnly>
  ),
});
