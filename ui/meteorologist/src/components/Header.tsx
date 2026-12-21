/**
 * @file
 * The header: the name, the links, and the avatar that opens the
 * settings drawer, where who you're acting as and the rest are.
 *
 * Which links there are depends on what the person may do, which takes
 * asking the API server. The page doesn't wait for that: the layout
 * shows the links everyone has, and the rest follow (HeaderForViewer).
 */
import Link from "next/link";
import { SiteHeader } from "gui-mellow/SiteHeader";

import styles from "@/app/layout.module.scss";
import { SettingsDrawer } from "@/components/SettingsDrawer";
import { WeathervaneMark } from "@/components/WeathervaneMark";
import type { Viewer } from "@/lib/kube";
import { navigation, NOTHING_EXTRA, type Reach } from "@/lib/navigation";
import { getReach } from "@/lib/reach";

/**
 * @param props
 * @param props.viewer nothing when no one is signed in
 * @param props.reach
 * @returns
 */
export function Header({ viewer, reach = NOTHING_EXTRA }: { viewer?: Viewer; reach?: Reach }) {
  return (
    <SiteHeader
      brand={
        <Link href="/" className={styles.brand}>
          <WeathervaneMark />
          Meteorologist
        </Link>
      }
      items={navigation(reach)}
      actions={<SettingsDrawer viewer={viewer} />}
    />
  );
}

/**
 * The header with the links this person has a use for.
 *
 * @param props
 * @param props.viewer
 * @returns
 */
export async function HeaderForViewer({ viewer }: { viewer: Viewer }) {
  return <Header viewer={viewer} reach={await getReach()} />;
}
