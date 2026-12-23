/**
 * @file
 * Start Hubble UI when it's wanted, and stop it afterwards.
 *
 * Hubble UI is a tool for looking into a problem, and it used to run
 * all the time: several hundred megabytes of memory on a cluster where
 * nothing else in kube-system but a Cilium agent holds as much, for
 * something opened a few times a year. Nothing depends on it, since
 * Meteorologist's network map and "hubble observe" both talk to Hubble
 * Relay.
 *
 * So Cilium's values install it with no replicas (see
 * k8s/networking/cilium/Cilium.values.yaml), and these commands scale
 * it up and back down. Installed-and-stopped was chosen over not
 * installed: its Deployment, Service and permissions are all there, so
 * starting it changes one number and needs no chart, and the cilium
 * bundle puts that number back to none whenever it runs, which is what
 * keeps one that was forgotten from staying on for good.
 *
 * It doesn't stop itself after a while, which the work this came from
 * asked for. That needs something in the cluster allowed to scale it
 * down on a timer, and is left for when it's shown to be needed.
 *
 * Scaling it by hand does the same thing, and nothing here minds: this
 * is the same "kubectl scale", with a check first and how to reach it
 * afterwards.
 */
import {
  CommandPurpose,
  CommandScope,
  CommandSpec,
  CommandTarget,
  OutputType,
} from "./Command.ts";
import CloudConfig from "../../util/CloudConfig.ts";
import { buildKubeEnv } from "../../util/kube.ts";

// Where Cilium, and Hubble UI with it, is installed
const NAMESPACE = "kube-system";

// What the Cilium chart calls its Deployment and its Service
export const HUBBLE_UI = "hubble-ui";

// How long to give it to start. It's two small containers and their
// images; two minutes covers a node that has to pull them.
const START_TIMEOUT_SECONDS = 120;

/**
 * Whether this run is stopping it.
 *
 * Starting is what's meant unless the context says otherwise, since
 * that's the one somebody runs this for; stopping is the tidy-up.
 *
 * @param context
 * @returns
 */
function isStopping(context: any): boolean {
  return context?.hubbleUi === "stop";
}

export const HubbleUiCommands: CommandSpec[] = [
  /**
   * Is it installed?
   *
   * A cluster whose Cilium values turn Hubble UI off altogether has no
   * Deployment to scale, and "not found" from kubectl doesn't say why.
   */
  {
    name: "check-hubble-ui-installed",
    purpose: CommandPurpose.Require,
    description: "Check Hubble UI is installed",
    runOn: CommandTarget.ControlPlane,
    scope: CommandScope.Cluster,
    env: buildKubeEnv,
    command: [
      `replicas=$(kubectl get deployment ${HUBBLE_UI} -n ${NAMESPACE} -o jsonpath='{.spec.replicas}' 2>/dev/null) || { echo "Hubble UI isn't installed in this cluster. It comes with Cilium when \\"hubble.ui.enabled\\" is true in its values, which the cilium bundle sets." >&2; exit 1; }`,
      'if [ "${replicas:-0}" -gt 0 ]; then echo "Hubble UI is installed, and running"; else echo "Hubble UI is installed, and stopped"; fi',
    ],
    output: OutputType.Raw,
  },

  /**
   * Start it or stop it.
   */
  {
    name: "scale-hubble-ui",
    description: "Start Hubble UI, or stop it",
    runOn: CommandTarget.ControlPlane,
    scope: CommandScope.Cluster,
    env: buildKubeEnv,
    command: (_config: CloudConfig, context: any) => {
      const replicas = isStopping(context) ? 0 : 1;

      return `kubectl scale deployment ${HUBBLE_UI} -n ${NAMESPACE} --replicas=${replicas} || { echo "Couldn't ${replicas === 0 ? "stop" : "start"} Hubble UI." >&2; exit 1; }`;
    },
    output: OutputType.Raw,
  },

  /**
   * Did it come up?
   *
   * Only asked when starting. Stopped is stopped as soon as the number
   * is none, whether or not the pod has finished going.
   */
  {
    name: "wait-for-hubble-ui",
    purpose: CommandPurpose.Settle,
    description: "Wait for Hubble UI to be ready",
    runOn: CommandTarget.ControlPlane,
    scope: CommandScope.Cluster,
    skipWhen: (_config: CloudConfig, context: any) => isStopping(context),
    env: buildKubeEnv,
    command: [
      `kubectl rollout status deployment/${HUBBLE_UI} -n ${NAMESPACE} --timeout=${START_TIMEOUT_SECONDS}s && exit 0`,
      `echo "Hubble UI didn't become ready in ${START_TIMEOUT_SECONDS}s. See why with: kubectl describe pods -n ${NAMESPACE} -l k8s-app=${HUBBLE_UI}" >&2`,
      "exit 1",
    ],
    output: OutputType.Raw,
  },
];

/**
 * The command that opens a way to it from wherever kubectl is.
 *
 * Its Service is only reachable inside the cluster, on purpose: it
 * shows every connection in the cluster to whoever opens it, and has
 * no sign-in of its own.
 *
 * @param localPort the port to listen on, on the machine running it
 * @returns
 */
export function buildHubbleUiPortForward(localPort: number): string {
  return `kubectl port-forward -n ${NAMESPACE} service/${HUBBLE_UI} ${localPort}:80`;
}
