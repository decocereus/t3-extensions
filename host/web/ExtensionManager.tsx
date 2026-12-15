import { useEffect, useState, type ReactNode } from "react";
import { part, plural, useGT } from "gt-react";
import {
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  FolderPlus,
  LoaderCircle,
  RotateCw,
  X,
} from "lucide-react";
import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import {
  enableExtension,
  fetchCatalog,
  installExtension,
  interruptExtension,
  isApiError,
  message,
  setMcpApproval,
  type Interruption,
} from "./api";
import { Dialog } from "./Dialog";
import { Provenance, ReleaseDetails, ReleaseReview } from "./ReleaseReview";
import { findCatalogUpdate, findReview, inferInstallSource, isNewer, matchesSearch } from "./state";
import type { CatalogEntry, ExtensionSummary, InstallRequest, Trust } from "./types";
import styles from "./host.module.css";

type Target = { id: string; digest: string };
type RowError = { text: string; drain?: Interruption | undefined };
type Catalog = { entries: CatalogEntry[]; error: string };

const readCatalog = (base: string): Promise<Catalog> =>
  fetchCatalog(base).then(
    ({ extensions }) => ({ entries: extensions, error: "" }),
    (cause: unknown) => ({ entries: [], error: message(cause) }),
  );
/** The companion checks the feed itself. This only refreshes a manager that stays open. */
const CATALOG_MS = 30 * 60_000;
const without = <T,>(record: Record<string, T>, id: string) =>
  Object.fromEntries(Object.entries(record).filter(([key]) => key !== id));

function TrustBadge({ trust }: { trust: Trust }) {
  const gt = useGT();
  return (
    <span className={styles.badge}>
      {trust === "native" ? gt`Native` : gt({ context: "sandboxed web extension" })`Web`}
    </span>
  );
}

function Busy() {
  const gt = useGT();
  return (
    <span className={styles.busyInline} role="status" aria-label={gt`Working…`}>
      <LoaderCircle className="motion-safe:animate-spin" />
    </span>
  );
}

export function ExtensionManager({
  base,
  extensions,
  refresh,
  openView,
}: {
  base: string;
  extensions: ExtensionSummary[];
  refresh: () => Promise<ExtensionSummary[]>;
  /** Accepts an extension or view ID, and the list to find it in when that just changed. */
  openView: (target: string, extensions?: ExtensionSummary[]) => boolean;
}) {
  const gt = useGT();
  const [tab, setTab] = useState<"installed" | "catalog">("installed");
  const [query, setQuery] = useState("");
  const [catalog, setCatalog] = useState<Catalog>();
  const [installing, setInstalling] = useState(false);
  const [expanded, setExpanded] = useState("");
  const [busy, setBusy] = useState<Record<string, true>>({});
  const [errors, setErrors] = useState<Record<string, RowError>>({});
  const [reviewing, setReviewing] = useState<Target>();
  const review = reviewing && findReview(extensions, reviewing);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reads the companion's catalog, so installed extensions can offer updates.
  useEffect(() => {
    let live = true;
    const load = () =>
      void readCatalog(base).then((next) => {
        // Keep the last list when a later refresh fails.
        if (live) setCatalog((current) => (current && next.error ? current : next));
      });
    load();
    const timer = window.setInterval(load, CATALOG_MS);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [base]);

  async function change(id: string, run: () => Promise<unknown>, action?: Interruption) {
    if (busy[id]) return;
    setBusy((all) => ({ ...all, [id]: true }));
    setErrors((all) => without(all, id));
    try {
      await run();
    } catch (cause) {
      const drain = isApiError(cause) && cause.code === "EXTENSION_BUSY" ? action : undefined;
      setErrors((all) => ({ ...all, [id]: { text: message(cause), drain } }));
    }
    await refresh().catch(() => {});
    setBusy((all) => without(all, id));
  }
  const interrupt = (id: string, action: Interruption, drain = false) =>
    change(id, () => interruptExtension(base, id, action, drain), action);

  function enable({ id, digest }: Target, allowNative: boolean) {
    const first = extensions.every((item) => !item.enabled);
    setReviewing(undefined);
    void change(id, async () => {
      await enableExtension(base, id, { digest, allowNative });
      // Nothing else is open, so go straight to the tool the user just turned on.
      if (first) openView(id, await refresh());
    });
  }

  // Every install ends in the same review, whether it is new, an update or a rollback.
  async function install(request: InstallRequest) {
    const { id, name, version, digest } = await installExtension(base, request);
    const list = await refresh();
    setTab("installed");
    setExpanded(id);
    if (findReview(list, { id, digest })) setReviewing({ id, digest });
    else
      toastManager.add({
        type: "info",
        title: gt`${{ name }} ${{ version }} is already enabled`,
      });
  }
  const installEntry = ({ id, version }: CatalogEntry) =>
    void change(id, () => install({ source: "catalog", id, version }));

  const shown = extensions
    .filter(({ id, name, aliases }) => matchesSearch(query, [name, id, ...aliases]))
    .sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name));
  const entries = (catalog?.entries ?? []).filter(({ id, name }) =>
    matchesSearch(query, [name, id]),
  );

  function rowAlert(id: string, fallback?: string) {
    const error = errors[id];
    const text = error?.text ?? fallback;
    if (!text) return null;
    const drain = error?.drain;
    return (
      <div className={styles.rowAlert} role="alert">
        <span>{text}</span>
        {drain && !busy[id] && (
          <Button size="sm" variant="outline" onClick={() => void interrupt(id, drain, true)}>
            {gt`Wait and retry`}
          </Button>
        )}
        {error && (
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={gt`Dismiss`}
            onClick={() => setErrors((all) => without(all, id))}
          >
            <X />
          </Button>
        )}
      </div>
    );
  }

  return (
    <div className={styles.manager}>
      <div className={styles.managerHeader}>
        <div className={styles.segmented}>
          <button
            type="button"
            aria-pressed={tab === "installed"}
            onClick={() => setTab("installed")}
          >
            {gt`Installed`}
          </button>
          <button type="button" aria-pressed={tab === "catalog"} onClick={() => setTab("catalog")}>
            {gt`Catalog`}
          </button>
        </div>
        <input
          type="search"
          className={styles.search}
          aria-label={gt`Search extensions`}
          placeholder={gt`Search extensions`}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <Button size="sm" variant="outline" onClick={() => setInstalling(true)}>
          <FolderPlus />
          {gt`Install local`}
        </Button>
      </div>

      <div className={styles.managerBody}>
        {tab === "installed" &&
          shown.map((item) => (
            <ExtensionRow
              key={item.id}
              item={item}
              expanded={expanded === item.id}
              busy={Boolean(busy[item.id])}
              update={findCatalogUpdate(item, catalog?.entries ?? [])}
              toggle={() => setExpanded(expanded === item.id ? "" : item.id)}
              open={() => openView(item.id)}
              enable={() => {
                if (item.trust === "native" && !item.nativeApproved) setReviewing(item);
                else enable(item, false);
              }}
              review={(digest) => setReviewing({ id: item.id, digest })}
              install={installEntry}
              installLocal={() => setInstalling(true)}
              interrupt={(action) => void interrupt(item.id, action)}
              approveTools={(approved) =>
                void change(item.id, () =>
                  setMcpApproval(base, item.id, { approved, digest: item.digest }),
                )
              }
            >
              {rowAlert(item.id, item.error)}
            </ExtensionRow>
          ))}
        {tab === "installed" && !shown.length && (
          <div className={styles.managerEmpty}>
            {query ? gt`No matching extensions` : gt`No extensions installed`}
          </div>
        )}

        {tab === "catalog" &&
          entries.map((entry) => {
            const installed = extensions.find((item) => item.id === entry.id);
            const ready =
              installed?.candidate?.version === entry.version ? installed.candidate : undefined;
            return (
              <article key={entry.id + entry.version} className={styles.extRow}>
                <div className={styles.extMain}>
                  <div className={styles.extIdentity}>
                    <strong>{entry.name}</strong>
                    <code>{entry.version}</code>
                    <TrustBadge trust={entry.trust} />
                  </div>
                  <div className={styles.extActions}>
                    {busy[entry.id] ? (
                      <Busy />
                    ) : installed?.version === entry.version ? (
                      <span className={styles.badge}>{gt`Installed`}</span>
                    ) : entry.supported === false ? (
                      <span className={styles.badge}>{gt`Needs a Tools update`}</span>
                    ) : (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          ready
                            ? setReviewing({ id: entry.id, digest: ready.digest })
                            : installEntry(entry)
                        }
                      >
                        {ready
                          ? gt`Review`
                          : !installed
                            ? gt({ context: "verb, add an extension" })`Install`
                            : isNewer(entry.version, installed.version)
                              ? gt({ context: "verb, install a newer version" })`Update`
                              : gt`Roll back`}
                      </Button>
                    )}
                  </div>
                </div>
                {rowAlert(entry.id)}
              </article>
            );
          })}
        {tab === "catalog" && !entries.length && (
          <div className={styles.managerEmpty} role="status">
            {!catalog
              ? gt`Loading…`
              : catalog.error || (query ? gt`No matching extensions` : gt`The catalog is empty`)}
            {catalog?.error && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setCatalog(undefined);
                  void readCatalog(base).then(setCatalog);
                }}
              >
                {gt`Retry`}
              </Button>
            )}
          </div>
        )}
      </div>

      {installing && <InstallDialog install={install} close={() => setInstalling(false)} />}
      {review && (
        <ReleaseReview
          release={review.release}
          current={review.current}
          confirm={() =>
            enable(
              { id: review.extension.id, digest: review.release.digest },
              review.release.trust === "native",
            )
          }
          close={() => setReviewing(undefined)}
        />
      )}
    </div>
  );
}

function ExtensionRow({
  item,
  expanded,
  busy,
  update,
  toggle,
  open,
  enable,
  review,
  install,
  installLocal,
  interrupt,
  approveTools,
  children,
}: {
  item: ExtensionSummary;
  expanded: boolean;
  busy: boolean;
  update: CatalogEntry | undefined;
  toggle: () => void;
  open: () => void;
  enable: () => void;
  review: (digest: string) => void;
  install: (entry: CatalogEntry) => void;
  installLocal: () => void;
  interrupt: (action: Interruption) => void;
  approveTools: (approved: boolean) => void;
  children: ReactNode;
}) {
  const gt = useGT();
  const [confirming, setConfirming] = useState<"tools" | "uninstall">();
  const { name, version, candidate, enabled, status, contributes, pendingJobs } = item;
  // A built-in stays, but an installed version waiting behind it can go.
  const removable = item.source === "installed" ? item : candidate;
  return (
    <article className={styles.extRow} data-status={status}>
      <div className={styles.extMain}>
        <button
          type="button"
          className={styles.extIdentity}
          aria-expanded={expanded}
          onClick={toggle}
        >
          {expanded ? <ChevronDown /> : <ChevronRight />}
          <strong>{name}</strong>
          <code>{version}</code>
          <TrustBadge trust={item.trust} />
          {status === "failed" && (
            <span className={styles.badge} data-tone="warn">
              {gt({ context: "extension state" })`Failed`}
            </span>
          )}
          {status === "draining" && <span className={styles.badge}>{gt`Finishing work`}</span>}
          {pendingJobs > 0 && (
            <span className={styles.badge}>
              {gt`${plural({ count: pendingJobs }, { one: part`${{ count: pendingJobs }} job`, other: part`${{ count: pendingJobs }} jobs` })}`}
            </span>
          )}
        </button>
        <div className={styles.extActions}>
          {busy ? (
            <Busy />
          ) : (
            <>
              {update && (
                <Button size="sm" variant="outline" onClick={() => install(update)}>
                  {gt`Update to ${{ version: update.version }}`}
                </Button>
              )}
              {enabled ? (
                <>
                  {contributes.views?.length ? (
                    <Button size="sm" variant="ghost" onClick={open}>
                      {gt({ context: "verb, show a tool" })`Open`}
                      <ArrowUpRight />
                    </Button>
                  ) : null}
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={gt`Reload ${{ name }}`}
                    onClick={() => interrupt("reload")}
                  >
                    <RotateCw />
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => interrupt("disable")}>
                    {gt({ context: "verb, turn off an extension" })`Disable`}
                  </Button>
                </>
              ) : (
                <Button size="sm" onClick={enable}>
                  {gt({ context: "verb, turn on an extension" })`Enable`}
                </Button>
              )}
            </>
          )}
        </div>
      </div>

      {candidate && (
        <div className={styles.candidate}>
          <span>
            {isNewer(version, candidate.version)
              ? gt`Rollback to ${{ version: candidate.version }} is ready`
              : gt`Version ${{ version: candidate.version }} is ready`}
            {" · "}
            <Provenance release={candidate} />
          </span>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => review(candidate.digest)}
          >
            {gt`Review`}
          </Button>
        </div>
      )}
      {children}

      {expanded && (
        <div className={styles.extDetails}>
          <small>
            <code>{item.id}</code> · <Provenance release={item} />
          </small>
          <ReleaseDetails release={item} />
          {contributes.mcp && (
            <div className={styles.detailRow}>
              <span>
                {item.mcpApproved ? gt`Agents can use its tools` : gt`Agent tools are off`}
              </span>
              <Button
                size="sm"
                variant="outline"
                disabled={busy || (!enabled && !item.mcpApproved)}
                onClick={() => (item.mcpApproved ? approveTools(false) : setConfirming("tools"))}
              >
                {item.mcpApproved ? gt`Revoke` : gt`Approve tools`}
              </Button>
            </div>
          )}
          <div className={styles.detailRow}>
            <Button size="sm" variant="ghost" disabled={busy} onClick={installLocal}>
              {gt`Roll back`}
            </Button>
            {removable && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => setConfirming("uninstall")}
              >
                {gt({ context: "verb, remove an extension" })`Uninstall`}
              </Button>
            )}
          </div>
        </div>
      )}
      {confirming && (
        <Dialog
          label={
            confirming === "tools"
              ? gt`Let agents use ${{ name }}?`
              : gt`Uninstall ${{ name }} ${{ version: removable?.version ?? version }}?`
          }
          close={() => setConfirming(undefined)}
        >
          <small>
            {confirming === "tools"
              ? gt`Agents can call its tools until you revoke access or the extension changes.`
              : gt`Your project files stay in place.`}
          </small>
          <div className={styles.dialogActions}>
            <Button size="sm" variant="outline" onClick={() => setConfirming(undefined)}>
              {gt`Cancel`}
            </Button>
            <Button
              size="sm"
              onClick={() => {
                setConfirming(undefined);
                if (confirming === "tools") approveTools(true);
                else interrupt("uninstall");
              }}
            >
              {confirming === "tools"
                ? gt`Approve tools`
                : gt({ context: "verb, remove an extension" })`Uninstall`}
            </Button>
          </div>
        </Dialog>
      )}
    </article>
  );
}

function InstallDialog({
  install,
  close,
}: {
  install: (request: InstallRequest) => Promise<void>;
  close: () => void;
}) {
  const gt = useGT();
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit() {
    setBusy(true);
    setError("");
    try {
      await install({ source: inferInstallSource(path), path: path.trim() });
      close();
    } catch (cause) {
      setError(message(cause));
      setBusy(false);
    }
  }
  return (
    <Dialog
      label={gt`Install local extension`}
      icon={<FolderPlus />}
      close={close}
      closeLabel={gt`Close install dialog`}
    >
      <form
        className={styles["st-row"]}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <input
          type="text"
          aria-label={gt`Path to a .t3ext package or extension folder`}
          placeholder="/path/to/extension.t3ext"
          value={path}
          disabled={busy}
          onChange={(event) => setPath(event.target.value)}
        />
        <Button size="sm" type="submit" disabled={busy || !path.trim()}>
          {gt({ context: "verb, add an extension" })`Install`}
        </Button>
      </form>
      {error && <small role="alert">{error}</small>}
      <small>{gt`You review every version before it runs. To roll back, choose an older package.`}</small>
    </Dialog>
  );
}
