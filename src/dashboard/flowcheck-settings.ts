import type { FlowcheckOverrides, NetworkMode } from "../flowcheck/types";

/** The Flowcheck fields as the repository form holds them. */
export interface FlowcheckFields {
  /** undefined until someone saves a choice, so the repository's .greptile/flowcheck.json still decides. */
  enabled: boolean | undefined;
  install: string;
  start: string;
  readyUrl: string;
  network: NetworkMode | "";
  /** Comma- or space-separated, as typed. */
  allowedDomains: string;
}

/** The saved settings as form fields: plain strings, blank meaning "not set here". */
export function flowcheckFields(settings: FlowcheckOverrides | undefined): FlowcheckFields {
  return {
    enabled: settings?.enabled,
    install: settings?.install ?? "",
    start: settings?.start ?? "",
    readyUrl: settings?.readyUrl ?? "",
    network: settings?.network ?? "",
    allowedDomains: (settings?.allowedDomains ?? []).join(", "),
  };
}

/**
 * What the form saves: only the fields set here, or null when none is, which clears the saved
 * settings. A checkbox choice is sent as an explicit true or false, so it wins over the file.
 */
export function flowcheckPayload(fields: FlowcheckFields): FlowcheckOverrides | null {
  const domains = fields.allowedDomains.split(/[\s,]+/).map((domain) => domain.trim().toLowerCase()).filter(Boolean);
  const payload: FlowcheckOverrides = {
    ...(fields.enabled === undefined ? {} : { enabled: fields.enabled }),
    ...(fields.install.trim() ? { install: fields.install.trim() } : {}),
    ...(fields.start.trim() ? { start: fields.start.trim() } : {}),
    ...(fields.readyUrl.trim() ? { readyUrl: fields.readyUrl.trim() } : {}),
    ...(fields.network ? { network: fields.network } : {}),
    ...(fields.network === "allowlist" ? { allowedDomains: domains } : {}),
  };
  return Object.keys(payload).length > 0 ? payload : null;
}
