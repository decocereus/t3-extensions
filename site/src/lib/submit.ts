import { validateNamespace } from "../../../registry/validate.mjs";
import { copyText } from "./copy";

const form = document.querySelector<HTMLFormElement>("#namespace-form");
if (form) {
  const existing = new Set<string>(JSON.parse(form.dataset.namespaces || "[]"));
  const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement;
  const value = (name: string) => field(name).value.trim();
  const username = () => value("github").replace(/^@/, "").toLowerCase();
  const error = document.querySelector<HTMLElement>("#error")!;
  const handoff = document.querySelector<HTMLElement>("#handoff")!;
  const receipt = document.querySelector<HTMLElement>("#receipt")!;
  const download = document.querySelector<HTMLAnchorElement>("#download")!;
  const review = document.querySelector<HTMLButtonElement>("#review")!;
  const editor = document.querySelector<HTMLAnchorElement>("#open-github")!;
  const copy = document.querySelector<HTMLButtonElement>("#copy-listing")!;
  let json = "";

  function parseItems() {
    return value("items")
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
  }

  function refresh() {
    if (json) URL.revokeObjectURL(download.href);
    editor.removeAttribute("href");
    json = "";
    handoff.hidden = true;
    review.hidden = false;
    receipt.textContent = "";
    error.textContent = "";

    const handle = username() || "you";
    const items = parseItems();
    const firstItems = items.length ? items : ["focus"];
    document.querySelector("#preview-namespace")!.textContent = `@${handle}`;
    document.querySelector("#preview-commands")!.textContent = firstItems
      .map((item) => `npx t3extensions install @${handle}/${item}`)
      .join("\n");
  }

  form.addEventListener("input", refresh);

  form.onsubmit = (event) => {
    event.preventDefault();
    refresh();
    try {
      const owner = username();
      if (!owner) throw new Error("Enter your GitHub username.");
      const namespace = `@${owner}`;
      const items = parseItems();
      const homepage = value("homepage");
      const entry = {
        $schema: "https://t3extensions.com/schema/namespace.json",
        namespace,
        url: value("url"),
        ...(homepage ? { homepage } : {}),
        items,
      };
      validateNamespace(entry, `${owner}.json`);

      json = JSON.stringify(entry, null, 2) + "\n";
      const filename = `${owner}.json`;
      download.download = filename;
      download.href = URL.createObjectURL(new Blob([json], { type: "application/json" }));
      document.querySelector("#destination")!.textContent = existing.has(namespace)
        ? `Updating existing namespace ${namespace} (registry/namespaces/${filename}).`
        : `Registering ${namespace} -> registry/namespaces/${filename}.`;
      const url = new URL("https://github.com/decocereus/t3-extensions/new/main");
      url.searchParams.set("filename", `registry/namespaces/${filename}`);
      editor.href = url.href;
      handoff.hidden = false;
      review.hidden = true;
      copy.focus();
    } catch (cause) {
      error.textContent = cause instanceof Error ? cause.message : "Review the namespace fields.";
    }
  };

  copy.addEventListener("click", async () => {
    if (await copyText(json)) {
      receipt.textContent = "Copied. Paste the JSON into GitHub's file editor.";
    }
  });
}
