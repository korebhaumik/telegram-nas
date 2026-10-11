import type { SVGProps } from "react";

/** A folded Telegram-inspired plane escaping an open orbital arc. */
export default function LogoMark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 48 48" fill="none" aria-hidden="true" {...props}>
      <path d="M10 19 38 10 29 38 23 25 10 19Z" fill="currentColor" fillOpacity=".12" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
      <path d="m23 25 15-15" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
      <path d="M7 27a19 19 0 0 0 14 15" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" opacity=".55" />
      <circle cx="21" cy="42" r="2" fill="currentColor" />
    </svg>
  );
}
