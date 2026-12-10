"use client";
/** The words of the not-found page, in the interface language (not-found.tsx itself stays a Server Component). */
import { useT } from "@/client/i18n";

export function NotFoundText({ part }: { part: "title" | "body" | "link" }) {
  const t = useT();
  return <>{part === "title" ? t("Page not found") : part === "body" ? t("This page doesn't exist or has moved. Check the address, or go back to your mail.") : t("Go to Mail")}</>;
}
