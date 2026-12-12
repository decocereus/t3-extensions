import { useState } from "react";
import { useGT } from "gt-react";
import { Button } from "../components/ui/button";
import styles from "./studio.module.css";
import type { OutputSettings } from "./model";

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
  const gt = useGT();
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
      aria-label={gt`Export video`}
      onCancel={close}
    >
      <strong>{gt`Export video`}</strong>
      <label>
        {gt`File name`}
        <input
          type="text"
          maxLength={60}
          value={settings.name}
          onChange={(e) => update({ ...settings, name: e.target.value })}
        />
      </label>
      <div className={styles["st-row"]}>
        <label>
          {gt`Resolution`}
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
          {gt`Frame rate`}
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
        {gt`Quality`}
        <select
          value={settings.quality}
          onChange={(e) =>
            update({ ...settings, quality: e.target.value as OutputSettings["quality"] })
          }
        >
          <option value="high">{gt`High quality`}</option>
          <option value="balanced">{gt`Balanced`}</option>
          <option value="small">{gt`Smaller file`}</option>
        </select>
      </label>
      <label className={styles["st-row"]}>
        {gt`Include audio`}
        <input
          type="checkbox"
          checked={settings.sound}
          onChange={(e) => update({ ...settings, sound: e.target.checked })}
        />
      </label>
      <small>
        {gt`MP4 · H.264`} · {ratio} {settings.sound ? gt`· AAC` : ""}
      </small>
      <small>{folder + "/exports"}</small>
      <div className={styles["st-row"]}>
        <Button size="sm" variant="outline" onClick={close}>{gt`Cancel`}</Button>
        <Button
          size="sm"
          disabled={!settings.name.trim() || /[\\/]/.test(settings.name)}
          onClick={() => submit(settings)}
        >{gt`Export MP4`}</Button>
      </div>
    </dialog>
  );
}
