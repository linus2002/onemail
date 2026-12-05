"use client"; // Error boundaries must be Client Components
import { useEffect } from "react";

export default function ErrorPage({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => { console.error(error); }, [error]);
  const digest = error instanceof Error ? (error as { digest?: string }).digest : undefined;
  return (
    <div className="auth-wrap">
      <div className="auth-card" role="alert">
        <h1>Something went wrong</h1>
        <p className="muted" style={{ margin: 0 }}>Relaymail hit an unexpected problem showing this page. Try again; if it keeps happening, go back to your mail.</p>
        {digest && <p className="muted" style={{ margin: 0, fontSize: 11 }}>Reference: <code>{digest}</code></p>}
        <div className="row">
          <button className="btn btn-primary" onClick={() => retry()}>Try again</button>
          <a className="btn" href="/mail">Go to Mail</a>
        </div>
      </div>
    </div>
  );
}
