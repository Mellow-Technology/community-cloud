"use client";

/**
 * @file
 * The application form's connections: services it connects to, a
 * table of them with what each will set, added from a picker under it
 * of the ServiceOfferings it may use; and, in a section of its own,
 * whether it offers itself, and how. See src/lib/offerings.
 */
import { useState } from "react";
import { Button } from "gui-mellow/Button";
import { ComboboxField, type ComboboxOption } from "gui-mellow/Combobox";
import { SelectField, TextField } from "gui-mellow/Field";
import { Switch } from "gui-mellow/Switch";
import { Table } from "gui-mellow/Table";

import { describeService } from "@/lib/offerings/describe";
import { apiNameProblem, apisFromNames, apiTitle, KNOWN_APIS } from "@/lib/offerings/apis";
import { connectionEnv, offeringKey, usableOfferings, type OfferingChoice } from "@/lib/offerings/present";
import { PROTOCOLS } from "@/lib/offerings/types";
import type { ConnectionRow, WebApplicationForm as FormModel } from "@/lib/webapp/form";
import { InfoDrawer, InfoDrawerEntry } from "./InfoDrawer";
import styles from "./WebApplicationForm.module.scss";

// What the picker matches what's typed against, for one offering: its
// title, its name, and what it does and speaks. The list shows titles
// alone, but "embeddings" still finds whatever speaks
// openai.embeddings.
const searchText = (each: OfferingChoice) =>
  [each.title, `${each.namespace}/${each.name}`, each.protocol, ...each.apis, each.description ?? ""]
    .join(" ")
    .toLowerCase();

/**
 * A service's description in the drawer: what it is, then the
 * endpoints it names as a list, each one a line that can be found.
 *
 * @param props
 * @param props.description as its offering has it
 * @returns
 */
function ServiceDescription({ description }: { description: string }) {
  const { prose, endpoints, points } = describeService(description);
  return (
    <>
      {(prose !== "" || points.length > 0) && (
        <InfoDrawerEntry title="What it does">
          {prose !== "" && <p>{prose}</p>}
          {points.length > 0 && (
            <ul className={styles.described}>
              {points.map((point) => (
                <li key={point}>{point}</li>
              ))}
            </ul>
          )}
        </InfoDrawerEntry>
      )}
      {endpoints.length > 0 && (
        <InfoDrawerEntry title="Endpoints">
          <ul className={styles.described}>
            {endpoints.map(({ method, path, note }) => (
              <li key={`${method} ${path}`}>
                <code>
                  {method} {path}
                </code>
                {note !== "" && <> {note}</>}
              </li>
            ))}
          </ul>
        </InfoDrawerEntry>
      )}
    </>
  );
}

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
  const searchable = new Map(usable.map((each) => [offeringKey(each), searchText(each)]));
  // The service chosen under the table, waiting for Add
  const [picked, setPicked] = useState("");
  const connected = rows.map((each) => `${each.namespace || form.namespace}/${each.offering}`);

  return (
    <div className={styles.fields}>
      <fieldset className={styles.list}>
        {/* Named for assistive technology only: the section's own
            heading, What it connects to, already says it on the page */}
        <legend className={styles.srOnly}>Connects to</legend>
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
              const called = row.name || row.offering || `connection ${index + 1}`;
              return [
                // What it is, as text: it's chosen under the table, when
                // the connection is added, and changed by removing it
                // and adding another. What's known about it is behind
                // the icon, as elsewhere, so a row stays a line.
                <div key="service" className={styles.service}>
                  <span className={styles.serviceTitle}>
                    <strong>{choice?.title ?? (key || "None chosen")}</strong>
                    {choice && (
                      <InfoDrawer title={choice.title} label={`About ${choice.title}`}>
                        <InfoDrawerEntry title="Offered as">
                          <p>
                            <code>{key}</code>, over {choice.protocol}.
                          </p>
                        </InfoDrawerEntry>
                        <ServiceDescription description={choice.description} />
                        {choice.apis.length > 0 && (
                          <InfoDrawerEntry title="Speaks">
                            <p>{choice.apis.map(apiTitle).join(", ")}.</p>
                          </InfoDrawerEntry>
                        )}
                      </InfoDrawer>
                    )}
                  </span>
                  {/* What needs acting on stays in the row */}
                  {choice && !choice.ready && <p>It isn&apos;t ready yet, so the application waits for it.</p>}
                  {!choice && (
                    <p>
                      {key
                        ? "Not offered to this namespace, or not visible to you."
                        : "Remove this, and add a service below."}
                    </p>
                  )}
                </div>,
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
        {usable.length > 0 && (
          <div className={styles.listRow}>
            <ComboboxField
              label="Add a connection"
              className={styles.grow}
              placeholder="Search services, or what they speak"
              filter={(option, text) => (searchable.get(option.value) ?? "").includes(text.trim().toLowerCase())}
              emptyMessage={
                form.namespace
                  ? `Nothing offered to ${form.namespace} matches.`
                  : "Choose the namespace first, under Where it lives."
              }
              options={usable.map((each) => ({
                value: offeringKey(each),
                label: each.title,
                // One connection to a service
                disabled: connected.includes(offeringKey(each)),
              }))}
              value={picked}
              onChange={setPicked}
            />
            <Button
              variant="secondary"
              disabled={picked === "" || connected.includes(picked)}
              onClick={() => {
                const [namespace = "", offering = ""] = picked.split("/");
                set("serviceConnections", [
                  ...rows,
                  { offering, namespace: namespace === form.namespace ? "" : namespace, name: "" },
                ]);
                setPicked("");
              }}
            >
              Add
            </Button>
          </div>
        )}
        {usable.length === 0 && (
          <p className={styles.note}>
            Nothing is offered to {form.namespace || "this namespace"} yet. An application offers itself under What it
            offers; anything else, with a ServiceOffering.
          </p>
        )}
      </fieldset>
    </div>
  );
}

/**
 * Whether the application offers itself to others, and as what: the
 * form's What it offers.
 *
 * @param props
 * @param props.form
 * @param props.errors the form's, as shown
 * @param props.set
 * @returns
 */
export function ServiceOffer({
  form,
  errors,
  set,
}: {
  form: FormModel;
  errors: Partial<Record<keyof FormModel, string>>;
  set: <K extends keyof FormModel>(key: K, value: FormModel[K]) => void;
}) {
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
            hint="Shown to whoever's choosing what to connect to: what it's for, and how to use it. A sentence that starts with a method and a path, such as GET /health, is listed as an endpoint."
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
