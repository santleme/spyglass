import { type ReactNode, Suspense } from "react";
import { DocsNav, DocsNavList } from "@/components/docs-nav";
import { DocsShell } from "@/components/docs-shell";
import { PAGES } from "@/lib/docs";
import "./docs.css";

export default function DocsLayout({ children }: { children: ReactNode }) {
  const pages = PAGES.map(({ slug, group, title }) => ({ slug, group, title }));
  return (
    <DocsShell>
      <div className="docs">
        {/* Unknown addresses have no pathname at build time, hence the boundary. */}
        <Suspense fallback={<DocsNavList pages={pages} />}>
          <DocsNav pages={pages} />
        </Suspense>
        {children}
      </div>
    </DocsShell>
  );
}
