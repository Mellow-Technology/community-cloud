"use client";

/**
 * @file
 * A button and the drawer it opens from the side of the page: the
 * header's settings (SettingsDrawer) and the explanations behind an
 * information icon (InfoDrawer) both are one.
 *
 * gui-mellow's Drawer is only the panel. What a page needs around it
 * is the same each time, so it's here once: the button says it opens
 * a dialog and whether it's open, focus goes into the drawer and back
 * to the button, and Escape, the close button, the button itself or a
 * click anywhere else on the page closes it.
 *
 * The drawer is drawn on the body, not beside its button. The header
 * sticks to the top of the page with a layer of its own, and a table
 * scrolls sideways and clips what's in it; a panel inside either
 * would be stacked or cut off with it instead of lying over the page.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Drawer } from "gui-mellow/Drawer";

import styles from "./SideDrawer.module.scss";

// Whether this is the browser, where there's a body to draw on. The
// server and the first render in the browser both say no, so they
// agree.
const subscribeToNothing = () => () => {};
const inBrowser = () => true;
const onServer = () => false;

/**
 * @param props
 * @param props.title heads the drawer, and names it
 * @param props.label what the button is called, for assistive
 *   technology
 * @param props.trigger what the button shows
 * @param props.triggerClassName how the button looks
 * @param props.children what the drawer holds
 * @returns
 */
export function SideDrawer({
  title,
  label,
  trigger,
  triggerClassName,
  children,
}: {
  title: string;
  label: string;
  trigger: ReactNode;
  triggerClassName?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const mounted = useSyncExternalStore(subscribeToNothing, inBrowser, onServer);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);

  const close = useCallback(() => {
    setOpen(false);
    button.current?.focus();
  }, []);

  // The drawer doesn't cover the page, so a click on the page is taken
  // as being done with it. The button that opens it closes it itself.
  useEffect(() => {
    if (!open) {
      return;
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!panel.current?.contains(target) && !button.current?.contains(target)) {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  // Into the drawer once it's open, for a keyboard and a screen reader
  useEffect(() => {
    if (open) {
      panel.current?.focus();
    }
  }, [open]);

  return (
    <>
      <button
        ref={button}
        type="button"
        className={[styles.trigger, triggerClassName].filter(Boolean).join(" ")}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={label}
        onClick={() => setOpen((was) => !was)}
      >
        {trigger}
      </button>
      {mounted &&
        createPortal(
          <Drawer
            ref={panel}
            open={open}
            onClose={close}
            title={title}
            tabIndex={-1}
            role="dialog"
            aria-label={title}
            className={styles.drawer}
          >
            {children}
          </Drawer>,
          document.body,
        )}
    </>
  );
}
