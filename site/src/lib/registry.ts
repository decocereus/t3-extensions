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

export function installCommand(item: RegistryListing): string {
  if (item.kind === "extension") {
    return item.install.type === "bundled"
      ? "npx t3extensions use t3extensions/shell"
      : `npx t3extensions add ${item.slug}`;
  }
  if (item.install.type === "source") {
    return "npx t3extensions use t3extensions/shell";
  }
  return `npx t3extensions use ${item.slug}`;
}

export function trustLabel(trust: RegistryListing["trust"]): string {
  if (trust === "web") return "Sandboxed web";
  if (trust === "native") return "Native worker";
  return "Full frontend";
}
