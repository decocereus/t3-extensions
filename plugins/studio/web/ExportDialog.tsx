import { useState } from "react";
import { Button } from "@t3/sdk/ui";
import styles from "./studio.module.css";
import type { OutputSettings } from "../shared/model";

export function ExportDialog({
  title,
  folder,
  ratio,
  close,
  submit,
}: {
  title: string;
  folder: string;
  ratio: string;
  close: () => void;
  submit: (value: OutputSettings) => void;
}) {
  const [settings, update] = useState<OutputSettings>({
    name: title.replace(/[\\/]/g, "-").slice(0, 60),
    size: 1080,
    fps: "30",
    quality: "high",
    sound: true,
  });
  return (
    <dialog
      ref={(el) => {
        if (el && !el.open) el.showModal();
      }}
      className={styles["st-settings"]}
      aria-label="Export video"
      onCancel={close}
    >
      <strong>Export video</strong>
      <label>
        File name
        <input
          type="text"
          maxLength={60}
          value={settings.name}
          onChange={(e) => update({ ...settings, name: e.target.value })}
        />
      </label>
      <div className={styles["st-row"]}>
        <label>
          Resolution
          <select
            value={settings.size}
            onChange={(e) =>
              update({ ...settings, size: +e.target.value as OutputSettings["size"] })
            }
          >
            <option value="720">720p</option>
            <option value="1080">1080p</option>
          </select>
        </label>
        <label>
          Frame rate
          <select
            value={settings.fps}
            onChange={(e) => update({ ...settings, fps: e.target.value as OutputSettings["fps"] })}
          >
            <option value="24000/1001">23.976</option>
            {["24", "25", "30", "60"].map((x) => (
              <option key={x}>{x}</option>
            ))}
          </select>
        </label>
      </div>
      <label>
        Quality
        <select
          value={settings.quality}
          onChange={(e) =>
            update({ ...settings, quality: e.target.value as OutputSettings["quality"] })
          }
        >
          <option value="high">High quality</option>
          <option value="balanced">Balanced</option>
          <option value="small">Smaller file</option>
        </select>
      </label>
      <label className={styles["st-row"]}>
        Include audio
        <input
          type="checkbox"
          checked={settings.sound}
          onChange={(e) => update({ ...settings, sound: e.target.checked })}
        />
      </label>
      <small>
        MP4 · H.264 · {ratio} {settings.sound ? "· AAC" : ""}
      </small>
      <small>{folder + "/exports"}</small>
      <div className={styles["st-row"]}>
        <Button size="sm" variant="outline" onClick={close}>
          Cancel
        </Button>
        <Button
          size="sm"
          disabled={!settings.name.trim() || /[\\/]/.test(settings.name)}
          onClick={() => submit(settings)}
        >
          Export MP4
        </Button>
      </div>
    </dialog>
  );
}
