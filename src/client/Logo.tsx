"use client";
/** The product logo (same drawing as src/images/logo.svg), as inline SVG so it stays sharp at any size. */
import { useId } from "react";

export function Logo({ size = 28 }: { size?: number }) {
  const id = useId().replace(/:/g, "");
  return (
    <svg className="logo-mark" viewBox="330 318 815 406" width={size * 2} height={size} aria-hidden focusable="false">
      <defs>
        <linearGradient id={`${id}e`} x1="0" y1="0" x2="0.35" y2="1"><stop offset="0" stopColor="#0aa6ff" /><stop offset="0.55" stopColor="#0566f2" /><stop offset="1" stopColor="#0a7cff" /></linearGradient>
        <linearGradient id={`${id}w`} x1="0" y1="1" x2="1" y2="0"><stop offset="0" stopColor="#0fb7e6" /><stop offset="1" stopColor="#14e8c8" /></linearGradient>
        <linearGradient id={`${id}l`} x1="0" y1="0" x2="1" y2="0"><stop offset="0" stopColor="#1fe6c4" /><stop offset="1" stopColor="#18c9d6" /></linearGradient>
        <clipPath id={`${id}c`}><rect x="555" y="325" width="585" height="393" rx="62" /></clipPath>
      </defs>
      <g fill={`url(#${id}l)`}>
        <rect x="428" y="414" width="215" height="52" rx="26" />
        <rect x="335" y="504" width="270" height="52" rx="26" />
        <rect x="408" y="594" width="140" height="52" rx="26" />
      </g>
      <g clipPath={`url(#${id}c)`}>
        <rect x="555" y="325" width="585" height="393" fill={`url(#${id}e)`} />
        <path d="M748 718 C 860 640, 1010 600, 1140 498 L 1140 718 Z" fill={`url(#${id}w)`} />
        <path d="M566 372 L 842 552 L 1134 372" fill="none" stroke="#5cc4ff" strokeOpacity=".45" strokeWidth="12" strokeLinejoin="round" strokeLinecap="round" />
      </g>
    </svg>
  );
}
