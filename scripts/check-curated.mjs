import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { curatedListings } from "../registry/curated.mjs";
import { verifyInstall } from "./verify-install.mjs";

// Compare the complete MIT terms, allowing each project its own copyright line and wrapping.
function mitTerms(text) {
  return text.trim().match(/^MIT License\s+Copyright[^\n]+\s+([\s\S]+)$/i)?.[1].replace(/\s+/g, " ");
}

const terms = mitTerms(readFileSync(new URL("../LICENSE", import.meta.url), "utf8"));
const tmp = mkdtempSync(join(tmpdir(), "t3ext-curated-"));
try {
  for (const item of curatedListings()) {
    const license = item.curated.licenseUrl.replace("github.com/", "raw.githubusercontent.com/").replace("/blob/", "/");
    const response = await fetch(license);
    if (!response.ok || !terms || mitTerms(await response.text()) !== terms) {
      throw new Error(`${item.ref}: verify the license at ${license}`);
    }
    await verifyInstall(item, tmp);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
