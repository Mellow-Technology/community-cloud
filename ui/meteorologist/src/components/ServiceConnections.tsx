"use client";

/**
 * @file
 * The application form's connections: services it connects to, a
 * table of them, each chosen from the ServiceOfferings it may use, with
 * what it will set; and
 * whether it offers itself, and how. See src/lib/offerings.
 */
import { useState } from "react";
import { Button } from "gui-mellow/Button";
import { ComboboxField, type ComboboxOption } from "gui-mellow/Combobox";
import { SelectField, TextField } from "gui-mellow/Field";
import { Switch } from "gui-mellow/Switch";
import { Table } from "gui-mellow/Table";

import { apiNameProblem, apisFromNames, apiTitle, KNOWN_APIS } from "@/lib/offerings/apis";
import { connectionEnv, offeringKey, usableOfferings, type OfferingChoice } from "@/lib/offerings/present";
import { PROTOCOLS } from "@/lib/offerings/types";
import type { ConnectionRow, WebApplicationForm as FormModel } from "@/lib/webapp/form";
import styles from "./WebApplicationForm.module.scss";

// The picker matches what's typed against an offering's title, its
// name, and its description, which has its APIs: "embeddings" finds
// whatever speaks openai.embeddings
const matchesAnything = (option: ComboboxOption, text: string) => {
  const needle = text.trim().toLowerCase();
  return (
    needle === "" ||
    [option.label, option.value, typeof option.description === "string" ? option.description : ""].some((each) =>
      each.toLowerCase().includes(needle),
    )
  );
};

/**
 * @param props
 * @param props.form
 * @param props.offerings every offering the person can see
 * @param props.errors the form's, as shown
 * @param props.set
 * @returns
 */
export function ServiceConnections({
  form,
  offerings,
  errors,
  set,
}: {
  form: FormModel;
  offerings: OfferingChoice[];
  errors: Partial<Record<keyof FormModel, string>>;
  set: <K extends keyof FormModel>(key: K, value: FormModel[K]) => void;
}) {
  const usable = usableOfferings(offerings, form.namespace);
  const rows = form.serviceConnections;
  const update = (index: number, change: Partial<ConnectionRow>) =>
    set(
      "serviceConnections",
      rows.map((row, at) => (at === index ? { ...row, ...change } : row)),
    );
  const appName = form.name || "<app>";
  // What's being typed into the APIs field, offered as an API of its
  // own when it isn't one of the known ones
  const [apiText, setApiText] = useState("");
  const typedApi = apiText.trim().toLowerCase();
  const offeredApis = form.offerApis.map((api) => api.name);
  const apiOptions: ComboboxOption[] = [
    ...KNOWN_APIS.map((api) => ({ value: api.name, label: api.name, description: api.description })),
    // Ones it already names that aren't known
    ...form.offerApis
      .filter((offered) => !KNOWN_APIS.some((api) => api.name === offered.name))
      .map((offered) => ({ value: offered.name, label: offered.name, description: offered.schema ?? "Its own" })),
    ...(typedApi !== "" &&
    apiNameProblem(typedApi) === undefined &&
    !KNOWN_APIS.some((api) => api.name === typedApi) &&
    !offeredApis.includes(typedApi)
      ? [{ value: typedApi, label: typedApi, description: "An API of its own" }]
      : []),
  ];

  return (
    <div className={styles.fields}>
      <fieldset className={styles.list}>
        <legend className={styles.legend}>Connects to</legend>
        <p className={styles.note}>
          Services other applications offer. Each connection sets environment variables named for it, such as{" "}
          <code>SEARCH_URL</code>, so nothing is copied by hand; what it&apos;s named is what they start with.{" "}
          {form.namespace || "This namespace"}&apos;s own come first, then those other namespaces share with it.
        </p>
        {rows.length > 0 && (
          <Table
            className={`${styles.fieldTable} ${styles.connectionTable}`}
            columns={[
              "Service",
              "Named",
              "Sets",
              { label: <span className={styles.srOnly}>Actions</span>, align: "end" },
            ]}
            rows={rows.map((row, index) => {
              const key = row.offering ? `${row.namespace || form.namespace}/${row.offering}` : "";
              const choice = offerings.find((each) => offeringKey(each) === key);
              const env = choice && connectionEnv(choice, row.name, form.namespace);
              const taken = rows
                .filter((_, at) => at !== index)
                .map((each) => `${each.namespace || form.namespace}/${each.offering}`);
              const called = row.name || row.offering || `connection ${index + 1}`;
              return [
                <ComboboxField
                  key="service"
                  label={`Service of ${called}`}
                  hideLabel
                  placeholder="Search services, or what they speak"
                  filter={matchesAnything}
                  emptyMessage={
                    form.namespace
                      ? `Nothing offered to ${form.namespace} matches.`
                      : "Choose the namespace first, under Where it lives."
                  }
                  // What the chosen one is, under it
                  hint={
                    choice &&
                    (choice.description || choice.apis.length > 0 || !choice.ready) && (
                      <>
                        {choice.description && <>{choice.description} </>}
                        {choice.apis.length > 0 && <>Speaks {choice.apis.map(apiTitle).join(", ")}. </>}
                        {!choice.ready && "It isn't ready yet, so the application waits for it."}
                      </>
                    )
                  }
                  options={[
                    ...usable.map((each) => ({
                      value: offeringKey(each),
                      label: each.title,
                      description: [
                        `${each.namespace}/${each.name}`,
                        each.protocol,
                        each.apis.length > 0 ? `speaks ${each.apis.join(", ")}` : undefined,
                        each.ready ? undefined : "not ready",
                        each.description,
                      ]
                        .filter(Boolean)
                        .join(" · "),
                      disabled: taken.includes(offeringKey(each)),
                    })),
                    // One it already names that isn't usable or visible
                    ...(key && !usable.some((each) => offeringKey(each) === key)
                      ? [
                          {
                            value: key,
                            label: key,
                            description: "Not offered to this namespace, or not visible to you",
                          },
                        ]
                      : []),
                  ]}
                  value={key}
                  onChange={(value) => {
                    const [namespace = "", offering = ""] = value.split("/");
                    update(index, { namespace: namespace === form.namespace ? "" : namespace, offering });
                  }}
                />,
                <TextField
                  key="named"
                  label={`Name of ${called}`}
                  hideLabel
                  placeholder={row.offering || "search"}
                  value={row.name}
                  onChange={(event) => update(index, { name: event.target.value })}
                  autoCapitalize="none"
                  spellCheck={false}
                />,
                choice && env ? (
                  <p key="sets" className={styles.sets}>
                    {env.variables.map((variable, at) => (
                      <span key={variable}>
                        {at > 0 && ", "}
                        <code>{variable}</code>
                      </span>
                    ))}
                    {env.credentials === "given" && " and its credentials, from its Secret"}.
                    {env.credentials === "withheld" &&
                      ` Its credentials stay in ${choice.namespace}: a pod can't read another namespace's Secrets.`}
                  </p>
                ) : (
                  ""
                ),
                <span key="actions" className={styles.rowActions}>
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={`Remove ${called}`}
                    onClick={() =>
                      set(
                        "serviceConnections",
                        rows.filter((_, at) => at !== index),
                      )
                    }
                  >
                    Remove
                  </Button>
                </span>,
              ];
            })}
          />
        )}
        {errors.serviceConnections && <p className={styles.error}>{errors.serviceConnections}</p>}
        <div>
          <Button
            variant="secondary"
            size="sm"
            disabled={usable.length === 0}
            onClick={() => set("serviceConnections", [...rows, { offering: "", namespace: "", name: "" }])}
          >
            Add a connection
          </Button>
        </div>
        {usable.length === 0 && (
          <p className={styles.note}>
            Nothing is offered to {form.namespace || "this namespace"} yet. An application offers itself below; anything
            else, with a ServiceOffering.
          </p>
        )}
      </fieldset>

      <Switch
        label="Offer it to other applications"
        checked={form.offers}
        onChange={(event) => set("offers", event.target.checked)}
        description={
          <>
            Cirrus makes a ServiceOffering for its Service, <code>{appName}</code>, so others can pick it here and get
            its address as environment variables.
          </>
        }
      />
      {form.offers && (
        <div className={`${styles.indented} ${styles.fields}`}>
          <div className={styles.row}>
            <TextField
              label="Title"
              placeholder={form.name || "Product search"}
              value={form.offerTitle}
              onChange={(event) => set("offerTitle", event.target.value)}
            />
            <SelectField
              label="Protocol"
              value={form.offerProtocol}
              options={PROTOCOLS.map((protocol) => ({ value: protocol, label: protocol }))}
              onChange={(event) => set("offerProtocol", event.target.value)}
            />
          </div>
          <TextField
            label="What it does"
            placeholder="Full-text search over the catalogue. POST /query with a JSON body."
            hint="Shown to whoever's choosing what to connect to: what it's for, and how to use it."
            value={form.offerDescription}
            onChange={(event) => set("offerDescription", event.target.value)}
          />
          <ComboboxField
            multiple
            label="Speaks"
            placeholder={form.offerApis.length > 0 ? "" : "None"}
            hint="Well-known APIs it serves at its URL, so it can be found by what it does. Type a name for one of its own."
            error={errors.offerApis}
            options={apiOptions}
            value={offeredApis}
            onInputChange={setApiText}
            onChange={(values) => {
              set("offerApis", apisFromNames(values, form.offerApis));
              setApiText("");
            }}
            emptyMessage="Lower case, with dots between the parts, such as example.inventory."
            autoCapitalize="none"
            spellCheck={false}
          />
          <div className={styles.row}>
            <TextField
              label="Path"
              placeholder="/api"
              hint="Added to its URL, if its API isn't at the root."
              error={errors.offerPath}
              value={form.offerPath}
              onChange={(event) => set("offerPath", event.target.value)}
            />
            <TextField
              label="Shared with"
              placeholder="None"
              hint={`Other namespaces that may connect, beyond ${form.namespace || "its own"}.`}
              error={errors.offerShareWith}
              value={form.offerShareWith}
              onChange={(event) => set("offerShareWith", event.target.value)}
              autoCapitalize="none"
              spellCheck={false}
            />
          </div>
        </div>
      )}
    </div>
  );
}
