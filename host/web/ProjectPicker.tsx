import { useEffect, useState } from "react";
import { useGT } from "gt-react";
import { FolderOpen } from "lucide-react";
import { Button } from "~/components/ui/button";
import { call, fetchLibrary, message } from "./api";
import { Dialog } from "./Dialog";
import type { Project } from "./types";
import styles from "./host.module.css";

export function ProjectPicker({
  base,
  current,
  select,
  close,
  home = false,
}: {
  base: string;
  current: Project;
  select: (item: Project) => void;
  close: () => void;
  /** Opened from Tools home, where the choice is a default rather than one thread's project. */
  home?: boolean;
}) {
  const gt = useGT();
  const [items, setItems] = useState([current]);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reads the companion's current project list when the dialog opens.
  useEffect(() => {
    let live = true;
    fetchLibrary(base).then(
      ({ projects }) => {
        if (live) setItems(projects);
      },
      (cause: unknown) => {
        if (live) setError(message(cause));
      },
    );
    return () => {
      live = false;
    };
  }, [base]);
  async function create() {
    setBusy(true);
    try {
      select(await call<Project>(base, "projects", { name }));
    } catch (cause) {
      setError(message(cause));
      setBusy(false);
    }
  }
  return (
    <Dialog label={home ? gt`Media projects` : gt`Projects`} icon={<FolderOpen />} close={close}>
      <form
        className={styles["st-row"]}
        onSubmit={(event) => {
          event.preventDefault();
          void create();
        }}
      >
        <input
          type="text"
          aria-label={gt`Project name`}
          maxLength={80}
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder={gt`New project name`}
        />
        <Button size="sm" type="submit" disabled={busy || !name.trim()}>
          {gt({ context: "verb, add a project" })`Create`}
        </Button>
      </form>
      {error && <small role="alert">{error}</small>}
      <div className={styles.list}>
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            aria-pressed={current.id === item.id}
            disabled={busy}
            onClick={() => select(item)}
          >
            <span>{item.name}</span>
            {!home && <small>{item.path}</small>}
          </button>
        ))}
      </div>
      <small>
        {home
          ? gt`This sets the default media project for new tool threads. Existing threads keep their projects.`
          : gt`This thread remembers its project. Switching clears undo history.`}
      </small>
      <Button size="sm" variant="outline" onClick={close}>
        {gt`Close`}
      </Button>
    </Dialog>
  );
}
