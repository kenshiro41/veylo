import { type ComponentProps } from "react";
import { Field } from "@/ui/primitives/field.client";

type RecoveryKeyFieldProps = Pick<ComponentProps<"input">, "required" | "disabled"> & {
  label?: string;
  value: string;
  onChange: NonNullable<ComponentProps<"input">["onChange"]>;
};

export function RecoveryKeyField({
  label = "復旧キー",
  value,
  onChange,
  required,
  disabled,
}: RecoveryKeyFieldProps) {
  return (
    <Field label={label}>
      <input
        type="password"
        autoComplete="off"
        value={value}
        onChange={onChange}
        required={required}
        disabled={disabled}
      />
    </Field>
  );
}
