import registryData from "../data/registry.json";

export interface RegistryListing {
  slug: string;
  ref: string;
  namespace: string;
  manifestUrl: string;
  kind: "frontend";
  name: string;
  title: string;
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
  updatedAt: string;
}

export const registry = registryData as {
  schemaVersion: number;
  site: string;
  registriesUrl: string;
  generatedAt: string;
  registries: Record<string, string>;
  listings: RegistryListing[];
};

export function installCommand(item: RegistryListing): string | null {
  if (item.install.type === "llms" || !item.install.url) return null;
  return `npx t3extensions install ${item.ref}`;
}

export function listingLink(item: RegistryListing) {
  return `https://t3extensions.com/${item.slug}`;
}

export const setupPrompt =
  "Follow https://t3extensions.com/setup.md to set up a T3 Code frontend. Show me the source and ask before installing.";

export function agentPrompt(item: RegistryListing) {
  const guide = item.install.type === "llms" ? item.install.url : `${listingLink(item)}/llms.txt`;
  return `Follow ${guide} to set up ${item.ref} in T3 Code. Show me the source and ask before installing.`;
}
