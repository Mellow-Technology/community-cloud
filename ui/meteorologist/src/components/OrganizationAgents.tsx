"use client";

/**
 * @file
 * An organization's agents: tokens that manage the applications in
 * several of its namespaces over MCP. The list, making one, a new
 * token for one, changing where one works, and revoking one. See
 * src/lib/organizations/agents.ts for what one is, and AgentTokens.tsx
 * for a namespace's own, which this follows.
 *
 * A token is shown once, straight after it's made, with how to give
 * it to an MCP client, and isn't kept anywhere to show again.
 *
 * Everything here is done as the signed-in person, so who may is for
 * RBAC to say: an organization's owners and cluster admins. Nothing
 * is hidden from anyone else who gets this far; what they try is
 * refused, with the API server's reason.
 */
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Alert } from "gui-mellow/Alert";
import { Button } from "gui-mellow/Button";
import { CodeBlock } from "gui-mellow/CodeBlock";
import { SelectField, TextField } from "gui-mellow/Field";
import { Switch } from "gui-mellow/Switch";
import { Table } from "gui-mellow/Table";

import {
  createOrganizationAgent,
  deleteOrganizationAgent,
  renewOrganizationAgentToken,
  setOrganizationAgentNamespaces,
} from "@/lib/actions";
import {
  AGENT_ROLE,
  DEFAULT_LIFETIME,
  TOKEN_LIFETIMES,
  agentNameProblem,
  clientSetup,
  type AgentToken,
} from "@/lib/agents/tokens";
import type { AgentRow } from "@/lib/organizations/agents";
import pageStyles from "./page.module.scss";
import styles from "./WebApplicationForm.module.scss";
import { InfoDrawer, InfoDrawerEntry } from "./InfoDrawer";

/**
 * A date as a person reads it.
 *
 * @param iso
 * @returns
 */
function day(iso: string | undefined): string {
  return iso === undefined ? "" : new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium" });
}

/**
 * When an agent's newest token expires, or that it has expired.
 *
 * @param agent
 * @returns
 */
function expiry(agent: AgentRow): string {
  if (agent.tokenExpires === undefined) return "No token made here";
  return new Date(agent.tokenExpires).getTime() < Date.now()
    ? `Expired ${day(agent.tokenExpires)}`
    : `Expires ${day(agent.tokenExpires)}`;
}

/**
 * Where an agent works, as the list says it.
 *
 * @param agent
 * @returns
 */
function where(agent: AgentRow): string {
  if (!agent.made) return agent.problem ?? "Cirrus hasn't set it up yet";
  const names = agent.namespaces.join(", ") || "none";
  const scope = agent.listed.length === 0 ? `Every namespace (${names})` : names;
  return agent.refused.length > 0
    ? `${scope}. Refused: ${agent.refused.map((each) => each.name).join(", ")}, which ${agent.refused.length === 1 ? "isn't" : "aren't"} the organization's.`
    : scope;
}

/**
 * Where an agent is to work: everywhere, or in some namespaces.
 */
interface Choice {
  every: boolean;
  namespaces: string[];
}

const EVERYWHERE: Choice = { every: true, namespaces: [] };

/**
 * Choosing where an agent works.
 *
 * @param props
 * @param props.available the organization's namespaces
 * @param props.value
 * @param props.onChange
 * @param props.disabled
 * @returns
 */
function NamespaceChoice({
  available,
  value,
  onChange,
  disabled,
}: {
  available: string[];
  value: Choice;
  onChange: (value: Choice) => void;
  disabled?: boolean;
}) {
  return (
    <div className={styles.fields}>
      <Switch
        label="Every namespace the organization has, and any it's given later"
        checked={value.every}
        disabled={disabled}
        // Choosing some starts from all of them, to take away from
        onChange={(event) => onChange(event.target.checked ? EVERYWHERE : { every: false, namespaces: [...available] })}
      />
      {!value.every &&
        available.map((namespace) => (
          <Switch
            key={namespace}
            label={namespace}
            checked={value.namespaces.includes(namespace)}
            disabled={disabled}
            onChange={(event) =>
              onChange({
                every: false,
                namespaces: event.target.checked
                  ? [...value.namespaces, namespace]
                  : value.namespaces.filter((each) => each !== namespace),
              })
            }
          />
        ))}
      {!value.every && value.namespaces.length === 0 && (
        <p className={pageStyles.note}>Choose at least one namespace, or every namespace.</p>
      )}
    </div>
  );
}

/**
 * @param props
 * @param props.organization its name
 * @param props.title what people call it
 * @param props.namespaces the namespaces an agent can be given
 * @param props.agents
 * @param props.publicUrl Meteorologist's address, for the client setup
 * @returns
 */
export function OrganizationAgents({
  organization,
  title,
  namespaces,
  agents,
  publicUrl,
}: {
  organization: string;
  title: string;
  namespaces: string[];
  agents: AgentRow[];
  publicUrl: string;
}) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [days, setDays] = useState(String(DEFAULT_LIFETIME));
  const [choice, setChoice] = useState<Choice>(EVERYWHERE);
  // The agent whose namespaces are being changed, and to what
  const [editing, setEditing] = useState<{ agent: string; choice: Choice }>();
  const [busy, startWork] = useTransition();
  const [made, setMade] = useState<{ agent: string } & AgentToken>();
  const [result, setResult] = useState<{ ok: boolean; message: string }>();
  const problem = name.trim() === "" ? undefined : agentNameProblem(name.trim());
  const setup = made && clientSetup(publicUrl, made.token);
  const unchosen = (each: Choice) => !each.every && each.namespaces.length === 0;

  const act = (work: () => Promise<void>) =>
    startWork(async () => {
      setResult(undefined);
      setMade(undefined);
      await work();
      router.refresh();
    });

  const add = () =>
    act(async () => {
      const agent = name.trim();
      const created = await createOrganizationAgent(
        organization,
        agent,
        choice.every ? [] : choice.namespaces,
        Number(days),
      );
      if (!created.ok) {
        setResult({ ok: false, message: created.error });
        return;
      }
      setName("");
      setChoice(EVERYWHERE);
      if (created.value === undefined) {
        setResult({
          ok: true,
          message: `Added ${agent}. Cirrus hasn't made its ServiceAccount yet, so there's no token: use New token in a moment.`,
        });
      } else {
        setMade({ agent, ...created.value });
      }
    });

  const renew = (agent: string) =>
    act(async () => {
      const renewed = await renewOrganizationAgentToken(organization, agent, Number(days));
      if (renewed.ok) {
        setMade({ agent, ...renewed.value });
      } else {
        setResult({ ok: false, message: renewed.error });
      }
    });

  const save = () =>
    act(async () => {
      if (editing === undefined) return;
      const saved = await setOrganizationAgentNamespaces(
        organization,
        editing.agent,
        editing.choice.every ? [] : editing.choice.namespaces,
      );
      setResult(
        saved.ok
          ? { ok: true, message: `Changed where ${editing.agent} works. Its tokens go on working, there.` }
          : { ok: false, message: saved.error },
      );
      if (saved.ok) setEditing(undefined);
    });

  const revoke = (agent: string) =>
    act(async () => {
      const removed = await deleteOrganizationAgent(organization, agent);
      setResult(
        removed.ok
          ? { ok: true, message: `Revoked ${agent}. None of its tokens work any more.` }
          : { ok: false, message: removed.error },
      );
    });

  return (
    <div className={styles.form}>
      <section className={pageStyles.section}>
        <h2 className={pageStyles.heading}>
          Agents{" "}
          <InfoDrawer title="Agents" label="About agents">
            <InfoDrawerEntry title="What a token allows">
              <p>
                An agent token lets an AI agent, such as Claude Code, list, create and change the applications in{" "}
                {title}&apos;s namespaces over MCP, as {AGENT_ROLE} does for a person: in all of them, or in the ones
                chosen for it. It says which namespace each time, and is refused any that isn&apos;t one of its own.
              </p>
            </InfoDrawerEntry>
            <InfoDrawerEntry title="What it doesn't">
              <p>
                It can&apos;t delete applications, give them hostnames, turn their services off, or read Secrets: those
                stay with people, here. It never works outside the organization&apos;s namespaces, whatever is chosen
                for it, and loses a namespace the organization gives up.
              </p>
            </InfoDrawerEntry>
            <InfoDrawerEntry title="Who looks after them">
              <p>
                The organization&apos;s owners, and cluster admins. An agent for one namespace alone can also be made on
                that namespace&apos;s Agents tab, by whoever may hand out access there.
              </p>
            </InfoDrawerEntry>
          </InfoDrawer>
        </h2>
        {agents.length === 0 ? (
          <p className={pageStyles.empty}>None yet.</p>
        ) : (
          <Table
            columns={["Agent", "Works in", "Made", "Token", ""]}
            rows={agents.map((agent) => [
              <code key="name">{agent.name}</code>,
              where(agent),
              [day(agent.createdAt), agent.createdBy && `by ${agent.createdBy}`].filter(Boolean).join(" "),
              expiry(agent),
              <span key="actions" className={styles.buttons}>
                <Button
                  size="sm"
                  variant="ghost"
                  loading={busy}
                  disabled={!agent.made}
                  onClick={() => renew(agent.name)}
                >
                  New token
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  loading={busy}
                  onClick={() =>
                    setEditing({
                      agent: agent.name,
                      choice: { every: agent.listed.length === 0, namespaces: [...agent.listed] },
                    })
                  }
                >
                  Namespaces
                </Button>
                <Button size="sm" variant="ghost" loading={busy} onClick={() => revoke(agent.name)}>
                  Revoke
                </Button>
              </span>,
            ])}
          />
        )}
        {agents.some((agent) => !agent.made) && (
          <p className={pageStyles.note}>
            Cirrus makes each agent&apos;s ServiceAccount, usually within seconds. Until it has, there&apos;s nothing to
            make a token for.
          </p>
        )}
        {editing && (
          <div className={styles.fields}>
            <h3 className={pageStyles.heading}>
              Where <code>{editing.agent}</code> works
            </h3>
            <NamespaceChoice
              available={namespaces}
              value={editing.choice}
              disabled={busy}
              onChange={(next) => setEditing({ ...editing, choice: next })}
            />
            <div className={styles.buttons}>
              <Button loading={busy} disabled={unchosen(editing.choice)} onClick={save}>
                Save
              </Button>
              <Button variant="ghost" disabled={busy} onClick={() => setEditing(undefined)}>
                Cancel
              </Button>
            </div>
          </div>
        )}
        {made && setup && (
          <div className={styles.fields}>
            <Alert tone="success" role="status">
              A token for {made.agent}, good until {day(made.expiresAt)}. It&apos;s shown this once: copy it now. Every
              token for {made.agent} stops working when it&apos;s revoked.
            </Alert>
            <CodeBlock code={setup.command} language="sh" title="Claude Code" wrap />
            <CodeBlock code={setup.json} language="json" title="Other MCP clients" />
          </div>
        )}
        {result && (
          <Alert tone={result.ok ? "success" : "danger"} role="status">
            {result.message}
          </Alert>
        )}
      </section>

      <section className={pageStyles.section}>
        <h2 className={pageStyles.heading}>Add an agent</h2>
        <div className={styles.fields}>
          <div className={styles.row}>
            <TextField
              label="Name"
              placeholder="claude"
              hint="Its ServiceAccount's name, which shows in the cluster's audit log beside what it does."
              error={problem}
              value={name}
              onChange={(event) => setName(event.target.value)}
              autoCapitalize="none"
              spellCheck={false}
            />
            <SelectField
              label="Token lasts"
              value={days}
              onChange={(event) => setDays(event.target.value)}
              options={TOKEN_LIFETIMES.map((each) => ({
                value: String(each),
                label: each === 365 ? "A year" : `${each} days`,
              }))}
            />
          </div>
          <NamespaceChoice available={namespaces} value={choice} disabled={busy} onChange={setChoice} />
          <div>
            <Button
              loading={busy}
              disabled={name.trim() === "" || problem !== undefined || unchosen(choice)}
              onClick={add}
            >
              Add agent
            </Button>
          </div>
        </div>
      </section>
    </div>
  );
}
