import type { Theme } from "./types";

const ALLOWED_THEME_VARIABLES = [
  "--background",
  "--foreground",
  "--contrast-foreground",
  "--contrast-muted-foreground",
  "--card",
  "--card-foreground",
  "--popover",
  "--popover-foreground",
  "--primary",
  "--primary-foreground",
  "--secondary",
  "--secondary-foreground",
  "--muted",
  "--muted-foreground",
  "--accent",
  "--accent-foreground",
  "--destructive",
  "--destructive-foreground",
  "--border",
  "--input",
  "--ring",
  "--sidebar",
  "--sidebar-foreground",
  "--sidebar-border",
  "--sidebar-control-surface",
  "--control-radius",
  "--radius",
  "--radius-sm",
  "--radius-md",
  "--radius-lg",
  "--radius-xl",
  "--font-sans",
  "--font-mono",
  "--workspace-topbar-height",
  "--edge",
  "--dim",
  "--ink",
  "--pane",
] as const;

type ThemeDocumentLike = {
  documentElement: {
    classList: { contains: (token: string) => boolean };
    getAttribute: (name: string) => string | null;
  };
};

type ThemeWindowLike = {
  getComputedStyle: (el: Element) => {
    getPropertyValue: (prop: string) => string;
    colorScheme?: string;
  };
  matchMedia?: (query: string) => { matches: boolean };
};

export function readTheme(
  rootEl?: Element | null,
  doc: ThemeDocumentLike | undefined = typeof document !== "undefined" ? document : undefined,
  win: ThemeWindowLike | undefined = typeof window !== "undefined" ? window : undefined,
): Theme {
  if (!doc || !win) return { mode: "dark", variables: {} };
  const html = doc.documentElement;
  const target = rootEl ?? (html as unknown as Element);
  const computed = win.getComputedStyle(target);
  const htmlComputed =
    target === (html as unknown as Element)
      ? computed
      : win.getComputedStyle(html as unknown as Element);

  let mode: "light" | "dark" = "light";
  const dataTheme = html.getAttribute("data-theme")?.toLowerCase();
  if (html.classList.contains("dark") || dataTheme === "dark") {
    mode = "dark";
  } else if (html.classList.contains("light") || dataTheme === "light") {
    mode = "light";
  } else if (htmlComputed.colorScheme?.includes("dark")) {
    mode = "dark";
  } else if (win.matchMedia?.("(prefers-color-scheme: dark)").matches) {
    mode = "dark";
  }

  const variables: Record<string, string> = {};
  for (const name of ALLOWED_THEME_VARIABLES) {
    const value =
      computed.getPropertyValue(name).trim() || htmlComputed.getPropertyValue(name).trim();
    if (value) variables[name] = value;
  }
  return { mode, variables };
}

export function themeEqual(a: Theme, b: Theme): boolean {
  if (a.mode !== b.mode) return false;
  const aKeys = Object.keys(a.variables);
  const bKeys = Object.keys(b.variables);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (a.variables[key] !== b.variables[key]) return false;
  }
  return true;
}

export function observeTheme(rootEl: Element | null, onChange: (theme: Theme) => void): () => void {
  let current = readTheme(rootEl);
  const emit = () => {
    const next = readTheme(rootEl);
    if (!themeEqual(current, next)) {
      current = next;
      onChange(next);
    }
  };
  const observer = new MutationObserver(emit);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["class", "style", "data-theme"],
  });
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  media.addEventListener("change", emit);
  return () => {
    observer.disconnect();
    media.removeEventListener("change", emit);
  };
}
