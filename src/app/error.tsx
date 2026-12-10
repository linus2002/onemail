"use client"; // Error boundaries must be Client Components
import { useEffect } from "react";
import { useT } from "@/client/i18n";

export default function ErrorPage({ error, retry }: { error: unknown; retry: () => void }) {
  const t = useT();
  useEffect(() => { console.error(error); }, [error]);
  const digest = error instanceof Error ? (error as { digest?: string }).digest : undefined;
  return (
    <div className="auth-wrap">
      <div className="auth-card" role="alert">
        <h1>{t("Something went wrong")}</h1>
        <p className="muted" style={{ margin: 0 }}>{t("Relaymail hit an unexpected problem showing this page. Try again; if it keeps happening, go back to your mail.")}</p>
        {digest && <p className="muted" style={{ margin: 0, fontSize: 11 }}>{t("Reference:")} <code>{digest}</code></p>}
        <div className="row">
          <button className="btn btn-primary" onClick={() => retry()}>{t("Try again")}</button>
          <a className="btn" href="/mail">{t("Go to Mail")}</a>
        </div>
      </div>
    </div>
  );
}
