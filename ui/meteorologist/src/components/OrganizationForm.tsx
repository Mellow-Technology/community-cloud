"use client";

/**
 * @file
 * Making or changing an Organization. See src/lib/organizations/form.ts
 * for what it turns into.
 *
 * It says what saving will do to people and namespaces before it's
 * done, since some of it can't be taken back: an invitation is emailed
 * at once.
 */
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Alert } from "gui-mellow/Alert";
import { Button } from "gui-mellow/Button";
import { SelectField, TextField } from "gui-mellow/Field";
import { Steps } from "gui-mellow/Steps";

import { FormFooter } from "@/components/FormFooter";
import { LimitFields } from "@/components/LimitFields";
import { useAnnounce } from "@/components/StatusBar";
import { saveOrganization } from "@/lib/actions";
import {
  toPlanForm,
  validateOrganizationForm,
  type OrganizationForm as Form,
  type OrganizationFormErrors,
} from "@/lib/organizations/form";
import { describeLimits, organizationHref, titleOf } from "@/lib/organizations/present";
import { ORGANIZATION_LABEL, ROLES, type OrganizationPlan, type Role } from "@/lib/organizations/types";
import styles from "./WebApplicationForm.module.scss";

/**
 * A namespace that's there already, and whose it is, if anyone's.
 */
export interface ExistingNamespace {
  name: string;
  organization?: string;
}

// Owners and admins get no more than members until they can look after
// their own people (operators/cirrus/README.md, Organizations)
const ROLE_LABELS: Record<Role, string> = {
  owner: "Owner",
  admin: "Admin",
  member: "Member",
  viewer: "Viewer, changes nothing",
};

/**
 * @param props
 * @param props.initial
 * @param props.generation the organization's, when editing one
 * @param props.plans
 * @param props.namespaces every namespace there is
 * @returns
 */
export function OrganizationForm({
  initial,
  generation,
  plans,
  namespaces,
}: {
  initial: Form;
  generation?: number;
  plans: OrganizationPlan[];
  namespaces: ExistingNamespace[];
}) {
  const router = useRouter();
  const announce = useAnnounce();
  const editing = generation !== undefined;
  const [form, setForm] = useState(initial);
  const [attempted, setAttempted] = useState(false);
  const [saving, startSaving] = useTransition();
  const [error, setError] = useState<string>();
  const errors = validateOrganizationForm(form);
  const shown: OrganizationFormErrors = attempted ? errors : {};
  const set = (patch: Partial<Form>) => setForm((current) => ({ ...current, ...patch }));
  const plan = plans.find((each) => each.metadata.name === form.plan);

  const name = form.name.trim();
  const asked = form.namespaces.map((each) => each.trim()).filter((each) => each !== "");
  // Cirrus refuses these, so a slip can't give a customer something
  // that's running
  const taken = namespaces.filter((each) => asked.includes(each.name) && each.organization !== name);
  const dropped = initial.namespaces.filter((each) => !asked.includes(each));

  const emails = new Set(form.members.map(({ email }) => email.trim().toLowerCase()));
  const removed = initial.members.filter(({ email }) => !emails.has(email.trim().toLowerCase()));

  const submit = () => {
    setAttempted(true);
    setError(undefined);
    if (Object.keys(errors).length > 0) return;
    startSaving(async () => {
      const saved = await saveOrganization(form, generation);
      if (saved.ok) {
        announce(`${editing ? "Saved" : "Created"} ${saved.value.name}`);
        router.push(organizationHref(saved.value.name));
        router.refresh();
      } else {
        setError(saved.error);
      }
    });
  };

  return (
    <form
      className={styles.form}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
      noValidate
    >
      <Steps
        className={styles.steps}
        level={2}
        steps={[
          {
            title: "The organization",
            body: (
              <div className={styles.fields}>
                <div className={styles.row}>
                  <TextField
                    label="Title"
                    hint="What people call it, and what its invitations say. Blank is its name."
                    value={form.title}
                    onChange={(event) => set({ title: event.target.value })}
                  />
                  {!editing && (
                    <TextField
                      label="Name"
                      hint="Used in its groups' names. It can't be changed later."
                      error={shown.name}
                      value={form.name}
                      onChange={(event) => set({ name: event.target.value })}
                      autoCapitalize="none"
                      spellCheck={false}
                    />
                  )}
                </div>
              </div>
            ),
          },
          {
            title: "Limits",
            body: (
              <div className={styles.fields}>
                <p className={styles.note}>The most it may use, over all of its namespaces together.</p>
                <SelectField
                  label="Plan"
                  hint={plan ? describeLimits(plan.spec.limits) : "Without one, it has only the limits below."}
                  error={shown.plan}
                  value={form.plan}
                  onChange={(event) => set({ plan: event.target.value })}
                  options={[
                    { value: "", label: "No plan" },
                    ...plans.map((each) => ({ value: each.metadata.name, label: titleOf(each) })),
                    // One that's since been deleted, which would
                    // otherwise show as the first of the others
                    ...(form.plan !== "" && plan === undefined
                      ? [{ value: form.plan, label: `${form.plan} (there's no such plan)` }]
                      : []),
                  ]}
                />
                <p className={styles.note}>
                  {plan
                    ? "Anything set here goes before the plan's. Blank is what the plan says."
                    : "Set at least one. Any left blank has no limit, except GPUs, where it's none."}
                </p>
                <LimitFields
                  value={form.limits}
                  errors={shown}
                  inherited={plan && toPlanForm(plan).limits}
                  onChange={(limits) => set({ limits })}
                />
              </div>
            ),
          },
          {
            title: "Namespaces",
            body: (
              <div className={styles.fields}>
                <p className={styles.note}>
                  Where it works. Each is made if it isn&apos;t there, and closed to every other namespace.
                </p>
                <fieldset className={styles.list}>
                  <legend className={styles.legend}>Namespaces</legend>
                  {form.namespaces.map((each, index) => (
                    <div key={index} className={styles.listRow}>
                      <TextField
                        label="Name"
                        className={styles.grow}
                        error={shown[`namespaces.${index}`]}
                        value={each}
                        onChange={(event) =>
                          set({
                            namespaces: form.namespaces.map((old, at) => (at === index ? event.target.value : old)),
                          })
                        }
                        autoCapitalize="none"
                        spellCheck={false}
                      />
                      <Button
                        variant="ghost"
                        aria-label={`Remove ${each.trim() || "this namespace"}`}
                        onClick={() => set({ namespaces: form.namespaces.filter((_, at) => at !== index) })}
                      >
                        Remove
                      </Button>
                    </div>
                  ))}
                  <div>
                    <Button variant="secondary" onClick={() => set({ namespaces: [...form.namespaces, ""] })}>
                      Add a namespace
                    </Button>
                  </div>
                </fieldset>
                {taken.map((each) => (
                  <Alert key={each.name} tone="warning" title={`${each.name} is there already`}>
                    {each.organization ? (
                      <>It belongs to the organization {each.organization}, so Cirrus will refuse it.</>
                    ) : (
                      <>
                        Cirrus will refuse it until it&apos;s labelled as this organization&apos;s, which gives its
                        people everything in it:{" "}
                        <code className={styles.command}>
                          kubectl label namespace {each.name} {ORGANIZATION_LABEL}={name || "<name>"}
                        </code>
                      </>
                    )}
                  </Alert>
                ))}
                {dropped.length > 0 && (
                  <Alert tone="warning" title={`Taking ${dropped.join(", ")} off the list`}>
                    Its people lose access, and nothing in it is deleted: what&apos;s there keeps running, and still
                    counts towards the limits.
                  </Alert>
                )}
              </div>
            ),
          },
          {
            title: "People",
            body: (
              <div className={styles.fields}>
                <p className={styles.note}>
                  By the address of their Authentik account. Someone without one is emailed an invitation as soon as
                  this is saved. Owners, admins and members can all change what&apos;s in its namespaces; for now, the
                  three are the same.
                </p>
                <fieldset className={styles.list}>
                  <legend className={styles.legend}>People</legend>
                  {form.members.map((member, index) => (
                    <div key={index} className={styles.listRow}>
                      <TextField
                        label="Email address"
                        type="email"
                        className={styles.grow}
                        error={shown[`members.${index}`]}
                        value={member.email}
                        onChange={(event) =>
                          set({
                            members: form.members.map((old, at) =>
                              at === index ? { ...old, email: event.target.value } : old,
                            ),
                          })
                        }
                        autoCapitalize="none"
                        autoComplete="off"
                        spellCheck={false}
                      />
                      <SelectField
                        label="Role"
                        value={member.role}
                        onChange={(event) =>
                          set({
                            members: form.members.map((old, at) =>
                              at === index ? { ...old, role: event.target.value as Role } : old,
                            ),
                          })
                        }
                        options={ROLES.map((role) => ({ value: role, label: ROLE_LABELS[role] }))}
                      />
                      <Button
                        variant="ghost"
                        aria-label={`Remove ${member.email.trim() || "this person"}`}
                        onClick={() => set({ members: form.members.filter((_, at) => at !== index) })}
                      >
                        Remove
                      </Button>
                    </div>
                  ))}
                  <div>
                    <Button
                      variant="secondary"
                      onClick={() => set({ members: [...form.members, { email: "", role: "member" }] })}
                    >
                      Add someone
                    </Button>
                  </div>
                </fieldset>
                {removed.length > 0 && (
                  <Alert tone="warning" title={`Taking ${removed.map(({ email }) => email).join(", ")} off the list`}>
                    They lose access to its namespaces. Their Authentik account stays.
                  </Alert>
                )}
              </div>
            ),
          },
        ]}
      />
      <FormFooter
        problems={errors}
        attempted={attempted}
        error={error}
        submitLabel={editing ? "Save changes" : "Create organization"}
        saving={saving}
        cancelHref={editing ? organizationHref(form.name) : "/organizations"}
      />
    </form>
  );
}
