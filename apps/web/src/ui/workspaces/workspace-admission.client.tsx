import { type ChangeEvent, useState } from "react";
import * as v from "valibot";
import { workspaceAdmissionActions } from "@/application/vault.client";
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

type PanelProps = Props & { workspaceId?: string; refresh?: () => Promise<unknown> };
const wrap = { overflowWrap: "anywhere" } as const;
function useAdmission({ workspaceId, perform, refresh }: PanelProps) {
  const [role, setRole] = useState<WorkspaceRole>("viewer");
  const [input, setInput] = useState("");
  const [output, setOutput] = useState("");
  const peer = inspect(input, Boolean(workspaceId));
  const invite = () => {
    if (!workspaceId) return;
    return perform(
      async () => JSON.stringify(await workspaceAdmissionActions.invite(workspaceId, role)),
      "",
      setOutput,
    );
  };
  const respond = () => perform(() => workspaceAdmissionActions.respond(input), "", setOutput);
  const approve = () =>
    perform(async () => {
      await workspaceAdmissionActions.approve(output, input);
      setInput("");
      setOutput("");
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
  const { busy, workspaceId } = props;
  const { changeRole, changeCode, role, input, output, peer, invite, submit } = useAdmission(props);
  return (
    <details>
      <summary>{workspaceId ? "端末を指定して招待" : "端末別の招待に応答"}</summary>
      <p>
        コードは対面など本人を確認できる経路で交換してください。再参加を含め、参加後は過去の履歴と添付も読めます。
      </p>
      {workspaceId && (
        <>
          <Field label="参加時の権限">
            <select disabled={busy} value={role} onChange={changeRole}>
              <WorkspaceRoleOptions />
            </select>
          </Field>
          <Button label="招待コードを発行（10分間有効）" busy={busy} onClick={invite} />
        </>
      )}
      {output && (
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
            disabled={busy}
            spellCheck={false}
            onChange={changeCode}
          />
        </Field>
      )}
      {input && !peer && <p>コードの形式を確認してください。</p>}
      {peer && (
        <>
          <p style={wrap}>
            ワークスペース {peer.offer.workspaceId} ／ {roleLabels[peer.offer.role]} ／ 期限{" "}
            {new Date(peer.offer.expiresAt).toLocaleString()}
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
          <Button
            busy={busy}
            label={
              workspaceId ? "本人を照合して参加と履歴共有を承認" : "所有者を照合して参加要求に署名"
            }
            onClick={submit}
          />
        </>
      )}
    </details>
  );
}
