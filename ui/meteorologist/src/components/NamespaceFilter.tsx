/**
 * @file
 * The "Namespace" filter above a list of things across namespaces:
 * Applications and every Storage tab. A plain GET form, so the choice
 * is in the URL and works without JavaScript. The cluster's own
 * namespaces aren't offered (lib/namespace/system.ts), unless one is
 * the one being shown.
 */
import { Button } from "gui-mellow/Button";
import { SelectField } from "gui-mellow/Field";

import styles from "@/components/page.module.scss";
import type { Namespace } from "@/lib/kube/types";
import { tenantNamespaces } from "@/lib/namespace/system";

/**
 * @param props
 * @param props.namespaces the namespaces the person can see
 * @param props.selected the namespace being shown, if only one
 * @returns nothing when there's nothing to choose between
 */
export function NamespaceFilter({ namespaces, selected }: { namespaces: Namespace[]; selected?: string }) {
  const offered = tenantNamespaces(namespaces, selected).toSorted((a, b) =>
    a.metadata.name.localeCompare(b.metadata.name),
  );
  if (offered.length === 0) return null;
  return (
    <form method="get" className={styles.filters}>
      <SelectField
        label="Namespace"
        name="namespace"
        defaultValue={selected ?? ""}
        options={[
          { value: "", label: "All namespaces" },
          ...offered.map((ns) => ({ value: ns.metadata.name, label: ns.metadata.name })),
        ]}
      />
      <Button type="submit" variant="secondary">
        Show
      </Button>
    </form>
  );
}
