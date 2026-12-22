import { validateNamespace } from "../../../registry/validate.mjs";
import { installArgument } from "./install.mjs";

const form = document.querySelector<HTMLFormElement>("#namespace-form")!;
const existing = new Set<string>(JSON.parse(form.dataset.namespaces!));
const value = (name: string) => (form.elements.namedItem(name) as HTMLInputElement).value.trim();
const username = () => value("github").replace(/^@/, "").toLowerCase();
const items = () => value("items").split(",").map((item) => item.trim().toLowerCase()).filter(Boolean);
const error = form.querySelector<HTMLElement>("#error")!;
const handoff = form.querySelector<HTMLElement>("#handoff")!;
const download = form.querySelector<HTMLAnchorElement>("#download")!;
const review = form.querySelector<HTMLButtonElement>("#review")!;
const editor = form.querySelector<HTMLAnchorElement>("#open-github")!;
const copy = handoff.querySelector<HTMLButtonElement>("[data-copy]")!;
const preview = form.querySelector<HTMLElement>(".command code")!;
const previewCopy = form.querySelector<HTMLButtonElement>(".command [data-copy]")!;
const placeholder = preview.textContent;

function refresh() {
  if (download.href) URL.revokeObjectURL(download.href);
  download.removeAttribute("href");
  editor.removeAttribute("href");
  handoff.hidden = true;
  review.hidden = false;
  error.textContent = "";
  delete copy.dataset.copied;
  delete previewCopy.dataset.copied;

  const targets = items().map((name) => installArgument(`@${username()}/${name}`));
  const commands = targets.length <= 32 && targets.every(Boolean)
    ? targets.map((target) => `npx t3extensions install ${target}`).join("\n")
    : "";
  preview.textContent = commands || placeholder;
  previewCopy.dataset.copy = commands;
  previewCopy.disabled = !commands;
}

form.addEventListener("input", refresh);
form.addEventListener("submit", (event) => {
  event.preventDefault();
  refresh();
  const owner = username();
  const namespace = `@${owner}`;
  const homepage = value("homepage");
  const entry = {
    $schema: "https://t3extensions.com/schema/namespace.json",
    namespace,
    url: value("url"),
    ...(homepage ? { homepage } : {}),
    items: items(),
  };
  const filename = `${owner}.json`;
  try {
    validateNamespace(entry, filename);
  } catch (cause) {
    error.textContent = cause instanceof Error ? cause.message.slice(filename.length + 2) : "Review the namespace fields.";
    return;
  }

  const json = JSON.stringify(entry, null, 2) + "\n";
  handoff.querySelector("#namespace-json")!.textContent = json;
  copy.dataset.copy = json;
  copy.disabled = false;
  download.download = filename;
  download.href = URL.createObjectURL(new Blob([json], { type: "application/json" }));

  const path = `registry/namespaces/${filename}`;
  const repo = "https://github.com/decocereus/t3-extensions";
  const update = existing.has(namespace);
  handoff.querySelector("#destination")!.textContent = update
    ? `Update ${path}. Check that the JSON keeps your existing names.`
    : `Create ${path}.`;
  editor.href = update ? `${repo}/edit/main/${path}` : `${repo}/new/main?filename=${encodeURIComponent(path)}`;
  handoff.hidden = false;
  review.hidden = true;
  handoff.querySelector("h2")!.focus();
});

form.hidden = false;
refresh();
