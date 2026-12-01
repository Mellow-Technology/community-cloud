/**
 * @file
 * What someone sees before they've been given access to anything:
 * being let in to Meteorologist only takes a "k8s-" group, and having
 * access to a namespace is a separate grant. And what they see on a
 * "new" page when they can see namespaces but not make the thing in
 * any of them.
 */
import styles from "@/components/page.module.scss";

/**
 * @returns
 */
export function NoNamespaces() {
  return (
    <p className={styles.empty}>
      You don&apos;t have access to any namespaces yet. A cluster admin can give your group access to one.
    </p>
  );
}

/**
 * @param props
 * @param props.seen how many namespaces they can see
 * @param props.action what they can't do in them: "make buckets"
 * @returns
 */
export function CantMakeHere({ seen, action }: { seen: number; action: string }) {
  return (
    <p className={styles.empty}>
      You can see {seen === 1 ? "a namespace" : "some namespaces"}, but not {action} in {seen === 1 ? "it" : "them"}. A
      cluster admin can change that.
    </p>
  );
}
