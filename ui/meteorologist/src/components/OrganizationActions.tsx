"use client";

/**
 * @file
 * What can be done with an organization from its page: edit it, or
 * delete it, once its name is typed.
 */
import { useRouter } from "next/navigation";
import { useState } from "react";

import { ButtonGroup } from "@/components/ButtonGroup";
import { ConfirmDelete } from "@/components/ConfirmDelete";
import { useAnnounce } from "@/components/StatusBar";
import { deleteOrganization } from "@/lib/actions";
import { organizationHref } from "@/lib/organizations/present";

/**
 * @param props
 * @param props.name
 * @param props.summary what deleting it removes and keeps
 * @param props.deleting already being deleted
 * @returns
 */
export function OrganizationActions({
  name,
  summary,
  deleting,
}: {
  name: string;
  summary: { removed: string[]; kept: string[] };
  deleting: boolean;
}) {
  const router = useRouter();
  const announce = useAnnounce();
  const [open, setOpen] = useState(false);

  return (
    <>
      <ButtonGroup
        label={`${name} actions`}
        items={[
          { id: "edit", label: "Edit", href: `${organizationHref(name)}/edit`, disabled: deleting },
          { id: "delete", label: "Delete", tone: "danger", onClick: () => setOpen(true), disabled: deleting },
        ]}
      />
      <ConfirmDelete
        open={open}
        name={name}
        description="An organization made again under the same name has its namespaces back, and its people are listed again by hand."
        summary={summary}
        onClose={() => setOpen(false)}
        onDelete={(typed) => deleteOrganization(name, typed)}
        onDeleted={() => {
          setOpen(false);
          announce(`Deleting ${name}`);
          router.push("/organizations");
          router.refresh();
        }}
      />
    </>
  );
}
