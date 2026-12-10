import { useState } from "react";
import type { Provider, RepositorySettings } from "../api";
import { KnowledgeForm } from "./KnowledgeForm";
import { RepositoryForm } from "./RepositoryForm";

export function RepositorySection({ repository, providers, onSaved }: { repository: RepositorySettings; providers: Provider[]; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="repository-section">
      <RepositoryForm repository={repository} providers={providers} onSaved={onSaved} />
      <button type="button" className="button secondary" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? "Close knowledge base" : "Edit knowledge base"}
      </button>
      {open && <KnowledgeForm repository={repository} />}
    </div>
  );
}
