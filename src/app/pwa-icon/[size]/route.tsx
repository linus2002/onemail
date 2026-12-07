import { readFile } from "node:fs/promises";
import path from "node:path";
import { ImageResponse } from "next/og";

/**
 * App icons for the web app manifest and notifications, drawn from the logo:
 * /pwa-icon/192 and /pwa-icon/512 (logo on white), /pwa-icon/maskable (inside the safe zone
 * Android crops to a circle or squircle), /pwa-icon/badge (white envelope on transparent, for
 * Android's status bar).
 */
const BADGE = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#fff" fill-rule="evenodd" d="M3.5 5h17A1.5 1.5 0 0 1 22 6.5v11a1.5 1.5 0 0 1-1.5 1.5h-17A1.5 1.5 0 0 1 2 17.5v-11A1.5 1.5 0 0 1 3.5 5Zm.9 2L12 12.2 19.6 7Z"/></svg>`;
const dataUri = (svg: string) => `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;

export async function GET(_req: Request, ctx: { params: Promise<{ size: string }> }) {
  const { size } = await ctx.params;
  if (size === "badge") {
    return new ImageResponse(<img src={dataUri(BADGE)} width={96} height={96} alt="" />, { width: 96, height: 96, headers: { "Cache-Control": "public, max-age=86400" } });
  }
  const px = size === "192" ? 192 : size === "512" || size === "maskable" ? 512 : 0;
  if (!px) return new Response("Not found", { status: 404 });
  const logo = await readFile(path.join(process.cwd(), "src", "app", "icon.svg"), "utf8");
  // Maskable icons may be cropped to 80% (a circle); the plain ones keep a small margin.
  const inner = Math.round(px * (size === "maskable" ? 0.62 : 0.8));
  return new ImageResponse(
    <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center", background: "#ffffff" }}>
      <img src={dataUri(logo)} width={inner} height={inner} alt="" />
    </div>,
    { width: px, height: px, headers: { "Cache-Control": "public, max-age=86400" } },
  );
}
