import { useQuery } from "@tanstack/react-query";
import { runtime } from "@/application/vault-runtime.client";
import { reauthenticate, useVault } from "@/application/vault.client";
import { type useAsyncAction } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Disclosure } from "@/ui/primitives/disclosure.client";
import { api } from "@veylo/api-client";
import { type CompromiseStatus } from "@veylo/shared";
import surface from "@/ui/primitives/surface.module.css";

function RecoveryProgress({ status }: { status: NonNullable<CompromiseStatus> }) {
  const workspaces = useVault((state) => state.workspaces);
  const version = useVault((state) => state.bundle?.passkeyAccess?.recoveryVersion ?? 1);
  if (version !== status.recoveryVersion) {
    return (
      <output>
        この端末とサーバーの復旧鍵世代が一致しません。同期して保管庫を開き直してください。
      </output>
    );
  }
  const nextStep =
    status.recoveryVersion < status.requiredRecoveryVersion
      ? "復旧キーを再発行してください"
      : "未配布の端末を確認してください";
  return (
    <>
      <output>
        {status.personalComplete ? "個人鍵を更新・配布済み" : nextStep}
        （復旧鍵の世代 {status.recoveryVersion} / 必要な世代 {status.requiredRecoveryVersion}）
      </output>
      {status.workspaces.map((scope) => {
        const name = workspaces.find(({ id }) => id === scope.id)?.name ?? scope.id;
        const next =
          scope.owner && scope.keyVersion !== null
            ? "配布先を確認し「メンバーを維持して鍵を更新」を実行"
            : "所有者に共有鍵の更新を依頼";
        return (
          <p key={scope.id}>
            {name}（{scope.keyVersion ?? "確認不可"} / {scope.requiredKeyVersion}）
            {scope.complete ? "更新・配布済み" : next}
          </p>
        );
      })}
    </>
  );
}

type Action = Pick<ReturnType<typeof useAsyncAction>, "busy" | "perform">;

export function CompromiseSettings(action: Action) {
  const current = useVault(({ session, approvalRequest, bundle }) =>
    session?.approved && !approvalRequest && bundle?.id === session.userId && bundle.passkeyAccess
      ? session
      : undefined,
  );
  return current ? (
    <AccountRecovery
      key={current.deviceId}
      userId={current.userId}
      deviceId={current.deviceId}
      {...action}
    />
  ) : null;
}

function useProgress(userId: string, deviceId: string, perform: Action["perform"]) {
  const version = useVault((state) => state.bundle?.passkeyAccess?.recoveryVersion);
  const status = useQuery({
    queryKey: ["devices", "compromise", userId, deviceId, version],
    networkMode: "always",
    refetchOnReconnect: true,
    refetchOnWindowFocus: true,
    queryFn: ({ signal }) => api.v1.account.compromise.status(userId, signal),
  });

  const refresh = () => status.refetch({ throwOnError: true });
  const start = () =>
    perform(async () => {
      await reauthenticate(runtime.requireStore(userId));
      try {
        await api.v1.account.compromise.start(userId);
      } finally {
        await refresh();
      }
    });
  const progress = status.isSuccess && !status.isFetching ? status.data : null;
  const pending =
    progress &&
    (progress.recoveryVersion !== (version ?? 1) ||
      !progress.personalComplete ||
      progress.workspaces.some((w) => !w.complete));
  return { start, refresh: () => perform(refresh), progress, pending, status };
}

function AccountRecovery({
  busy,
  perform,
  userId,
  deviceId,
}: Action & { userId: string; deviceId: string }) {
  const { start, refresh, progress, pending, status } = useProgress(userId, deviceId, perform);
  return (
    <Disclosure summary={pending ? "侵害後の復旧（対応中）" : "侵害後の復旧"}>
      <p>
        安全な端末で不審な端末とパスキーを失効し、復旧キーを再発行してから共有鍵を更新してください。更新までは機密情報の編集・同期を控えてください。
      </p>
      {status.isError && <p role="alert">復旧状況を確認できません。接続を確認してください。</p>}
      {progress && <RecoveryProgress status={progress} />}
      <div className={surface.actions}>
        <Button
          label={progress ? "新たな侵害を記録" : "侵害の疑いを記録"}
          disabled={busy || status.isFetching || !status.isSuccess}
          onClick={start}
        />
        <Button label="復旧状況を確認" disabled={busy || status.isFetching} onClick={refresh} />
      </div>
    </Disclosure>
  );
}
