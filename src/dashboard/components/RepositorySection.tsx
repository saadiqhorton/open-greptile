import { useState } from "react";
import type { Provider, PublicationMode, RepositorySettings } from "../api";
import { KnowledgeForm } from "./KnowledgeForm";
import { MemoryPanel } from "./MemoryPanel";
import { RepositoryForm } from "./RepositoryForm";

export function RepositorySection({ repository, providers, defaultMode, onSaved }: { repository: RepositorySettings; providers: Provider[]; defaultMode?: PublicationMode; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  return (
    <article className="card repository-section">
      <h3><span>{repository.owner}/</span>{repository.repo}</h3>
      <RepositoryForm repository={repository} providers={providers} defaultMode={defaultMode} onSaved={onSaved}>
        <button type="button" className="button secondary" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Close knowledge base" : "Edit knowledge base"}
        </button>
        <button type="button" className="button secondary" aria-expanded={memoryOpen} onClick={() => setMemoryOpen(!memoryOpen)}>
          Review memory
        </button>
      </RepositoryForm>
      {open && <KnowledgeForm repository={repository} />}
      {memoryOpen && <MemoryPanel repository={repository} />}
    </article>
  );
}
