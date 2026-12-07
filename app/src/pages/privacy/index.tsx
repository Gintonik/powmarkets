import { DocRedirect } from "../../components/Docs.tsx";

// Moved into the documentation library (2026-12-02); the old URL keeps working.
export default function Moved() {
  return <DocRedirect to="legal/#privacy" />;
}
Moved.redirectTo = "/docs/legal/#privacy";
