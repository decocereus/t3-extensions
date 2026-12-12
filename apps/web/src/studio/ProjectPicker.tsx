import { useState } from "react";
import { useGT } from "gt-react";
import { Button } from "../components/ui/button";
import { call, message } from "./api";
import styles from "./studio.module.css";

export type Project = { id: string; name: string; path: string };
export type Library = { libraryId: string; projects: Project[] };
export function ProjectPicker({
  base,
  current,
  select,
  close,
}: {
  base: string;
  current: Project;
  select: (item: Project) => void;
  close: () => void;
}) {
  const gt = useGT();
  const [items, setItems] = useState<Project[]>([current]);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function create() {
    if (!name.trim() || busy) return;
    setBusy(true);
    try {
      select(await call<Project>(base, "projects", { name }));
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  }
  return (
    <dialog
      className={styles["st-settings"]}
      aria-label={gt`Video projects`}
      onCancel={close}
      ref={(el) => {
        if (el && !el.open) {
          el.showModal();
          void call<Library>(base, "projects")
            .then((lib) => setItems(lib.projects))
            .catch((e) => setError(message(e)));
        }
      }}
    >
      <strong>{gt`Video projects`}</strong>
      <form
        className={styles["st-row"]}
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        <input
          type="text"
          aria-label={gt`Project name`}
          maxLength={80}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={gt`New project name`}
        />
        <Button size="sm" type="submit" disabled={busy || !name.trim()}>{gt`Create`}</Button>
      </form>
      {error && <small role="alert">{error}</small>}
      <div className={styles.list}>
        {items.map((item) => (
          <button
            key={item.id}
            aria-pressed={current.id === item.id}
            disabled={busy}
            onClick={() => select(item)}
          >
            <span>{item.name}</span>
            <small>{item.path}</small>
          </button>
        ))}
      </div>
      <small>{gt`This thread remembers its video project. Other threads can open the same cut. Changing projects clears panel undo history.`}</small>
      <Button size="sm" variant="outline" onClick={close}>{gt`Close`}</Button>
    </dialog>
  );
}
