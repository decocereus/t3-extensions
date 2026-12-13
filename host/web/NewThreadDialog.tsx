import { useId, useState } from "react";
import { useGT } from "gt-react";
import { LoaderCircle, MessageSquarePlus } from "lucide-react";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { call, message } from "./api";
import { Dialog } from "./Dialog";
import {
  findBlocker,
  startThread,
  suggestTitle,
  type Blocker,
  type Companion,
  type NewThread,
  type Target,
} from "./home";
import type { Project } from "./types";
import host from "./host.module.css";
import styles from "./home.module.css";

export function NewThreadDialog({
  target,
  companion,
  read,
  projects,
  defaultProjectKey,
  onCreate,
  close,
}: {
  target: Target;
  /** The latest poll. The target stays fixed while this changes. */
  companion: Companion;
  read: () => Promise<Companion>;
  projects: { key: string; name: string }[];
  defaultProjectKey: string;
  onCreate: (input: NewThread) => Promise<void>;
  close: () => void;
}) {
  const gt = useGT();
  const id = useId();
  const { libraryId, tool, project } = target;
  // Undefined until the user edits the title, so the suggestion follows the media project.
  const [typed, setTyped] = useState<string>();
  const [chosenKey, setChosenKey] = useState(defaultProjectKey);
  const [media, setMedia] = useState<"current" | "new">("current");
  const [name, setName] = useState("");
  const [created, setCreated] = useState<Project>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const fresh = media === "new";
  const title = typed ?? suggestTitle(tool.view.title, (fresh && name.trim()) || project.name);
  // An unknown key shows the placeholder instead of silently choosing another project.
  const projectKey = projects.some((item) => item.key === chosenKey) ? chosenKey : "";
  const blocker = findBlocker(companion, {
    libraryId,
    viewId: tool.view.id,
    ...(!fresh && { projectId: project.id }),
  });
  const ready = !blocker && projectKey && title.trim() && (!fresh || name.trim());

  async function submit() {
    if (!ready || busy) return;
    setBusy(true);
    setError("");
    try {
      const blocked = await startThread(
        { target, projectKey, title, newProject: fresh ? { name, created } : undefined },
        {
          read,
          createProject: (base, next) => call<Project>(base, "projects", { name: next }),
          onProject: setCreated,
          onCreate,
        },
      );
      // `read` also updated `companion`, so the reason is already on screen.
      if (blocked) setBusy(false);
      else close();
    } catch (cause) {
      setError(message(cause));
      setBusy(false);
    }
  }

  function explain(reason: Blocker) {
    if (reason === "library-changed")
      return gt`The companion opened another library. Cancel and start again.`;
    if (reason === "tool-off")
      return gt`${{ tool: tool.view.title }} is off. Enable it in Extensions to continue.`;
    if (reason === "project-missing")
      return gt`${{ project: project.name }} is no longer in the library. Create a new media project.`;
    return gt`Waiting for the local companion. Your entries stay here.`;
  }

  return (
    <Dialog
      label={gt`New ${{ tool: tool.view.title }} thread`}
      icon={<MessageSquarePlus />}
      close={() => {
        if (!busy) close();
      }}
      closeLabel={gt`Close new thread dialog`}
      className={styles.threadDialog}
    >
      <form
        className={styles.form}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className={styles.field}>
          <Label htmlFor={id + "title"}>{gt`Title`}</Label>
          <Input
            id={id + "title"}
            maxLength={120}
            value={title}
            disabled={busy}
            onChange={(event) => setTyped(event.target.value)}
          />
        </div>
        <div className={styles.field}>
          <Label htmlFor={id + "project"}>{gt`T3 Code project`}</Label>
          <select
            id={id + "project"}
            className={styles.select}
            aria-describedby={id + "projectHint"}
            value={projectKey}
            disabled={busy || !projects.length}
            onChange={(event) => setChosenKey(event.target.value)}
          >
            {!projectKey && (
              <option value="" disabled>
                {projects.length ? gt`Choose a project` : gt`Add a project to T3 Code first`}
              </option>
            )}
            {projects.map((item) => (
              <option key={item.key} value={item.key}>
                {item.name}
              </option>
            ))}
          </select>
          <small id={id + "projectHint"}>{gt`Holds the conversation.`}</small>
        </div>
        <fieldset className={styles.field} disabled={busy}>
          <legend>{gt`Media project`}</legend>
          <label className={styles.choice}>
            <input
              type="radio"
              name={id + "media"}
              checked={!fresh}
              onChange={() => setMedia("current")}
            />
            <span>
              <strong>{project.name}</strong>
              <small>{gt`Shares its files and timeline with other threads.`}</small>
            </span>
          </label>
          <label className={styles.choice}>
            <input
              type="radio"
              name={id + "media"}
              checked={fresh}
              onChange={() => setMedia("new")}
            />
            <span>
              <strong>{gt`New media project`}</strong>
              <small>{gt`Starts empty. Existing cuts stay as they are.`}</small>
            </span>
          </label>
          {fresh && (
            <Input
              aria-label={gt`Media project name`}
              placeholder={gt`Media project name`}
              maxLength={80}
              required
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          )}
        </fieldset>
        {blocker && (
          <small role={blocker === "unavailable" ? "status" : "alert"}>{explain(blocker)}</small>
        )}
        {error && !blocker && (
          <small role="alert">
            {error}
            {fresh && created && created.name === name.trim() && (
              <> {gt`The media project is ready. Try again to use it.`}</>
            )}
          </small>
        )}
        <div className={host.dialogActions}>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={close}>
            {gt`Cancel`}
          </Button>
          <Button type="submit" size="sm" disabled={busy || !ready}>
            {busy && <LoaderCircle className="motion-safe:animate-spin" />}
            {gt`Create thread`}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
