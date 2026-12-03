import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { adminContext } from "@/server/admin/admin";
import { orgLogo, publicBranding, setAnnouncement, setLogo } from "@/server/admin/branding";

let ctx: Awaited<ReturnType<typeof adminContext>>;
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Brand", domain: "brand.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  ctx = await adminContext(r.user.id);
});

describe("organization branding", () => {
  it("accepts only real PNG/JPEG/WebP logos up to 256 KB", async () => {
    await expect(setLogo(ctx, Buffer.from("<svg onload='x()'></svg>"))).rejects.toThrow(/PNG, JPEG or WebP/);
    await expect(setLogo(ctx, Buffer.concat([PNG, Buffer.alloc(300 * 1024)]))).rejects.toThrow(/256 KB/);
    await setLogo(ctx, PNG);
    expect((await orgLogo(ctx.orgId)).type).toBe("image/png");
    expect((await publicBranding(ctx.orgId)).logoVersion).toBeTruthy();
    await setLogo(ctx, null);
    expect((await publicBranding(ctx.orgId)).logoVersion).toBeNull();
    await expect(orgLogo(ctx.orgId)).rejects.toThrow(/not found/i);
  });

  it("shows an announcement until it ends, with a new id each time", async () => {
    const a = await setAnnouncement(ctx, { text: "Maintenance tonight", level: "warning" });
    expect((await publicBranding(ctx.orgId)).announcement).toMatchObject({ text: "Maintenance tonight", level: "warning" });
    const b = await setAnnouncement(ctx, { text: "Maintenance tonight", level: "warning" });
    expect(b!.id).not.toBe(a!.id); // dismissing the old one doesn't hide the new one
    await setAnnouncement(ctx, { text: "Past", until: new Date(Date.now() - 1000) });
    expect((await publicBranding(ctx.orgId)).announcement).toBeNull();
    await setAnnouncement(ctx, null);
    expect((await publicBranding(ctx.orgId)).announcement).toBeNull();
  });
});
