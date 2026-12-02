"use client";

/**
 * @file
 * What can be done with an application from its page: open it, edit it,
 * or delete it.
 *
 * Deleting asks first, through ConfirmDelete: what goes, what stays,
 * and the application's name typed to go ahead.
 */
import { useRouter } from "next/navigation";
import { useState } from "react";

import { ButtonGroup, type ButtonGroupItem } from "@/components/ButtonGroup";
import { ConfirmDelete } from "@/components/ConfirmDelete";
import { useAnnounce } from "@/components/StatusBar";
import { deleteWebApplication } from "@/lib/actions";
import type { DeletionSummary } from "@/lib/webapp/deletion";

export interface AppActionsProps {
  namespace: string;
  name: string;
  // Where it answers, once Cirrus has said
  url?: string;
  editHref: string;
  summary: DeletionSummary;
  // Already being deleted, so there's nothing more to do with it
  deleting: boolean;
  // What the person is allowed; what they aren't isn't offered
  canEdit: boolean;
  canDelete: boolean;
}

/**
 * @param props
 * @returns
 */
export function AppActions({ namespace, name, url, editHref, summary, deleting, canEdit, canDelete }: AppActionsProps) {
  const router = useRouter();
  const announce = useAnnounce();
  const [open, setOpen] = useState(false);

  const items: ButtonGroupItem[] = [
    ...(url ? [{ id: "open", label: "Open ↗", href: url, target: "_blank", rel: "noreferrer" }] : []),
    ...(canEdit ? [{ id: "edit", label: "Edit", href: editHref, disabled: deleting }] : []),
    ...(canDelete
      ? [{ id: "delete", label: "Delete", tone: "danger" as const, onClick: () => setOpen(true), disabled: deleting }]
      : []),
  ];

  return (
    <>
      <ButtonGroup label={`${name} actions`} items={items} />
      <ConfirmDelete
        open={open}
        name={name}
        description={`It's taken out of ${namespace}, along with what Cirrus made for it. This can't be undone.`}
        summary={summary}
        onClose={() => setOpen(false)}
        onDelete={(typed) => deleteWebApplication(namespace, name, typed)}
        onDeleted={() => {
          setOpen(false);
          announce(`Deleted ${name}`);
          router.push("/apps");
          router.refresh();
        }}
      />
    </>
  );
}
