import { useState } from "react";
import { mount, type ToolProps } from "@t3/sdk/react";
import "@t3/sdk/theme.css";
import "./style.css";

function NotesPage({ current, storage, notify }: ToolProps) {
  const initial = typeof storage.get("note") === "string" ? String(storage.get("note")) : "";
  const [text, setText] = useState(initial);
  const [saved, setSaved] = useState(initial);
  const [saving, setSaving] = useState(false);

  const dirty = text !== saved;

  async function save() {
    if (!dirty || saving) return;
    setSaving(true);
    try {
      await storage.set("note", text);
      setSaved(text);
    } catch (cause) {
      notify("error", cause instanceof Error ? cause.message : "Could not save note.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <main className="notes-shell">
      <header className="notes-header">
        <div>
          <h1 className="notes-title">{current.name}</h1>
          <p className="notes-meta">Project scratchpad stored locally by T3 Extensions.</p>
        </div>
        <div className="notes-actions">
          <span className="notes-status" role="status">
            {dirty ? "Unsaved changes" : "Saved"}
          </span>
          <button
            type="button"
            className="notes-button"
            disabled={!dirty || saving}
            onClick={() => void save()}
          >
            {saving ? "Saving..." : "Save"}
          </button>
        </div>
      </header>
      <textarea
        className="notes-editor"
        value={text}
        maxLength={12000}
        placeholder="Jot down architecture notes, prompts, or links for this project..."
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
            event.preventDefault();
            void save();
          }
        }}
      />
    </main>
  );
}

void mount(NotesPage);
