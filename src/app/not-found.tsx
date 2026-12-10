import Link from "next/link";
import { Logo } from "@/client/Logo";
import { NotFoundText } from "./NotFoundText";

export default function NotFound() {
  return (
    <div className="auth-wrap">
      <div className="auth-card">
        <div className="brand"><Logo size={30} /><span>Relaymail</span></div>
        <h1><NotFoundText part="title" /></h1>
        <p className="muted" style={{ margin: 0 }}><NotFoundText part="body" /></p>
        <div className="row">
          <Link className="btn btn-primary" href="/mail"><NotFoundText part="link" /></Link>
        </div>
      </div>
    </div>
  );
}
