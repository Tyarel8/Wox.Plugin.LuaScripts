/**
 * Normalize a script hotkey string: `primary`/`mod`/`meta`/`command`/`super`
 * become the platform's main modifier (`cmd` on macOS, `ctrl` elsewhere).
 * Other tokens pass through unchanged. Shared by the TS result builder
 * and the Lua-facing host function so the two can never drift apart.
 */
export function normalizeHotkey(h: unknown, isDarwin: boolean): string | undefined {
  if (typeof h !== "string" || !h) return undefined;
  const primary = isDarwin ? "cmd" : "ctrl";
  return h
    .split("+")
    .map((tok) => {
      const t = tok.trim();
      const low = t.toLowerCase();
      if (["primary", "mod", "meta", "command", "super", "win"].includes(low)) return primary;
      if (low === "option") return "alt";
      return t;
    })
    .join("+");
}
