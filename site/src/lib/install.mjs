// A user can paste someone else's link here. Only copy a single, shell-safe argument.
export function installArgument(input) {
  const value = input.trim();
  if (/^@[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9.-]{0,63}$/.test(value)) return value;
  if (!/^https:\/\/[a-zA-Z0-9.:/_~?&=+-]+$/i.test(value)) return null;

  try {
    const url = new URL(value);
    if (!url.pathname.toLowerCase().endsWith(".json")) return null;
    return /[?&]/.test(url.href) ? `"${url.href}"` : url.href;
  } catch {
    return null;
  }
}
