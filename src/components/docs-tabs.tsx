"use client";

import { type ReactNode, useState } from "react";

/** Switches between the same example in different tools, such as CLI and curl. */
export function DocsTabs({ panels }: { panels: { label: string; content: ReactNode }[] }) {
  const [active, setActive] = useState(0);
  return (
    <div className="docs-tabs">
      <div role="tablist" className="docs-tablist">
        {panels.map((panel, i) => (
          <button
            key={panel.label}
            type="button"
            role="tab"
            aria-selected={i === active}
            onClick={() => setActive(i)}
          >
            {panel.label}
          </button>
        ))}
      </div>
      {panels.map((panel, i) => (
        <div key={panel.label} role="tabpanel" hidden={i !== active} className="docs-tabpanel">
          {panel.content}
        </div>
      ))}
    </div>
  );
}
