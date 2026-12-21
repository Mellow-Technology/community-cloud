"use client";

/**
 * @file
 * Making or changing an OrganizationPlan: a size, by name, that
 * organizations can be given. Changing one changes every organization
 * on it, so it says which those are.
 */
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Disclosure } from "gui-mellow/Accordion";
import { Alert } from "gui-mellow/Alert";
import { TextField } from "gui-mellow/Field";

import { ButtonGroup } from "@/components/ButtonGroup";
import { ConfirmDelete } from "@/components/ConfirmDelete";
import { FormFooter } from "@/components/FormFooter";
import { LimitFields } from "@/components/LimitFields";
import { useAnnounce } from "@/components/StatusBar";
import { deleteOrganizationPlan, saveOrganizationPlan } from "@/lib/actions";
import { DEFAULTS_WHEN_BLANK, validatePlanForm, type PlanForm as Form } from "@/lib/organizations/form";
import type { ContainerDefaults } from "@/lib/organizations/types";
import styles from "./WebApplicationForm.module.scss";
import { organizationTabHref } from "@/lib/organizations/tabs";

const DEFAULT_FIELDS: { key: keyof ContainerDefaults; label: string }[] = [
  { key: "cpuRequest", label: "CPU reserved" },
  { key: "cpuLimit", label: "CPU limit" },
  { key: "memoryRequest", label: "Memory reserved" },
  { key: "memoryLimit", label: "Memory limit" },
];

/**
 * @param props
 * @param props.initial
 * @param props.generation the plan's, when editing one
 * @param props.organizations the titles of those on it
 * @returns
 */
export function PlanForm({
  initial,
  generation,
  organizations = [],
}: {
  initial: Form;
  generation?: number;
  organizations?: string[];
}) {
  const router = useRouter();
  const announce = useAnnounce();
  const editing = generation !== undefined;
  const [form, setForm] = useState(initial);
  const [attempted, setAttempted] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [saving, startSaving] = useTransition();
  const [error, setError] = useState<string>();
  const errors = validatePlanForm(form);
  const shown: typeof errors = attempted ? errors : {};
  const set = (patch: Partial<Form>) => setForm((current) => ({ ...current, ...patch }));

  const leave = (message: string) => {
    announce(message);
    router.push(organizationTabHref("plans"));
    router.refresh();
  };
  const submit = () => {
    setAttempted(true);
    setError(undefined);
    if (Object.keys(errors).length > 0) return;
    startSaving(async () => {
      const saved = await saveOrganizationPlan(form, generation);
      if (saved.ok) {
        leave(`${editing ? "Saved" : "Created"} the plan ${form.name.trim()}`);
      } else {
        setError(saved.error);
      }
    });
  };

  return (
    <>
      <form
        className={styles.form}
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
        noValidate
      >
        {organizations.length > 0 && (
          <Alert
            tone="warning"
            title={`${organizations.join(", ")} ${organizations.length === 1 ? "is" : "are"} on it`}
          >
            Changes apply to {organizations.length === 1 ? "it" : "all of them"} at once. One using more than a lowered
            limit keeps the limits it has until it fits.
          </Alert>
        )}
        <div className={styles.row}>
          <TextField
            label="Title"
            hint="What people call it. Blank is its name."
            value={form.title}
            onChange={(event) => set({ title: event.target.value })}
          />
          {!editing && (
            <TextField
              label="Name"
              hint="It can't be changed later."
              error={shown.name}
              value={form.name}
              onChange={(event) => set({ name: event.target.value })}
              autoCapitalize="none"
              spellCheck={false}
            />
          )}
        </div>
        <LimitFields value={form.limits} errors={shown} onChange={(limits) => set({ limits })} />
        <Disclosure title="What a container gets when it doesn't say">
          <div className={styles.row}>
            {DEFAULT_FIELDS.map(({ key, label }) => (
              <TextField
                key={key}
                label={label}
                placeholder={(DEFAULTS_WHEN_BLANK as ContainerDefaults)[key] ?? "No limit"}
                error={shown[`defaults.${key}`]}
                value={form.defaults[key]}
                onChange={(event) => set({ defaults: { ...form.defaults, [key]: event.target.value } })}
              />
            ))}
          </div>
        </Disclosure>
        <FormFooter
          problems={errors}
          attempted={attempted}
          error={error}
          submitLabel={editing ? "Save changes" : "Create plan"}
          saving={saving}
          cancelHref={organizationTabHref("plans")}
        />
      </form>
      {editing && organizations.length === 0 && (
        <>
          <ButtonGroup
            label={`${form.name} actions`}
            items={[{ id: "delete", label: "Delete plan", tone: "danger", onClick: () => setDeleting(true) }]}
          />
          <ConfirmDelete
            open={deleting}
            name={form.name}
            description="No organization is on it. This can't be undone."
            onClose={() => setDeleting(false)}
            onDelete={(typed) => deleteOrganizationPlan(form.name, typed)}
            onDeleted={() => leave(`Deleted the plan ${form.name}`)}
          />
        </>
      )}
    </>
  );
}
