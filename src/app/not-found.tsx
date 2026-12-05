import Link from "next/link";
import { Logo } from "@/client/Logo";

export default function NotFound() {
  return (
    <div className="auth-wrap">
      <div className="auth-card">
        <div className="brand"><Logo size={30} /><span>Relaymail</span></div>
        <h1>Page not found</h1>
        <p className="muted" style={{ margin: 0 }}>This page doesn&apos;t exist or has moved. Check the address, or go back to your mail.</p>
        <div className="row">
          <Link className="btn btn-primary" href="/mail">Go to Mail</Link>
        </div>
      </div>
    </div>
  );
}
