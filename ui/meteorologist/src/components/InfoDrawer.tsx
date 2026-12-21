/**
 * @file
 * An information icon that opens a drawer of explanation.
 *
 * For what a page's readers need once and then know: what a table's
 * columns mean, say. Set out above the table it would push the table
 * down the page for everyone on every visit. Behind an icon it's there
 * for whoever wants it and out of the way of whoever doesn't.
 */
import type { ReactNode } from "react";

import { SideDrawer } from "./SideDrawer";
import styles from "./InfoDrawer.module.scss";

/**
 * @param props
 * @param props.title heads the drawer
 * @param props.label what the icon is called, for assistive technology
 * @param props.children the explanation, usually InfoDrawerEntry each
 * @returns
 */
export function InfoDrawer({ title, label, children }: { title: string; label: string; children: ReactNode }) {
  return (
    <SideDrawer
      title={title}
      label={label}
      triggerClassName={styles.icon}
      trigger={
        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden focusable="false">
          <circle cx="8" cy="8" r="7" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <circle cx="8" cy="4.75" r="1" fill="currentColor" />
          <path d="M8 7.25v4.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      }
    >
      {children}
    </SideDrawer>
  );
}

/**
 * One thing explained in the drawer, under a heading of its own.
 *
 * @param props
 * @param props.title
 * @param props.children
 * @returns
 */
export function InfoDrawerEntry({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className={styles.entry}>
      <h3 className={styles.heading}>{title}</h3>
      {children}
    </section>
  );
}
