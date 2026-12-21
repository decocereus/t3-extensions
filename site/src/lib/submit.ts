import { validateListing } from "../../../registry/validate.mjs";
import { copyText } from "./copy";
import type { RegistryListing } from "./registry";

const form = document.querySelector<HTMLFormElement>("#listing")!;
const slugs = new Set<string>(JSON.parse(form.dataset.slugs!));
const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement;
const value = (name: string) => field(name).value.trim();
const username = (name: string) => value(name).replace(/^@/, "");
const pictures = document.querySelector<HTMLElement>("#images")!;
const cover = document.querySelector<HTMLImageElement>(".cover img")!;
const error = document.querySelector<HTMLElement>("#error")!;
const handoff = document.querySelector<HTMLElement>("#handoff")!;
const receipt = document.querySelector<HTMLElement>("#receipt")!;
const download = document.querySelector<HTMLAnchorElement>("#download")!;
const review = document.querySelector<HTMLButtonElement>("#review")!;
const editor = document.querySelector<HTMLAnchorElement>("#open-github")!;
const copy = document.querySelector<HTMLButtonElement>("#copy-listing")!;
let json = "";

function refresh() {
  if (json) URL.revokeObjectURL(download.href);
  editor.removeAttribute("href");
  json = "";
  handoff.hidden = true;
  review.hidden = false;
  receipt.textContent = "";
  error.textContent = "";
  const frontend = value("kind") === "frontend";
  document.querySelector<HTMLElement>("#access")!.hidden = frontend;
  document.querySelector("#archive-hint")!.textContent = frontend
    ? "Link directly to a public .zip or .tar.gz build. Exclude credentials and private connection files."
    : "Link directly to the public .t3ext package.";
  document.querySelector("#preview-title")!.textContent = value("project") || "Your project";
  document.querySelector("#preview-text")!.textContent =
    value("summary") || "A short description of your project.";
  document.querySelector("#preview-credit")!.textContent =
    `${frontend ? "Frontend" : "Extension"} · by @${username("twitter") || username("github") || "you"}`;
  const first = pictures.querySelector("img");
  cover.hidden = !first;
  if (first) cover.src = first.src;
}

form.addEventListener("input", refresh);

async function addImage(file: File) {
  if (
    !["image/png", "image/jpeg", "image/webp"].includes(file.type) ||
    file.size > 16 * 1024 ** 2
  ) {
    throw new Error("Choose a PNG, JPEG or WebP up to 16 MB.");
  }
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement("canvas");
  const scale = Math.min(1, 1440 / Math.max(bitmap.width, bitmap.height));
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const image = document.createElement("img");
  image.alt = "";
  for (const quality of [0.88, 0.72, 0.55, 0.38]) {
    const data = canvas.toDataURL("image/webp", quality);
    image.src = data.startsWith("data:image/webp;")
      ? data
      : canvas.toDataURL("image/jpeg", quality);
    if (image.src.length < 220000) break;
  }
  const row = document.createElement("div");
  const alt = document.createElement("input");
  alt.placeholder = "Describe this image";
  alt.setAttribute("aria-label", "Screenshot description");
  alt.maxLength = 250;
  const remove = document.createElement("button");
  remove.type = "button";
  remove.textContent = "Remove";
  remove.onclick = () => {
    row.remove();
    refresh();
  };
  row.append(image, alt, remove);
  pictures.append(row);
}

const images = field("images");
images.onchange = async () => {
  const message = document.querySelector("#image-error")!;
  message.textContent = "";
  images.disabled = true;
  try {
    for (const file of images.files ?? []) {
      if (pictures.childElementCount === 4)
        throw new Error("Remove a screenshot before adding another.");
      await addImage(file);
    }
  } catch (cause) {
    message.textContent = cause instanceof Error ? cause.message : "Could not read that image.";
  } finally {
    images.value = "";
    images.disabled = false;
    refresh();
  }
};

const archive = field("archive");
archive.onchange = async () => {
  const file = archive.files?.[0];
  if (!file) return;
  archive.disabled = true;
  field("hash").disabled = true;
  field("hash").value = "";
  try {
    if (!file.size || file.size > 128 * 1024 ** 2)
      throw new Error("Use a non-empty archive up to 128 MB.");
    const bytes = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
    field("hash").value = Array.from(new Uint8Array(bytes), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
  } catch (cause) {
    error.textContent =
      cause instanceof Error ? cause.message : "Could not calculate the checksum.";
  } finally {
    archive.disabled = false;
    field("hash").disabled = false;
    archive.value = "";
  }
};

function listing() {
  const github = username("github");
  const twitter = username("twitter");
  const name = value("project");
  const id = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  const slug = github.toLowerCase() + "/" + id;
  if (!id) throw new Error("Include a letter or number in your project name.");
  if (slugs.has(slug)) throw new Error("That project already exists. Choose another name.");
  const frontend = value("kind") === "frontend";
  const url = value("url");
  if (!(frontend ? /\.(zip|tgz|tar\.gz)$/i : /\.t3ext$/i).test(new URL(url).pathname)) {
    throw new Error(frontend ? "Link to the .zip or .tar.gz file." : "Link to the .t3ext file.");
  }
  const screenshots = Array.from(pictures.children, (row, i) => ({
    src: row.querySelector("img")!.src,
    alt: row.querySelector("input")!.value.trim() || `${name} screenshot ${i + 1}`,
  }));
  const result: RegistryListing = {
    slug,
    name,
    kind: frontend ? "frontend" : "extension",
    tagline: value("summary"),
    description: value("summary"),
    repo: value("repo"),
    author: {
      name: github,
      handle: "@" + github,
      url: "https://github.com/" + github,
      ...(twitter && { twitter: "@" + twitter }),
    },
    t3Versions: [value("version")],
    trust: value("kind") as RegistryListing["trust"],
    tags: [frontend ? "frontend" : value("kind")],
    install: {
      type: frontend ? "url" : "t3ext",
      url,
      sha256: value("hash").toLowerCase(),
      permissions: frontend
        ? ["full-frontend"]
        : value("permissions")
            .split(",")
            .map((p) => p.trim())
            .filter(Boolean),
    },
    screenshots,
    highlights: [],
    featured: false,
    verified: false,
    updatedAt: new Date().toISOString().slice(0, 10),
  };
  validateListing(result, "Listing", { submission: true });
  return result;
}

form.onsubmit = (event) => {
  event.preventDefault();
  refresh();
  if (images.disabled || archive.disabled) {
    error.textContent = "Wait for the files to finish processing.";
    return;
  }
  try {
    const item = listing();
    json = JSON.stringify({ $schema: "../schema.json", ...item }, null, 2);
    download.download = item.slug.replace("/", "--") + ".json";
    download.href = URL.createObjectURL(new Blob([json], { type: "application/json" }));
    document.querySelector("#destination")!.textContent =
      `Proposed link: t3extensions.com/${item.slug}. Check your preview and credit before submitting.`;
    const url = new URL("https://github.com/decocereus/t3-extensions/new/main");
    url.searchParams.set("filename", `registry/listings/${download.download}`);
    editor.href = url.href;
    handoff.hidden = false;
    review.hidden = true;
    copy.focus();
  } catch (cause) {
    error.textContent = cause instanceof Error ? cause.message : "Review the listing fields.";
  }
};

copy.addEventListener("click", async () => {
  if (await copyText(json))
    receipt.textContent = "Copied. Paste the JSON into GitHub’s file editor.";
});
