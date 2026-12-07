import Link from "next/link";

export default function NotFound() {
  return (
    <div className="empty">
      <b>We couldn&apos;t find that page.</b>
      <Link href="/">See the storms rolling in</Link>
    </div>
  );
}
