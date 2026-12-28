/** Tag colours: reading a typed hex colour, and text that stays readable on a coloured chip. */

/** "#2563eb", "2563EB" or the short "#26e" as "#rrggbb" (lower case); null when it isn't a hex colour. */
export function parseHexColour(input: string): string | null {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(input.trim());
  if (!m) return null;
  const h = m[1]!.toLowerCase();
  return `#${h.length === 3 ? [...h].map((c) => c + c).join("") : h}`;
}

/** WCAG relative luminance of a hex colour (0 black … 1 white); null when it isn't one. */
function luminance(colour: string): number | null {
  const hex = parseHexColour(colour);
  if (!hex) return null;
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Text colour for a chip on `background`: whichever of near-black and white contrasts more (white if unknown). */
export function chipText(background: string | null | undefined): string {
  const l = background ? luminance(background) : null;
  if (l === null) return "#fff";
  // Contrast against white (1.05 / (l + 0.05)) vs against #111 (l + 0.05) / (0.0056 + 0.05).
  return 1.05 / (l + 0.05) >= (l + 0.05) / 0.0556 ? "#fff" : "#111";
}

/** The colours offered for tags (the folder colours, so the two match). */
export const TAG_SWATCHES = ["#d92d20", "#e8710a", "#d4a106", "#16a34a", "#2563eb", "#9334e6", "#0891b2", "#4b5563"];
