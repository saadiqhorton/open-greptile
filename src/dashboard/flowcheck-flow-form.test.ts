import { describe, expect, it } from "vitest";
import {
  addStep,
  checkLines,
  emptyFlowForm,
  flowFormFromDraft,
  flowLimits,
  formErrorKey,
  moveStep,
  removeStep,
  updateStep,
  validateFlowForm,
} from "./flowcheck-flow-form";
import type { FlowForm } from "./flowcheck-flow-form";

function filledForm(overrides: Partial<FlowForm> = {}): FlowForm {
  return {
    title: "Sign in",
    description: "A visitor signs in and reaches the dashboard.",
    goal: "The dashboard greets the signed-in user.",
    startingPoint: "",
    folder: "",
    steps: [{ id: 1, action: "Open the sign-in page", checks: "The form is visible\nThe button says Sign in" }],
    ...overrides,
  };
}

function stepsOf(count: number): FlowForm["steps"] {
  return Array.from({ length: count }, (_, index) => ({ id: index + 1, action: `Step ${index + 1}`, checks: "" }));
}

describe("validateFlowForm", () => {
  it("builds the draft the worker stores, trimmed, with checks split into lines", () => {
    const result = validateFlowForm(filledForm({
      title: "  Sign in  ",
      startingPoint: "  /login  ",
      steps: [{ id: 1, action: " Open the page ", checks: "  The form is visible \r\n\r\n The button says Sign in\n" }],
    }));
    expect(result).toEqual({
      ok: true,
      draft: {
        title: "Sign in",
        description: "A visitor signs in and reaches the dashboard.",
        goal: "The dashboard greets the signed-in user.",
        startingPoint: "/login",
        steps: [{ action: "Open the page", checks: ["The form is visible", "The button says Sign in"] }],
      },
    });
  });

  it("FLOW-FOLDER draft includes the trimmed folder", () => {
    const result = validateFlowForm(filledForm({ folder: "  Billing  " }));
    expect(result.ok && result.draft.folder).toBe("Billing");
  });

  it("FLOW-FOLDER over-long folder gives an error", () => {
    expect(validateFlowForm(filledForm({ folder: "x".repeat(flowLimits.folder) })).ok).toBe(true);
    expect(validateFlowForm(filledForm({ folder: "x".repeat(flowLimits.folder + 1) }))).toMatchObject({ ok: false, errors: { folder: expect.any(String) } });
  });

  it("leaves starting point out of the draft when it is blank", () => {
    const result = validateFlowForm(filledForm({ startingPoint: "   " }));
    expect(result.ok && "startingPoint" in result.draft).toBe(false);
  });

  it("requires a title, description and goal, and rejects text past each limit", () => {
    expect(validateFlowForm(filledForm({ title: "   " }))).toMatchObject({ ok: false, errors: { title: expect.any(String) } });
    expect(validateFlowForm(filledForm({ description: "" }))).toMatchObject({ ok: false, errors: { description: expect.any(String) } });
    expect(validateFlowForm(filledForm({ goal: " " }))).toMatchObject({ ok: false, errors: { goal: expect.any(String) } });

    expect(validateFlowForm(filledForm({ title: "x".repeat(flowLimits.title) })).ok).toBe(true);
    expect(validateFlowForm(filledForm({ title: "x".repeat(flowLimits.title + 1) }))).toMatchObject({ ok: false, errors: { title: expect.any(String) } });
    expect(validateFlowForm(filledForm({ startingPoint: "x".repeat(flowLimits.startingPoint + 1) }))).toMatchObject({ ok: false, errors: { startingPoint: expect.any(String) } });
  });

  it("accepts 1 and 100 steps and refuses none or more than 100", () => {
    expect(validateFlowForm(filledForm({ steps: stepsOf(1) })).ok).toBe(true);
    expect(validateFlowForm(filledForm({ steps: stepsOf(100) })).ok).toBe(true);
    expect(validateFlowForm(filledForm({ steps: [] }))).toMatchObject({ ok: false, errors: { steps: expect.any(String) } });
    expect(validateFlowForm(filledForm({ steps: stepsOf(101) }))).toMatchObject({ ok: false, errors: { steps: expect.any(String) } });
  });

  it("reports a blank action on its own step and keeps the other fields valid", () => {
    const result = validateFlowForm(filledForm({ steps: [{ id: 4, action: "  ", checks: "" }, { id: 5, action: "Done", checks: "" }] }));
    expect(result).toEqual({ ok: false, errors: { "step:4:action": expect.any(String) } });
  });

  it("allows a check of exactly 500 characters and refuses 501", () => {
    const at = (length: number) => filledForm({ steps: [{ id: 1, action: "Go", checks: "c".repeat(length) }] });
    expect(validateFlowForm(at(flowLimits.check)).ok).toBe(true);
    expect(validateFlowForm(at(flowLimits.check + 1))).toEqual({ ok: false, errors: { "step:1:checks": expect.any(String) } });
  });

  it("allows 20 checks on a step and refuses 21", () => {
    const checks = (count: number) => Array.from({ length: count }, (_, index) => `Check ${index}`).join("\n");
    expect(validateFlowForm(filledForm({ steps: [{ id: 1, action: "Go", checks: checks(20) }] })).ok).toBe(true);
    expect(validateFlowForm(filledForm({ steps: [{ id: 1, action: "Go", checks: checks(21) }] }))).toEqual({ ok: false, errors: { "step:1:checks": expect.any(String) } });
  });

  it("does not change the form it validates", () => {
    const form = filledForm({ title: "  Sign in  " });
    validateFlowForm(form);
    expect(form.title).toBe("  Sign in  ");
  });
});

describe("step editing", () => {
  it("adds a blank step with a new key and refuses past 100", () => {
    const added = addStep(filledForm());
    expect(added.steps).toHaveLength(2);
    expect(added.steps[1]).toEqual({ id: 2, action: "", checks: "" });
    expect(addStep(filledForm({ steps: stepsOf(100) }))).toEqual(filledForm({ steps: stepsOf(100) }));
  });

  it("removes a step but keeps the last one", () => {
    const form = filledForm({ steps: stepsOf(2) });
    expect(removeStep(form, 1).steps.map((step) => step.id)).toEqual([2]);
    expect(removeStep(filledForm({ steps: stepsOf(1) }), 1)).toEqual(filledForm({ steps: stepsOf(1) }));
  });

  it("moves a step one place and does nothing at either end", () => {
    const form = filledForm({ steps: stepsOf(3) });
    expect(moveStep(form, 3, -1).steps.map((step) => step.id)).toEqual([1, 3, 2]);
    expect(moveStep(form, 1, 1).steps.map((step) => step.id)).toEqual([2, 1, 3]);
    expect(moveStep(form, 1, -1)).toBe(form);
    expect(moveStep(form, 3, 1)).toBe(form);
    expect(moveStep(form, 99, 1)).toBe(form);
  });

  it("keeps the typed text of other steps when one step changes", () => {
    const form = filledForm({ steps: stepsOf(2) });
    const updated = updateStep(form, 2, { checks: "Saved" });
    expect(updated.steps).toEqual([{ id: 1, action: "Step 1", checks: "" }, { id: 2, action: "Step 2", checks: "Saved" }]);
  });
});

describe("flowFormFromDraft", () => {
  it("turns a stored journey into a form that validates back to the same draft", () => {
    const draft = {
      title: "Checkout",
      description: "A visitor buys one item.",
      goal: "The order is confirmed.",
      startingPoint: "/cart",
      steps: [
        { action: "Open the cart", checks: ["One item is listed"] },
        { action: "Pay", checks: [] },
      ],
    };
    expect(validateFlowForm(flowFormFromDraft(draft))).toEqual({ ok: true, draft });
  });

  it("starts a new flow with one empty step", () => {
    expect(emptyFlowForm().steps).toEqual([{ id: 1, action: "", checks: "" }]);
  });
});

describe("checkLines", () => {
  it("drops blank lines and trims each check", () => {
    expect(checkLines("  one \n\n two\r\n   \n")).toEqual(["one", "two"]);
  });
});

describe("formErrorKey", () => {
  it("maps worker field paths onto the editor's error keys", () => {
    const form = filledForm({ steps: [{ id: 7, action: "a", checks: "" }, { id: 9, action: "b", checks: "" }] });
    expect(formErrorKey(form, "title")).toBe("title");
    expect(formErrorKey(form, "draft.startingPoint")).toBe("startingPoint");
    expect(formErrorKey(form, "steps")).toBe("steps");
    expect(formErrorKey(form, "steps.1.action")).toBe("step:9:action");
    expect(formErrorKey(form, "steps.0.checks.2")).toBe("step:7:checks");
  });

  it("returns undefined for a path the form does not show", () => {
    const form = filledForm();
    expect(formErrorKey(form, undefined)).toBeUndefined();
    expect(formErrorKey(form, "steps.5.action")).toBeUndefined();
    expect(formErrorKey(form, "origin")).toBeUndefined();
  });
});
