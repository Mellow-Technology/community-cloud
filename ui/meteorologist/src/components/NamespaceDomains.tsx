"use client";

/**
 * @file
 * A namespace's domains: the ones it holds, the ones it's proving, and
 * the means to add one or let one go.
 *
 * An application here is only served on hostnames under a domain the
 * namespace holds, so that one namespace can't take a name that's
 * another's (operators/cirrus/src/domains). A domain is held by
 * proving it: adding one here makes a Domain, Cirrus says which TXT
 * record to publish, and once it sees the record the domain is the
 * namespace's. Nobody at the cluster has to take anyone's word.
 *
 * The other way is for the cluster's owner: a cluster admin can give a
 * namespace a domain outright, for the cluster's own names and ones
 * they vouch for. That's kept on the Namespace, where the people
 * working in it can't change it.
 *
 * What's shown as held is Cirrus's own report, not worked out here, so
 * it includes domains held through a DNS provider and leaves out the
 * parts of each that another namespace holds.
 */
import { useRouter } from "next/navigation";
import { useState, useTransition, type FormEvent } from "react";
import { Disclosure } from "gui-mellow/Accordion";
import { Alert } from "gui-mellow/Alert";
import { Button } from "gui-mellow/Button";
import { TextField } from "gui-mellow/Field";
import { StatusDot } from "gui-mellow/StatusDot";
import { Table } from "gui-mellow/Table";

import { addDomain, removeDomain, setGrantedDomains } from "@/lib/actions";
import { domainProblem, domainState } from "@/lib/domains/domains";
import type { Domain, DomainsReport } from "@/lib/domains/types";
import { CopyableCode } from "./CopyableCode";
import pageStyles from "./page.module.scss";
import styles from "./WebApplicationForm.module.scss";

// How each way of holding a domain is said
const SOURCES: Record<DomainsReport["held"][number]["source"], string> = {
  verified: "Proved by its TXT record",
  granted: "Given by a cluster admin",
  dns: "Published by a DNS provider",
};

/**
 * @param props
 * @param props.namespace
 * @param props.domains the namespace's Domains, proved or not
 * @param props.report what Cirrus says the namespace holds; missing
 *   when it hasn't said
 * @param props.granted the domains on the Namespace's annotation
 * @param props.canGrant whether the person may change the Namespace
 * @param props.canChange whether the person may add and remove Domains
 * @returns
 */
export function NamespaceDomains({
  namespace,
  domains,
  report,
  granted,
  canGrant,
  canChange,
}: {
  namespace: string;
  domains: Domain[];
  report?: DomainsReport;
  granted: string[];
  canGrant: boolean;
  canChange: boolean;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [result, setResult] = useState<{ ok: boolean; message: string }>();
  const [adding, setAdding] = useState("");
  const [addError, setAddError] = useState<string>();
  const [grant, setGrant] = useState(granted.join(", "));

  const act = (work: () => Promise<{ ok: true } | { ok: false; error: string }>, done: string) =>
    startTransition(async () => {
      setResult(undefined);
      const outcome = await work();
      setResult(outcome.ok ? { ok: true, message: done } : { ok: false, message: outcome.error });
      router.refresh();
    });

  const add = (event: FormEvent) => {
    event.preventDefault();
    const problem = domainProblem(adding);
    setAddError(problem);
    if (problem !== undefined) {
      return;
    }
    const domain = adding;
    act(
      () => addDomain(namespace, domain),
      `${domain.trim()} added. Publish the record below and Cirrus will find it within a few minutes.`,
    );
    setAdding("");
  };

  const waiting = domains.filter((domain) => domainState(domain).state !== "verified");
  const proved = domains.filter((domain) => domainState(domain).state === "verified");
  const byName = new Map(domains.map((domain) => [domain.spec.domain.trim().toLowerCase(), domain]));

  return (
    <div className={styles.fields}>
      <p className={pageStyles.empty}>
        {report?.ownership === "enforce"
          ? "An application here is only served on hostnames under a domain this namespace holds."
          : report?.ownership === "report"
            ? "This cluster doesn't yet hold applications to their namespace's domains: a hostname outside them is served, and the application says so. Once it does, only hostnames under these will be."
            : report?.ownership === "off"
              ? "This cluster doesn't check whose domain a hostname is under."
              : "Cirrus hasn't said which domains this namespace holds; it may be older than domains, or not have looked yet."}{" "}
        A domain covers every name under it.
      </p>

      {report !== undefined && report.held.length > 0 ? (
        <Table
          columns={["Domain", "Held because", ""]}
          rows={report.held.map((held) => {
            const domain = held.source === "verified" ? byName.get(held.domain) : undefined;
            return [
              <span key="domain">
                <code>{held.domain}</code>
                {(held.except ?? []).length > 0 && (
                  <p className={styles.note}>Not {(held.except ?? []).join(", ")}: another namespace holds that.</p>
                )}
              </span>,
              SOURCES[held.source],
              domain !== undefined && canChange ? (
                <Button
                  key="remove"
                  size="sm"
                  variant="ghost"
                  loading={pending}
                  onClick={() =>
                    act(
                      () => removeDomain(namespace, domain.metadata.name),
                      `${held.domain} is no longer this namespace's. Applications on it stop being served there.`,
                    )
                  }
                >
                  Let go
                </Button>
              ) : (
                ""
              ),
            ];
          })}
        />
      ) : (
        report !== undefined && <p className={pageStyles.empty}>This namespace holds no domains yet.</p>
      )}

      {proved
        .filter((domain) => !(report?.held ?? []).some((held) => held.domain === domain.spec.domain))
        .map((domain) => (
          <p key={domain.metadata.name} className={styles.note}>
            <code>{domain.spec.domain}</code> is proved; Cirrus will list it as held shortly.
          </p>
        ))}

      {waiting.map((domain) => {
        const state = domainState(domain);
        return (
          <section key={domain.metadata.name} className={pageStyles.section}>
            <h3 className={pageStyles.heading}>
              <code>{domain.spec.domain}</code> <StatusDot tone={state.tone}>{state.label}</StatusDot>
            </h3>
            {state.state === "invalid" ? (
              <p className={styles.note}>{state.message}</p>
            ) : domain.status?.record !== undefined && domain.status.value !== undefined ? (
              <>
                <p className={pageStyles.empty}>
                  {state.state === "missing"
                    ? state.message
                    : "Add this TXT record where the domain's DNS is kept. Cirrus looks for it every few minutes, and the domain is this namespace's once it's found. Leave the record in place afterwards: it's checked from time to time."}
                </p>
                <Table
                  columns={["Type", "Name", "Value"]}
                  rows={[
                    [
                      "TXT",
                      <CopyableCode key="name" text={domain.status.record} />,
                      <CopyableCode key="value" text={domain.status.value} />,
                    ],
                  ]}
                />
                {state.state !== "missing" && state.message.includes("not this namespace's") && (
                  <p className={styles.note}>
                    A verification record is there, but with another value: another namespace&apos;s, or an old one.
                    Both can be kept side by side.
                  </p>
                )}
              </>
            ) : (
              <p className={pageStyles.empty}>Cirrus hasn&apos;t looked at this yet.</p>
            )}
            {/* One still held is let go from the table above */}
            {canChange && state.state !== "missing" && (
              <Button
                size="sm"
                variant="ghost"
                loading={pending}
                onClick={() =>
                  act(() => removeDomain(namespace, domain.metadata.name), `${domain.spec.domain} removed.`)
                }
              >
                Remove
              </Button>
            )}
          </section>
        );
      })}

      {canChange && (
        <Disclosure title="Add a domain">
          <form className={styles.fields} onSubmit={add} noValidate>
            <TextField
              label="Domain"
              value={adding}
              placeholder="acme.example"
              hint="One you can add a DNS record to. Every name under it is covered, so the domain itself is enough."
              error={addError}
              onChange={(event) => setAdding(event.target.value)}
            />
            <div>
              <Button type="submit" loading={pending}>
                Add domain
              </Button>
            </div>
          </form>
        </Disclosure>
      )}

      {canGrant && (
        <Disclosure title="Give this namespace a domain without proof">
          <form
            className={styles.fields}
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              act(() => setGrantedDomains(namespace, grant), "Saved. Cirrus takes it up within a few minutes.");
            }}
          >
            <p className={pageStyles.empty}>
              For the cluster&apos;s own names, and domains you vouch for. Only someone who can change the namespace
              itself can set this, so the people working in it can&apos;t give themselves a domain.
            </p>
            <TextField
              label="Domains"
              value={grant}
              placeholder="example.org, example.net"
              hint="With commas between. Empty takes them all away."
              onChange={(event) => setGrant(event.target.value)}
            />
            <div>
              <Button type="submit" variant="secondary" loading={pending}>
                Save
              </Button>
            </div>
          </form>
        </Disclosure>
      )}

      {result && (
        <Alert tone={result.ok ? "success" : "danger"} role="status">
          {result.message}
        </Alert>
      )}
    </div>
  );
}
