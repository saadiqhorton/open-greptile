import { describe, expect, it } from "vitest";
import { flowcheckFields, flowcheckPayload } from "./flowcheck-settings";

describe("flowcheckPayload", () => {
  it("clears the saved settings when nothing is set, and leaves the on/off choice to the file", () => {
    expect(flowcheckPayload(flowcheckFields(undefined))).toBeNull();
  });

  it("sends an explicit true once the box is checked, so a file that says false no longer wins", () => {
    expect(flowcheckPayload({ ...flowcheckFields({ enabled: false }), enabled: true })).toEqual({ enabled: true });
    expect(flowcheckPayload({ ...flowcheckFields(undefined), enabled: false })).toEqual({ enabled: false });
  });

  it("trims text, drops blanks and sends domains only for the allowlist network", () => {
    const fields = { ...flowcheckFields(undefined), start: " npm start ", readyUrl: "http://127.0.0.1:3000", install: "  ", network: "allowlist" as const, allowedDomains: "Registry.npmjs.org,  api.example.com " };
    expect(flowcheckPayload(fields)).toEqual({
      start: "npm start", readyUrl: "http://127.0.0.1:3000", network: "allowlist", allowedDomains: ["registry.npmjs.org", "api.example.com"],
    });
    expect(flowcheckPayload({ ...fields, network: "open" })).not.toHaveProperty("allowedDomains");
  });

  it("round-trips saved settings through the form unchanged", () => {
    const saved = { enabled: true, start: "npm start", readyUrl: "http://127.0.0.1:3000", network: "allowlist" as const, allowedDomains: ["a.test", "b.test"] };
    expect(flowcheckPayload(flowcheckFields(saved))).toEqual(saved);
  });
});
