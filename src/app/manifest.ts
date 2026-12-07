import type { MetadataRoute } from "next";

/** Installable app (Add to Home Screen / Install Relaymail). Push notifications need it on iPhone and iPad. */
export default function manifest(): MetadataRoute.Manifest {
  return {
    id: "/mail",
    name: "Relaymail",
    short_name: "Relaymail",
    description: "Business email, calendar and collaboration",
    start_url: "/mail",
    scope: "/",
    display: "standalone",
    background_color: "#ffffff",
    theme_color: "#0566f2",
    categories: ["business", "productivity"],
    icons: [
      { src: "/pwa-icon/192", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/pwa-icon/512", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/pwa-icon/maskable", sizes: "512x512", type: "image/png", purpose: "maskable" },
      { src: "/icon.svg", sizes: "any", type: "image/svg+xml" },
    ],
    shortcuts: [{ name: "New message", short_name: "Compose", url: "/mail/compose", icons: [{ src: "/pwa-icon/192", sizes: "192x192" }] }],
  };
}
