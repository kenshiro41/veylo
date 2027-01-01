import { ClientOnly, createFileRoute } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import loadingStyles from "@/ui/loading.module.css";
const App = lazy(() => import("@/ui/app.client"));
export const Route = createFileRoute("/_workspace")({ ssr: false, component: WorkspaceRoute });
function WorkspaceRoute() {
  return (
    <ClientOnly fallback={<div className={loadingStyles.loading}>Veylo を準備しています…</div>}>
      <Suspense
        fallback={<div className={loadingStyles.loading}>ワークスペースを開いています…</div>}
      >
        <App />
      </Suspense>
    </ClientOnly>
  );
}
