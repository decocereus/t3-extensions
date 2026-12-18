// The note that tells an agent what the user shared. T3 loads this file early, so it imports nothing.

/** What Studio's "Ask agent" says about the selected shot. Times are in seconds. */
export type StudioBrief = {
  shot: number;
  count: number;
  time: number;
  start: number;
  end: number;
  frame: number;
  scene: string;
};

const SECONDS = String.raw`(\d{1,7}\.\d{3})`;
// Matches the text that plugins/studio/web/index.tsx builds in shareScene().
const BRIEF = new RegExp(
  String.raw`^Studio shot (\d{1,5}) of (\d{1,5}) at ${SECONDS}s\. Source ${SECONDS}[–-]${SECONDS}s, ` +
    String.raw`frame at ${SECONDS}s\. Use Studio tools with scene ([0-9a-f]{32})\. ` +
    String.raw`Preserve soundtracks unless asked to change them\. My request: ?$`,
);

export function parseStudioBrief(text: string): StudioBrief | null {
  const match = BRIEF.exec(text);
  if (!match) return null;
  const [shot = 0, count = 0, time = 0, start = 0, end = 0, frame = 0] = match
    .slice(1, 7)
    .map(Number);
  if (shot < 1 || shot > count || start > end) return null;
  return { shot, count, time, start, end, frame, scene: match[7] ?? "" };
}

/** Where Studio's brief puts the shot, without its scene, for a chat that cannot share one. */
export type StudioShot = Pick<StudioBrief, "shot" | "count" | "time" | "start" | "end">;

/** The shot in Studio's brief, for the chat to describe in its own words. Null for any other text. */
export function studioShot(text: string): StudioShot | null {
  const brief = parseStudioBrief(text);
  if (!brief) return null;
  const { shot, count, time, start, end } = brief;
  return { shot, count, time, start, end };
}

/** A readable name for a view, taken from its ID. "studio.main" is Studio. */
export function viewName(viewId: string): string {
  const words = (viewId.split(/[.:]/)[0] ?? "").split(/[-_]+/).join(" ").trim();
  return /^[a-z][a-z0-9 ]{0,39}$/i.test(words)
    ? words[0]?.toUpperCase() + words.slice(1)
    : "A tool";
}

const wrap = (body: string) => `\n\n<tool_context>\n${body}\n</tool_context>`;

/** The alias is a handle that only this share accepts. It is never the scene's own ID. */
export function shareNote(
  { shot, count, time, start, end, frame }: Omit<StudioBrief, "scene">,
  { scene, visible, remote }: { scene: string; visible: boolean; remote: boolean },
): string {
  const at = (seconds: number) => seconds.toFixed(3) + "s";
  return wrap(
    `The user shared shot ${shot} of ${count} in Studio, at ${at(time)} in the cut (source ${at(start)} to ${at(end)}, frame at ${at(frame)}). Studio is ${visible ? "open" : "hidden"}.\n` +
      `To look at it or change it, call the Studio tools with scene ${scene}. Change the cut only if this message asks for it, and keep soundtracks unless asked. Do not show this scene to the user.` +
      (remote
        ? "\nStudio runs on another machine, so file paths that it returns do not exist on yours."
        : ""),
  );
}

/** What this device knows about a linked tool. A field is left out when it is not known. */
export type ViewFacts = {
  name: string;
  visible: boolean;
  /** Whether the agent's machine is another computer than the one with the tool. */
  remote?: boolean | undefined;
  /** "offline" means the Tools companion on the user's device did not answer. */
  project?: "ready" | "missing" | "off" | "offline" | undefined;
  /** Whether the user lets agents use the tool. Only stated while its project is ready. */
  access?: boolean | undefined;
};

const MACHINE = {
  same: " It runs on the same machine as you.",
  other: " It runs on the user's device, which is another machine than yours.",
};
const PROJECT = {
  ready: " Its project is available.",
  missing: " Its project is not available on the user's device.",
  off: " It is turned off on the user's device.",
  offline: " The user's tools are not running right now.",
};
const ACCESS = {
  allowed: " The user allows agents to use it.",
  denied: " The user does not allow agents to use it.",
};

export function viewNote({ name, visible, remote, project, access }: ViewFacts): string {
  const machine = remote === undefined ? "" : remote ? MACHINE.other : MACHINE.same;
  const state = project ? PROJECT[project] : "";
  const allowed =
    project === "ready" && access !== undefined ? (access ? ACCESS.allowed : ACCESS.denied) : "";
  return wrap(
    `${name} is ${visible ? "open next to" : "linked to, but hidden in,"} this chat.${machine}${state}${allowed} Nothing in it is shared with you, so do not assume what it shows.`,
  );
}

const quote = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
const optional = (texts: string[]) => `(?:${texts.map(quote).join("|")})?`;

// Sent messages keep their note, so add a pattern when the wording changes and keep the old ones.
const SHARED = String.raw`The user shared shot \d{1,5} of \d{1,5} in Studio, at ${SECONDS}s in the cut \(source ${SECONDS}s to ${SECONDS}s, frame at ${SECONDS}s\)\. Studio is (?:open|hidden)\.\n`;
const ELSEWHERE = String.raw`(?:\nStudio runs on another machine, so file paths that it returns do not exist on yours\.)?`;
const NOTES = [
  SHARED +
    String.raw`To look at it or change it, call the Studio tools with scene [0-9a-f]{32}\. Change the cut only if this message asks for it, and keep soundtracks unless asked\.(?: Do not show this scene to the user\.)?` +
    ELSEWHERE,
  String.raw`[A-Z][A-Za-z0-9 ]{0,39} is (?:open next to|linked to, but hidden in,) this chat\.` +
    optional(Object.values(MACHINE)) +
    optional(Object.values(PROJECT)) +
    optional(Object.values(ACCESS)) +
    String.raw` Nothing in it is shared with you, so do not assume what it shows\.`,
];
const NOTE = new RegExp(`\n\n<tool_context>\n(?:${NOTES.join("|")})\n</tool_context>$`);

/** Removes one note from the end of a message. Anything that is not exactly a note stays. */
export const stripToolContext = (text: string): string => text.replace(NOTE, "");

/** The alias in a shared shot's note, or null for a note that shares nothing. */
export const noteScene = (note: string): string | null =>
  /call the Studio tools with scene ([0-9a-f]{32})\./.exec(note)?.[1] ?? null;
