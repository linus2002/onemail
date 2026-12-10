/**
 * Applies the person's appearance preferences (theme, accent colour, font size) to the page, so every window
 * (mail, admin console, pop-out composer and message windows) looks the same. The colours themselves live in
 * globals.css, keyed on these attributes of <html>: data-theme (absent = follow the system), data-accent, data-fs.
 */
export interface AppearancePrefs {
  theme?: "system" | "light" | "white" | "vintage" | "dark" | string;
  accent?: string;
  fontSize?: "small" | "medium" | "large" | string;
}

export function applyAppearance(appearance: AppearancePrefs | null | undefined, root: HTMLElement | null = typeof document === "undefined" ? null : document.documentElement): void {
  if (!appearance || !root) return;
  const { theme, accent, fontSize } = appearance;
  if (!theme || theme === "system") root.removeAttribute("data-theme"); else root.dataset.theme = theme;
  if (accent) root.dataset.accent = accent; else root.removeAttribute("data-accent");
  if (fontSize) root.dataset.fs = fontSize; else root.removeAttribute("data-fs");
}
