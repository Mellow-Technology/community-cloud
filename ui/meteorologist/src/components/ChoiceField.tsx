"use client";

/**
 * @file
 * One of a few options, with its label shown above it like any other
 * field's. GUI Mellow's SegmentedControl names its group for screen
 * readers only, so forms took to putting a note above it to say what
 * it's for; this is that, once. The label is the group's legend for
 * assistive technology, and shown, hidden from it, for everyone else.
 */
import type { ReactNode } from "react";
import { SegmentedControl, type SegmentedControlProps } from "gui-mellow/SegmentedControl";

import styles from "./WebApplicationForm.module.scss";

/**
 * @param props SegmentedControl's, and a hint under it
 * @param props.hint
 * @returns
 */
export function ChoiceField<T extends string>({ hint, ...props }: SegmentedControlProps<T> & { hint?: ReactNode }) {
  return (
    <div className={styles.choice}>
      <span className={styles.legend} aria-hidden="true">
        {props.label}
      </span>
      <SegmentedControl<T> {...props} />
      {hint && <p className={styles.note}>{hint}</p>}
    </div>
  );
}
