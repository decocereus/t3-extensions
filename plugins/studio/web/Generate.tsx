import { Button } from "@t3/sdk/ui";
import styles from "./studio.module.css";
import { useEffect, useState } from "react";
import { Video, X, ImagePlus } from "lucide-react";
import { call, message } from "@t3/sdk";
import { frames, models, isGenerating, type Snapshot } from "../shared/model";

export function ModelPicker({ id, onChange }: { id: string; onChange: (id: string) => void }) {
  return (
    <label>
      Model
      <select value={id} onChange={(e) => onChange(e.target.value)}>
        {models.map((m) => (
          <option key={m.id} value={m.id}>
            {m.name}
          </option>
        ))}
      </select>
    </label>
  );
}

export function Generate({
  url,
  model,
  job,
  ratio,
  onModel,
  refresh,
}: {
  url: string;
  model: string;
  job: Snapshot["job"];
  ratio: string;
  onModel: (id: string) => void;
  refresh: () => Promise<void>;
}) {
  const m = models.find((item) => item.id === model) ?? models[0]!;
  const [prompt, setPrompt] = useState("");
  const [duration, setDuration] = useState(6);
  const [resolution, setResolution] = useState("720p");
  const [shape, setShape] = useState(ratio);
  const [images, setImages] = useState<File[]>([]);
  const [quote, setQuote] = useState<{ key: string; usd: number; expires: number }>();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const pending = isGenerating(job);
  // Expire the displayed price at the same deadline as the companion.
  useEffect(() => {
    if (!quote) return;
    const timer = setTimeout(() => setQuote(undefined), Math.max(0, quote.expires - Date.now()));
    return () => clearTimeout(timer);
  }, [quote]);
  async function perform(action: "quote" | "generate") {
    setError("");
    setBusy(action === "quote" ? "Checking price…" : "Submitting to Sume…");
    try {
      if (action === "quote") {
        const [start, end] = await Promise.all(
          images.map(async (file) => (await call<{ key: string }>(url, "frame", file)).key),
        );
        setQuote(
          await call(url, "quote", {
            model: m.id,
            prompt,
            duration,
            resolution,
            ratio: shape,
            start,
            end,
          }),
        );
      } else {
        setQuote(undefined);
        await call(url, action, { key: quote?.key });
        await refresh();
      }
    } catch (e) {
      setError(message(e));
      if (action === "generate") void refresh();
    } finally {
      setBusy("");
    }
  }
  return (
    <fieldset
      className={styles["st-form"]}
      disabled={!!busy || pending || job?.status === "interrupted"}
      onChange={() => setQuote(undefined)}
    >
      <ModelPicker
        id={m.id}
        onChange={(id) => {
          onModel(id);
          setDuration(6);
          setResolution("720p");
          setImages([]);
        }}
      />
      <textarea
        aria-label="Shot description"
        rows={4}
        placeholder="Describe the shot, camera movement and sound…"
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
      />
      {m.images > 0 && (
        <div className={styles["st-frames"]}>
          {["Start", "End"].slice(0, Math.min(m.images, images.length + 1)).map((label, i) => (
            <label key={label}>
              {images[i] ? (
                <button
                  type="button"
                  onClick={() => {
                    setImages(images.slice(0, i));
                    setQuote(undefined);
                  }}
                >
                  <span>{images[i].name}</span>
                  <X />
                </button>
              ) : (
                <>
                  <ImagePlus />
                  {label} frame
                  <input
                    type="file"
                    hidden
                    accept="image/png,image/jpeg,image/webp"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file) setImages([...images, file]);
                    }}
                  />
                </>
              )}
            </label>
          ))}
        </div>
      )}
      <div className={styles["st-row"]}>
        <label>
          Length
          <select value={duration} onChange={(e) => setDuration(+e.target.value)}>
            {Array.from({ length: m.max - m.min + 1 }, (_, i) => m.min + i)
              .filter((v) => m.images || v % 2 === 0)
              .map((v) => (
                <option key={v} value={v}>
                  {v}s
                </option>
              ))}
          </select>
        </label>
        <label>
          Size
          <select value={resolution} onChange={(e) => setResolution(e.target.value)}>
            {m.sizes.map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </label>
      </div>
      {!images.length && (
        <label>
          Aspect ratio
          <select value={shape} onChange={(e) => setShape(e.target.value)}>
            {Object.keys(frames).map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </label>
      )}
      <div className={styles.purchase}>
        <small>
          {quote
            ? "Quote expires at " + new Date(quote.expires).toLocaleTimeString()
            : images.length
              ? "Sume receives your prompt and reference images when you check the price. The start frame sets the shape."
              : "Check the price with Sume before spending credits."}
        </small>
        <Button
          size="sm"
          disabled={!prompt.trim()}
          onClick={() => void perform(quote ? "generate" : "quote")}
        >
          <Video />
          {busy || (pending ? "Generating…" : quote ? "Generate · $" + quote.usd : "Check price")}
        </Button>
        {error && <small role="alert">{error}</small>}
      </div>
    </fieldset>
  );
}
