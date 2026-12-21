import registryData from "../data/registry.json";

export interface RegistryListing {
  slug: string;
  kind: "frontend" | "extension";
  name: string;
  tagline: string;
  description: string;
  author: {
    name: string;
    handle: string;
    twitter?: string;
    url?: string;
  };
  repo: string;
  homepage?: string;
  trust: "frontend" | "web" | "native";
  t3Versions: string[];
  tags: string[];
  install: {
    type: "github-release" | "url" | "t3ext" | "bundled" | "source";
    url?: string;
    sha256?: string;
    permissions?: string[];
  };
  highlights: string[];
  screenshots: { src: string; alt: string }[];
  featured: boolean;
  verified: boolean;
  updatedAt: string;
}

export const registry = registryData as {
  schemaVersion: number;
  site: string;
  generatedAt: string;
  listings: RegistryListing[];
};

export function installCommand(item: RegistryListing): string | null {
  if (item.install.type === "source" || item.install.type === "bundled" || !item.install.url)
    return null;
  const command = item.kind === "frontend" ? "use" : "add";
  return `npx t3extensions ${command} ${item.slug}`;
}

export function trustLabel(trust: RegistryListing["trust"]): string {
  if (trust === "web") return "Sandboxed web";
  if (trust === "native") return "Native worker";
  return "Full frontend";
}

export function listingLink(item: RegistryListing) {
  return `https://t3extensions.com/${item.slug}`;
}

export const setupPrompt =
  "Read https://t3extensions.com/setup.md and set up T3 Extensions for me.";

export function agentPrompt(item: RegistryListing) {
  return `Read https://t3extensions.com/setup.md and install ${listingLink(item)} for me.`;
}
