import { useState, type ComponentProps, type ChangeEvent } from "react";
import { Button } from "@/ui/primitives/button.client";
import { RecoveryKeyField } from "@/ui/recovery-key-field.client";

type SubmitProps = Omit<ComponentProps<typeof Button>, "onClick"> & {
  submit: (key?: string) => void;
  offerRecovery?: boolean;
};

function useRotationSubmit({ submit, offerRecovery = true }: SubmitProps) {
  const [secret, setSecret] = useState("");
  const change = (event: ChangeEvent<HTMLInputElement>) => setSecret(event.target.value);
  const apply = () => {
    setSecret("");
    submit(offerRecovery ? secret.trim() || undefined : undefined);
  };
  return { change, apply, secret };
}
export function WorkspaceRotationSubmit(props: SubmitProps) {
  const { submit: _submit, offerRecovery = true, ...button } = props;
  const { change, apply, secret } = useRotationSubmit(props);
  return (
    <>
      {offerRecovery && (
        <RecoveryKeyField
          label="共有鍵の復旧キー（初回は任意、登録後は毎回必須）"
          disabled={button.busy || button.disabled}
          value={secret}
          onChange={change}
        />
      )}
      <Button {...button} onClick={apply} />
    </>
  );
}
