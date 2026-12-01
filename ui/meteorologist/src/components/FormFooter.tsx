/**
 * @file
 * The bottom of a form that saves a whole thing (an application, a
 * bucket, a user, a namespace's settings): kept in view as the form
 * scrolls, with what stops it saving, why it didn't, and its buttons.
 * Every such form ends with it, so they all save the same way:
 *
 * - A field's problem is shown at the field, and the first of them here
 *   too once saving has been tried, since the field may be off screen.
 * - Why the save failed, when the server refused it.
 * - The button, and Cancel back to where the form was opened from on a
 *   page that's only the form. A form that's one tab of a page has no
 *   Cancel: there's nowhere to go back to.
 */
import type { ReactNode } from "react";
import { Alert } from "gui-mellow/Alert";
import { Button } from "gui-mellow/Button";

import styles from "./WebApplicationForm.module.scss";

/**
 * @param props
 * @param props.problems the fields' problems, by field
 * @param props.attempted whether saving has been tried, so they're shown
 * @param props.error why the save failed
 * @param props.submitLabel what the button says: "Create bucket"
 * @param props.saving
 * @param props.cancelHref where Cancel goes, on a page that's only the form
 * @param props.children anything else to say here, such as a warning
 * @returns
 */
export function FormFooter({
  problems,
  attempted,
  error,
  submitLabel,
  saving,
  cancelHref,
  children,
}: {
  problems: Partial<Record<string, string>>;
  attempted: boolean;
  error?: string;
  submitLabel: string;
  saving: boolean;
  cancelHref?: string;
  children?: ReactNode;
}) {
  const first = Object.values(problems).find((problem) => problem !== undefined);
  return (
    <div className={styles.footer}>
      {attempted && first !== undefined && (
        <Alert tone="danger" title="Some fields need another look" role="alert">
          {first}
        </Alert>
      )}
      {error && (
        <Alert tone="danger" title="Not saved" role="alert">
          {error}
        </Alert>
      )}
      {children}
      <div className={styles.buttons}>
        <Button type="submit" loading={saving}>
          {submitLabel}
        </Button>
        {cancelHref && (
          <Button variant="ghost" href={cancelHref}>
            Cancel
          </Button>
        )}
      </div>
    </div>
  );
}
