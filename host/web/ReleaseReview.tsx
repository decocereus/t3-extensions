import { msg, useGT, useMessages } from "gt-react";
import { AlertTriangle, ShieldAlert } from "lucide-react";
import { Button } from "~/components/ui/button";
import { Dialog } from "./Dialog";
import { addedCapabilities, isNewer } from "./state";
import type { Release } from "./types";
import styles from "./host.module.css";

const PERMISSIONS: Record<string, string> = {
  "project.read": msg("Read project files"),
  "project.write": msg("Change project files"),
  "resource.read": msg("Play project media"),
  "resource.upload": msg("Upload files you choose"),
  network: msg("Connect to the network"),
  "process.spawn": msg("Run local programs"),
  "handoff.receive": msg("Receive files from other extensions"),
  "composer.brief": msg("Add text and a frame to your chat draft"),
  storage: msg("Save its settings"),
  "clipboard.write": msg("Copy text after you confirm"),
  "ui.openView": msg("Open extension views"),
  "ui.notify": msg("Show notifications"),
  mcp: msg("Offer tools to agents"),
};
const SENSITIVE = new Set(["project.write", "network", "process.spawn", "mcp"]);

export function Provenance({ release: { provenance } }: { release: Release }) {
  const gt = useGT();
  if (provenance === "builtin") return gt`Built-in`;
  if (provenance === "signed") return gt`Signed`;
  return <span className={styles.warnText}>{gt`Unsigned`}</span>;
}

export function ReleaseDetails({ release, added }: { release: Release; added?: string[] }) {
  const gt = useGT();
  const m = useMessages();
  function describe(permission: string) {
    const [name, target] = permission.split(":");
    if (name === "handoff.send") return gt`Send files to ${{ target }}`;
    if (name === "commands.execute") return gt`Run the command ${{ target }}`;
    return m(PERMISSIONS[permission] ?? permission);
  }
  return (
    <>
      {release.permissions.length > 0 && (
        <div className={styles.detailSection}>
          <span className={styles.detailLabel}>{gt`Permissions`}</span>
          <ul className={styles.permList}>
            {release.permissions.map((permission) => (
              <li key={permission} data-sensitive={SENSITIVE.has(permission)}>
                {describe(permission)}
                {added?.includes(permission) && (
                  <span className={styles.badge} data-tone="warn">
                    {gt({ context: "badge, newly requested permission" })`New`}
                  </span>
                )}
                <code>{permission}</code>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className={styles.detailSection}>
        <span className={styles.detailLabel}>{gt`SHA-256 digest`}</span>
        <code className={styles.digest}>{release.digest}</code>
      </div>
    </>
  );
}

/** Approves one exact version. `current` is the version it replaces, when one is installed. */
export function ReleaseReview({
  release,
  current,
  confirm,
  close,
}: {
  release: Release;
  current?: Release | undefined;
  confirm: () => void;
  close: () => void;
}) {
  const gt = useGT();
  const { name, version, trust } = release;
  const added = addedCapabilities(release, current);
  const rollback = current && isNewer(current.version, version);
  return (
    <Dialog
      label={
        rollback
          ? gt`Roll ${{ name }} back to ${{ version }}?`
          : gt`Enable ${{ name }} ${{ version }}?`
      }
      icon={<ShieldAlert />}
      close={close}
    >
      <small>
        <Provenance release={release} />
        {current && <> · {gt`Replaces ${{ version: current.version }}`}</>}
      </small>
      {trust === "native" && (
        <div className={styles.warningCallout} role="note">
          <AlertTriangle />
          {current && added.native
            ? gt`This version adds native code. It runs with your account's full access, beyond the permissions below.`
            : gt`Native code runs with your account's full access, beyond the permissions below.`}
        </div>
      )}
      {release.contributes.mcp && (
        <small>
          {added.mcp && current
            ? gt`This version adds agent tools. They stay off until you approve them separately.`
            : gt`Agent tools stay off until you approve them separately.`}
        </small>
      )}
      <ReleaseDetails release={release} {...(current && { added: added.permissions })} />
      <div className={styles.dialogActions}>
        <Button size="sm" variant="outline" onClick={close}>
          {gt`Cancel`}
        </Button>
        <Button size="sm" onClick={confirm}>
          {trust === "native"
            ? gt`Approve and enable`
            : gt({ context: "verb, turn on an extension" })`Enable`}
        </Button>
      </div>
    </Dialog>
  );
}
