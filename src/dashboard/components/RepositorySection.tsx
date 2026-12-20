import { useState } from "react";
import type { Provider, PublicationMode, RepositorySettings } from "../api";
import { KnowledgeForm } from "./KnowledgeForm";
import { RepositoryForm } from "./RepositoryForm";

export function RepositorySection({ repository, providers, defaultMode, onSaved }: { repository: RepositorySettings; providers: Provider[]; defaultMode?: PublicationMode; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <article className="card repository-section">
      <h3><span>{repository.owner}/</span>{repository.repo}</h3>
      <RepositoryForm repository={repository} providers={providers} defaultMode={defaultMode} onSaved={onSaved}>
        <button type="button" className="button secondary" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Close knowledge base" : "Edit knowledge base"}
        </button>
      </RepositoryForm>
      {open && <KnowledgeForm repository={repository} />}
    </article>
  );
}
