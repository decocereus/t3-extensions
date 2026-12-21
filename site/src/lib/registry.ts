import registryData from "../data/registry.json";

export interface RegistryListing {
  slug: string;
  kind: "frontend";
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
  trust: "frontend";
  t3Versions: string[];
  tags: string[];
  install: {
    type: "github-release" | "url" | "llms";
    url: string;
    sha256?: string;
    builds?: Record<string, { url: string; sha256: string }>;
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
  if (item.install.type === "llms" || !item.install.url) return null;
  return `npx t3extensions install ${item.slug}`;
}

export function listingLink(item: RegistryListing) {
  return `https://t3extensions.com/${item.slug}`;
}

export const setupPrompt =
  "Read https://t3extensions.com/setup.md and set up a custom T3 Code frontend for me.";

export function agentPrompt(item: RegistryListing) {
  if (item.install.type === "llms") {
    return `Set up ${item.install.url} for me.`;
  }
  return `Set up https://t3extensions.com/${item.slug}/llms.txt for me.`;
}
