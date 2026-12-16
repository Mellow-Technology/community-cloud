/**
 * @file
 * The fields for an organization's limits, on its own form and on a
 * plan's, which mean the same by them.
 */
import { TextField } from "gui-mellow/Field";

import type { LimitsForm } from "@/lib/organizations/form";
import styles from "./WebApplicationForm.module.scss";

const FIELDS: { key: keyof LimitsForm; label: string; hint: string; blank: string }[] = [
  { key: "cpu", label: "CPU", hint: "What its containers reserve, such as 4 or 500m.", blank: "No limit" },
  { key: "memory", label: "Memory", hint: "What its containers are limited to, such as 8Gi.", blank: "No limit" },
  { key: "storage", label: "Storage", hint: "Every volume, databases' included, such as 50Gi.", blank: "No limit" },
  { key: "nvidiaGpu", label: "NVIDIA GPUs", hint: "A whole number.", blank: "None" },
  { key: "amdGpu", label: "AMD GPUs", hint: "A whole number.", blank: "None" },
];

/**
 * @param props
 * @param props.value
 * @param props.errors by "limits.<field>"
 * @param props.inherited what a field left blank comes to, when it's
 *   from a plan
 * @param props.onChange
 * @returns
 */
export function LimitFields({
  value,
  errors,
  inherited,
  onChange,
}: {
  value: LimitsForm;
  errors: Partial<Record<`limits.${keyof LimitsForm}`, string>>;
  inherited?: LimitsForm;
  onChange: (value: LimitsForm) => void;
}) {
  return (
    <div className={styles.row}>
      {FIELDS.map(({ key, label, hint, blank }) => (
        <TextField
          key={key}
          label={label}
          hint={hint}
          placeholder={inherited ? `${inherited[key] || blank}, from the plan` : blank}
          error={errors[`limits.${key}`]}
          value={value[key]}
          onChange={(event) => onChange({ ...value, [key]: event.target.value })}
        />
      ))}
    </div>
  );
}
