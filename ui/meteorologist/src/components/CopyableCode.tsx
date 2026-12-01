"use client";

/**
 * @file
 * A short value to type somewhere else, such as a username: shown as
 * code, with a button to copy it.
 */
import { CopyButton } from "gui-mellow/CodeBlock";

import styles from "./RevealSecret.module.scss";

/**
 * @param props
 * @param props.text
 * @returns
 */
export function CopyableCode({ text }: { text: string }) {
  return (
    <span className={styles.shown}>
      <code className={styles.value}>{text}</code>
      <CopyButton text={text} />
    </span>
  );
}
