import { useState } from "react";
import type { Provider, PublicationMode, RepositorySettings } from "../api";
import { KnowledgeForm } from "./KnowledgeForm";
import { MemoryPanel } from "./MemoryPanel";
import { RepositoryForm } from "./RepositoryForm";
import type { SettingsSection } from "./ReviewSettingsFields";

export function RepositorySection({ repository, providers, defaultMode, onSaved, section, active = true }: { repository: RepositorySettings; providers: Provider[]; defaultMode?: PublicationMode; onSaved: () => void; section?: SettingsSection; active?: boolean }) {
  const [open, setOpen] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  return (
    <article className="card settings-section repository-section settings-scope" hidden={!active}>
      <h3 className="sr-only"><span>{repository.owner}/</span>{repository.repo}</h3>
      <RepositoryForm repository={repository} providers={providers} defaultMode={defaultMode} onSaved={onSaved} section={section}>
        <button type="button" className="button secondary" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Close knowledge base" : "Edit knowledge base"}
        </button>
        <button type="button" className="button secondary" aria-expanded={memoryOpen} onClick={() => setMemoryOpen(!memoryOpen)}>
          Review memory
        </button>
      </RepositoryForm>
      {open && section === "rules" && <KnowledgeForm repository={repository} />}
      {memoryOpen && section === "rules" && <MemoryPanel repository={repository} />}
    </article>
  );
}
