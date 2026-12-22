"use client";

/**
 * @file
 * The drawer behind the header's avatar: who requests are made as,
 * light or dark, and the way to sign out.
 *
 * These used to sit in the header itself, where the name, a sign out
 * button and a three-way theme switch took a third of its width and
 * the switch was dropped on a phone for want of room. Behind one
 * button they cost the header an avatar, and there's somewhere to put
 * the next setting.
 *
 * Who you are stays one click away because it's the answer to most
 * "why can't I see that" questions: everything here is done with this
 * person's own permissions, and the drawer lists the groups those
 * come from.
 *
 * The button and the drawer's behaviour are SideDrawer's.
 */
import { Avatar } from "gui-mellow/Avatar";
import { Badge } from "gui-mellow/Badge";
import { Button } from "gui-mellow/Button";
import { ThemeToggle } from "gui-mellow/ThemeToggle";

import type { Viewer } from "@/lib/kube";
import { signedInAs } from "@/lib/viewer";
import { SideDrawer } from "./SideDrawer";
import styles from "./SettingsDrawer.module.scss";

// The avatar's width in the header, to sit level with its links
const HEADER_AVATAR = 32;

// And in the drawer, where it heads the section about the person
const DRAWER_AVATAR = 48;

/**
 * @param props
 * @param props.viewer nothing when no one is signed in, and then the
 *   drawer holds only what needs no one
 * @returns
 */
export function SettingsDrawer({ viewer }: { viewer?: Viewer }) {
  const who = viewer && signedInAs(viewer);

  return (
    <>
      {viewer && viewer.mode !== "user" && (
        <span className={styles.mode}>
          <Badge tone="warning" dot>
            {viewer.mode}
          </Badge>
        </span>
      )}
      <SideDrawer
        title="Settings"
        label={who ? `Settings, and signed in as ${who.name}` : "Settings"}
        triggerClassName={styles.trigger}
        trigger={
          who ? (
            <Avatar name={who.name} size={HEADER_AVATAR} aria-hidden />
          ) : (
            <span className={styles.label}>Settings</span>
          )
        }
      >
        {who && (
          <section className={styles.section}>
            <h3 className={styles.heading}>{who.heading}</h3>
            <div className={styles.person}>
              <Avatar name={who.name} size={DRAWER_AVATAR} aria-hidden />
              <span className={styles.name}>{who.name}</span>
            </div>
            <p className={styles.note}>{who.note}</p>
            {who.groups.length > 0 && (
              <ul className={styles.groups} aria-label="Groups">
                {who.groups.map((group) => (
                  <li key={group}>{group}</li>
                ))}
              </ul>
            )}
          </section>
        )}

        <section className={styles.section}>
          <h3 className={styles.heading}>Appearance</h3>
          <ThemeToggle />
        </section>

        {who?.canSignOut && (
          <form action="/auth/logout" method="post" className={styles.section}>
            <Button type="submit" variant="secondary" size="sm">
              Sign out
            </Button>
          </form>
        )}
      </SideDrawer>
    </>
  );
}
