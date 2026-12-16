/**
 * @file
 * The header: the name, the links, and who you're acting as.
 *
 * Which links there are depends on what the person may do, which takes
 * asking the API server. The page doesn't wait for that: the layout
 * shows the links everyone has, and the rest follow (HeaderForViewer).
 */
import Link from "next/link";
import { SiteHeader } from "gui-mellow/SiteHeader";
import { ThemeToggle } from "gui-mellow/ThemeToggle";

import styles from "@/app/layout.module.scss";
import { ViewerMenu } from "@/components/ViewerMenu";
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
      actions={
        <>
          {viewer && <ViewerMenu viewer={viewer} />}
          {/* Left to the system's setting on a phone, where the header has no room for it */}
          <span className={styles.theme}>
            <ThemeToggle />
          </span>
        </>
      }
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
