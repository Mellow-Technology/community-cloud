"use client";

/**
 * @file
 * What can be done with a bucket from its page: edit it, or delete it.
 *
 * Deleting asks first, through ConfirmDelete, saying whether the
 * contents go too, and only goes ahead once the Bucket's name is typed.
 */
import { useRouter } from "next/navigation";
import { useState } from "react";

import { ButtonGroup, type ButtonGroupItem } from "@/components/ButtonGroup";
import { ConfirmDelete } from "@/components/ConfirmDelete";
import { useAnnounce } from "@/components/StatusBar";
import { deleteBucket } from "@/lib/actions";

/**
 * @param props
 * @param props.namespace
 * @param props.name the Bucket resource's
 * @param props.editHref
 * @param props.summary what deleting it removes and keeps
 * @param props.deleting already being deleted
 * @param props.canEdit
 * @param props.canDelete
 * @returns
 */
export function BucketActions({
  namespace,
  name,
  editHref,
  summary,
  deleting,
  canEdit,
  canDelete,
}: {
  namespace: string;
  name: string;
  editHref: string;
  summary: { removed: string[]; kept: string[] };
  deleting: boolean;
  canEdit: boolean;
  canDelete: boolean;
}) {
  const router = useRouter();
  const announce = useAnnounce();
  const [open, setOpen] = useState(false);

  const items: ButtonGroupItem[] = [
    ...(canEdit ? [{ id: "edit", label: "Edit", href: editHref, disabled: deleting }] : []),
    ...(canDelete
      ? [{ id: "delete", label: "Delete", tone: "danger" as const, onClick: () => setOpen(true), disabled: deleting }]
      : []),
  ];
  if (items.length === 0) {
    return null;
  }

  return (
    <>
      <ButtonGroup label={`${name} actions`} items={items} />
      <ConfirmDelete
        open={open}
        name={name}
        description={`It's taken out of ${namespace}. This can't be undone.`}
        summary={summary}
        onClose={() => setOpen(false)}
        onDelete={(typed) => deleteBucket(namespace, name, typed)}
        onDeleted={() => {
          setOpen(false);
          announce(`Deleted ${name}`);
          router.push("/storage");
          router.refresh();
        }}
      />
    </>
  );
}
