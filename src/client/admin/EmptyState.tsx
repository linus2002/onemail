"use client";
/**
 * What an empty list shows in the admin console: a small illustration (drawn in the theme's colours, so it works in
 * light and dark), the message, and an optional hint. `kind="search"` is for "nothing matches" after filtering;
 * `compact` fits inside a table row. Only "nothing matches" is announced (it appears after the admin types or filters);
 * an empty list on a page that just opened is ordinary content, not a live region.
 */
export function EmptyState({ text, hint, kind = "empty", compact = false }: { text: string; hint?: React.ReactNode; kind?: "empty" | "search"; compact?: boolean }) {
  return (
    <div className={`empty-state${compact ? " compact" : ""}`} role={kind === "search" ? "status" : undefined}>
      {kind === "search" ? <SearchArt /> : <TrayArt />}
      <div className="empty-state-text">{text}</div>
      {hint && <div className="empty-state-hint">{hint}</div>}
    </div>
  );
}

/** An empty tray with a couple of sparkles. */
function TrayArt() {
  return (
    <svg className="empty-state-art" width="120" height="96" viewBox="0 0 120 96" fill="none" aria-hidden="true">
      <ellipse cx="60" cy="84" rx="38" ry="6" className="es-shadow" />
      <circle cx="60" cy="44" r="36" className="es-disc" />
      <path d="M30 50 L38 30 H82 L90 50 V68 a4 4 0 0 1 -4 4 H34 a4 4 0 0 1 -4 -4 Z" className="es-card" />
      <path d="M30 50 H48 l4 7 H68 l4 -7 H90" className="es-line" />
      <path d="M38 30 L30 50 M82 30 L90 50" className="es-line" />
      <path d="M46 40 H74" className="es-soft-line" />
      <path d="M94 18 v8 M90 22 h8" className="es-spark" />
      <path d="M24 26 v6 M21 29 h6" className="es-spark" />
      <circle cx="100" cy="40" r="2" className="es-dot" />
    </svg>
  );
}

/** A magnifying glass over a blank card. */
function SearchArt() {
  return (
    <svg className="empty-state-art" width="120" height="96" viewBox="0 0 120 96" fill="none" aria-hidden="true">
      <ellipse cx="60" cy="84" rx="38" ry="6" className="es-shadow" />
      <circle cx="60" cy="44" r="36" className="es-disc" />
      <rect x="32" y="26" width="44" height="50" rx="5" className="es-card" />
      <path d="M40 38 H66 M40 47 H62 M40 56 H56" className="es-soft-line" />
      <circle cx="74" cy="50" r="13" className="es-lens" />
      <path d="M83.5 59.5 L94 70" className="es-handle" />
      <path d="M96 20 v8 M92 24 h8" className="es-spark" />
    </svg>
  );
}
