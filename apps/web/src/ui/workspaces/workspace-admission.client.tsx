import { type ChangeEvent, useState } from "react";
import * as v from "valibot";
import { workspaceAdmissionActions } from "@/application/vault.client";
import { formatDateTime } from "@/ui/format-date-time";
import { type useAsyncAction } from "@/ui/hooks/use-async-action";
import { Button } from "@/ui/primitives/button.client";
import { Field } from "@/ui/primitives/field.client";
import {
  workspaceRoleSchema,
  workspaceOfferSchema,
  admissionResponses,
  parseAdmissionResponses,
  type WorkspaceRole,
} from "@veylo/shared";
import { WorkspaceRoleOptions, roleLabels } from "./workspace-role-options.client";
import { WorkspaceRotationSubmit } from "./workspace-rotation-submit.client";

type Props = Pick<ReturnType<typeof useAsyncAction>, "busy" | "perform">;

function inspect(code: string, owner: boolean) {
  try {
    const admission = owner ? parseAdmissionResponses(code) : undefined;
    const offer = admission?.offer ?? v.parse(workspaceOfferSchema, JSON.parse(code));
    return {
      offer,
      account: admission?.recipient.userId ?? offer.ownerId,
      devices: admission
        ? admissionResponses(admission).map((r) => r.recipient)
        : [{ deviceId: offer.ownerDeviceId, keyFingerprint: offer.ownerKeyFingerprint }],
    };
  } catch {
    return;
  }
}

type PanelProps = Props & {
  rotationPending?: boolean;
  workspaceId?: string;
  refresh?: () => Promise<unknown>;
};
const wrap = { overflowWrap: "anywhere" } as const;
function useAdmission({ workspaceId, perform, refresh }: PanelProps) {
  const [role, setRole] = useState<WorkspaceRole>("viewer");
  const [input, setInput] = useState("");
  const [output, setOutput] = useState("");
  const [retry, setRetry] = useState(false);
  const peer = inspect(input, Boolean(workspaceId));
  const invite = () => {
    if (!workspaceId) return;
    return perform(
      () => workspaceAdmissionActions.invite(workspaceId, role),
      "",
      ({ offer, responses }) => {
        setRole(offer.role);
        setOutput(JSON.stringify(offer));
        setInput(responses);
        setRetry(Boolean(responses));
      },
    );
  };
  const respond = () => perform(() => workspaceAdmissionActions.respond(input), "", setOutput);
  const approve = (recoveryKey?: string) =>
    perform(async () => {
      let approved = false;
      try {
        await workspaceAdmissionActions.approve(output, input, recoveryKey);
        approved = true;
      } finally {
        if (approved || retry) {
          setInput("");
          setOutput("");
          setRetry(false);
        }
      }
      await refresh?.();
    }, "参加を承認して共有鍵を更新しました");
  const changeRole = (e: ChangeEvent<HTMLSelectElement>) => {
    setRole(v.parse(workspaceRoleSchema, e.target.value));
    setOutput("");
    setInput("");
  };
  const changeCode = (e: ChangeEvent<HTMLTextAreaElement>) => {
    setInput(e.target.value);
    if (!workspaceId) setOutput("");
  };
  return {
    retry,
    changeRole,
    changeCode,
    role,
    input,
    output,
    peer,
    invite,
    submit: workspaceId ? approve : respond,
  };
}
export function WorkspaceAdmissionPanel(props: PanelProps) {
  const { busy, workspaceId, rotationPending } = props;
  const { retry, changeRole, changeCode, role, input, output, peer, invite, submit } =
    useAdmission(props);
  return (
    <details>
      <summary>
        {rotationPending
          ? "参加承認の確認"
          : workspaceId
            ? "端末を指定して招待"
            : "端末別の招待に応答"}
      </summary>
      <p>
        コードは対面など本人を確認できる経路で交換してください。再参加を含め、参加後は過去の履歴と添付も読めます。
        {!workspaceId &&
          "設定中のアカウント表示名とアバターは参加先ワークスペースのメンバーに表示されます。"}
      </p>
      {workspaceId && rotationPending && !retry && (
        <Button label="未確定の参加承認を確認" busy={busy} onClick={invite} />
      )}
      {workspaceId && !rotationPending && (
        <>
          <Field label="参加時の権限">
            <select disabled={busy || retry} value={role} onChange={changeRole}>
              <WorkspaceRoleOptions />
            </select>
          </Field>
          {!retry && <Button label="招待コードを発行（10分間有効）" busy={busy} onClick={invite} />}
        </>
      )}
      {retry && <p>前回の承認結果が未確認です。同じ参加要求で再試行します。</p>}
      {output && !retry && (
        <Field label={workspaceId ? "参加者に渡す招待コード" : "所有者に返す署名済みコード"}>
          <textarea readOnly value={output} rows={3} spellCheck={false} />
        </Field>
      )}
      {(!workspaceId || output) && (
        <Field
          label={
            workspaceId
              ? "参加者の全承認済み端末の署名済みコード（1 台 1 行）"
              : "所有者から受け取った招待コード"
          }
        >
          <textarea
            value={input}
            rows={3}
            maxLength={1048576}
            readOnly={retry}
            disabled={busy}
            spellCheck={false}
            onChange={changeCode}
          />
        </Field>
      )}
      {input && !peer && <p>コードの形式を確認してください。</p>}
      {peer && (
        <>
          <AdmissionPeer peer={peer} />
          <WorkspaceRotationSubmit
            offerRecovery={Boolean(workspaceId) && !retry}
            busy={busy}
            label={
              retry
                ? "前回の参加承認を再試行"
                : workspaceId
                  ? "本人を照合して参加と履歴共有を承認"
                  : "所有者を照合して参加要求に署名"
            }
            submit={submit}
          />
        </>
      )}
    </details>
  );
}

function AdmissionPeer({ peer }: { peer: NonNullable<ReturnType<typeof inspect>> }) {
  return (
    <p style={wrap}>
      ワークスペース {peer.offer.workspaceId} ／ {roleLabels[peer.offer.role]} ／ 期限{" "}
      {formatDateTime(peer.offer.expiresAt)}
      <br />
      相手 {peer.account}
      <br />
      {peer.devices.map((d) => (
        <span key={d.deviceId}>
          端末 {d.deviceId}
          <br />
          指紋 {d.keyFingerprint}
          <br />
        </span>
      ))}
    </p>
  );
}
