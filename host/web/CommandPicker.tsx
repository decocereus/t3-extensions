import { useState, type KeyboardEvent, type ReactNode } from "react";
import { useGT } from "gt-react";
import { Blocks, FolderOpen, LoaderCircle, Terminal } from "lucide-react";
import { toastManager } from "~/components/ui/toast";
import { executeCommand, message } from "./api";
import { Dialog } from "./Dialog";
import { matchesSearch } from "./state";
import type { Project, ResolvedCommand } from "./types";
import styles from "./host.module.css";

type Item = {
  id: string;
  title: string;
  detail: string;
  icon: ReactNode;
  run: () => void | Promise<void>;
};

export function CommandPicker({
  base,
  project,
  commands,
  openView,
  openManager,
  openProjects,
  close,
}: {
  base: string;
  project: Project;
  commands: ResolvedCommand[];
  openView: (viewId: string) => boolean;
  openManager: () => void;
  openProjects: () => void;
  close: () => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const [running, setRunning] = useState("");
  const [error, setError] = useState("");

  const items: Item[] = [
    ...commands.map(({ extension, command: { id, title, view } }) => ({
      id,
      title,
      detail: extension.name,
      icon: <Terminal />,
      run: async () => {
        // The host opens a command's view itself. Other commands run in the extension's worker.
        if (view) {
          openView(view);
          return;
        }
        await executeCommand(base, { command: id, projectId: project.id });
        toastManager.add({ type: "success", title: gt`${{ command: title }} finished` });
      },
    })),
    {
      id: "host.extensions",
      title: gt`Manage extensions`,
      detail: "",
      icon: <Blocks />,
      run: openManager,
    },
    {
      id: "host.projects",
      title: gt`Switch project`,
      detail: project.name,
      icon: <FolderOpen />,
      run: openProjects,
    },
  ].filter((item) => matchesSearch(query, [item.title, item.detail, item.id]));
  const current = Math.min(selected, items.length - 1);

  async function run(item: Item | undefined) {
    if (!item || running) return;
    setRunning(item.id);
    setError("");
    try {
      await item.run();
      close();
    } catch (cause) {
      setError(message(cause));
      setRunning("");
    }
  }

  function navigate(event: KeyboardEvent) {
    const last = items.length - 1;
    const target = {
      ArrowDown: current === last ? 0 : current + 1,
      ArrowUp: current <= 0 ? last : current - 1,
      Home: 0,
      End: last,
    }[event.key];
    if (event.key === "Enter") void run(items[current]);
    else if (target === undefined) return;
    else setSelected(target);
    event.preventDefault();
  }

  return (
    <Dialog
      label={gt`Commands`}
      icon={<Terminal />}
      close={close}
      closeLabel={gt`Close commands`}
      className={styles.commandDialog}
    >
      <div className={styles["st-row"]}>
        <input
          type="search"
          role="combobox"
          aria-expanded="true"
          aria-controls="extension-commands"
          aria-activedescendant={items[current] && "command:" + items[current].id}
          aria-label={gt`Search commands`}
          placeholder={gt`Search commands`}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setSelected(0);
          }}
          onKeyDown={navigate}
        />
      </div>
      {error && <small role="alert">{error}</small>}
      <div id="extension-commands" className={styles.list} role="listbox" aria-label={gt`Commands`}>
        {items.map((item, index) => (
          <button
            key={item.id}
            id={"command:" + item.id}
            type="button"
            role="option"
            tabIndex={-1}
            aria-selected={index === current}
            disabled={Boolean(running)}
            onMouseEnter={() => setSelected(index)}
            onClick={() => void run(item)}
          >
            <span className={styles.commandItemTitle}>
              {running === item.id ? (
                <LoaderCircle className="motion-safe:animate-spin" />
              ) : (
                item.icon
              )}
              {item.title}
            </span>
            {item.detail && <small>{item.detail}</small>}
          </button>
        ))}
        {!items.length && <small>{gt`No matching commands`}</small>}
      </div>
    </Dialog>
  );
}
