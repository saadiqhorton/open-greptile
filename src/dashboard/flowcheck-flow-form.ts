import type { JourneyDraft } from "../flowcheck/types";

// Limits the worker enforces when it stores a journey (src/flowcheck/journeys/store.ts), so the
// editor reports them before a save is sent.
export const flowLimits = {
  title: 120,
  description: 2000,
  goal: 2000,
  startingPoint: 2000,
  folder: 60,
  action: 1000,
  check: 500,
  checksPerStep: 20,
  steps: 100,
} as const;

export interface FlowFormStep {
  /** Stable key for React and for error keys. Not sent to the worker. */
  id: number;
  action: string;
  /** One check per line. */
  checks: string;
}

export interface FlowForm {
  title: string;
  description: string;
  goal: string;
  startingPoint: string;
  folder: string;
  steps: FlowFormStep[];
}

/** Keys: a field name, "steps", or "step:<id>:action" / "step:<id>:checks". */
export type FlowFormErrors = Record<string, string>;

export type FlowFormResult = { ok: true; draft: JourneyDraft } | { ok: false; errors: FlowFormErrors };

export function emptyFlowForm(): FlowForm {
  return { title: "", description: "", goal: "", startingPoint: "", folder: "", steps: [{ id: 1, action: "", checks: "" }] };
}

export function flowFormFromDraft(draft: JourneyDraft): FlowForm {
  return {
    title: draft.title,
    description: draft.description,
    goal: draft.goal,
    startingPoint: draft.startingPoint ?? "",
    folder: draft.folder ?? "",
    steps: draft.steps.map((step, index) => ({ id: index + 1, action: step.action, checks: step.checks.join("\n") })),
  };
}

/** Lines of a checks box: trimmed, blank lines dropped. */
export function checkLines(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== "");
}

/** Appends a blank step. Refused at the step limit. */
export function addStep(form: FlowForm): FlowForm {
  if (form.steps.length >= flowLimits.steps) return form;
  const id = Math.max(0, ...form.steps.map((step) => step.id)) + 1;
  return { ...form, steps: [...form.steps, { id, action: "", checks: "" }] };
}

/** Removes a step. The last remaining step stays: a journey needs one. */
export function removeStep(form: FlowForm, id: number): FlowForm {
  if (form.steps.length <= 1) return form;
  return { ...form, steps: form.steps.filter((step) => step.id !== id) };
}

/** Swaps a step with its neighbour. Does nothing at either end. */
export function moveStep(form: FlowForm, id: number, direction: -1 | 1): FlowForm {
  const index = form.steps.findIndex((step) => step.id === id);
  const target = index + direction;
  if (index < 0 || target < 0 || target >= form.steps.length) return form;
  const steps = [...form.steps];
  [steps[index], steps[target]] = [steps[target], steps[index]];
  return { ...form, steps };
}

export function updateStep(form: FlowForm, id: number, patch: Partial<Pick<FlowFormStep, "action" | "checks">>): FlowForm {
  return { ...form, steps: form.steps.map((step) => (step.id === id ? { ...step, ...patch } : step)) };
}

/** Validates the form and builds the draft the worker stores. Text is trimmed as the worker trims it. */
export function validateFlowForm(form: FlowForm): FlowFormResult {
  const errors: FlowFormErrors = {};
  const title = form.title.trim();
  const description = form.description.trim();
  const goal = form.goal.trim();
  const startingPoint = form.startingPoint.trim();
  const folder = form.folder.trim();

  if (title === "") errors.title = "Enter a title.";
  else if (title.length > flowLimits.title) errors.title = `Use ${flowLimits.title} characters or fewer.`;
  if (description === "") errors.description = "Describe what the flow covers.";
  else if (description.length > flowLimits.description) errors.description = `Use ${flowLimits.description} characters or fewer.`;
  if (goal === "") errors.goal = "Say what a passing run shows.";
  else if (goal.length > flowLimits.goal) errors.goal = `Use ${flowLimits.goal} characters or fewer.`;
  if (startingPoint.length > flowLimits.startingPoint) errors.startingPoint = `Use ${flowLimits.startingPoint} characters or fewer.`;
  if (folder.length > flowLimits.folder) errors.folder = `Use ${flowLimits.folder} characters or fewer.`;

  if (form.steps.length < 1 || form.steps.length > flowLimits.steps) errors.steps = `Use 1 to ${flowLimits.steps} steps.`;

  const steps = form.steps.map((step) => {
    const action = step.action.trim();
    const checks = checkLines(step.checks);
    if (action === "") errors[`step:${step.id}:action`] = "Describe what to do in this step.";
    else if (action.length > flowLimits.action) errors[`step:${step.id}:action`] = `Use ${flowLimits.action} characters or fewer.`;
    if (checks.length > flowLimits.checksPerStep) errors[`step:${step.id}:checks`] = `Use ${flowLimits.checksPerStep} checks or fewer for a step.`;
    else if (checks.some((check) => check.length > flowLimits.check)) errors[`step:${step.id}:checks`] = `Keep each check to ${flowLimits.check} characters or fewer.`;
    return { action, checks };
  });

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    draft: {
      title,
      description,
      goal,
      ...(startingPoint === "" ? {} : { startingPoint }),
      ...(folder === "" ? {} : { folder }),
      steps,
    },
  };
}

/**
 * Maps a field path from a worker error (for example "steps.1.checks.0" or "title") to the key
 * the editor shows the message under. Undefined when the path is not a field of this form.
 */
export function formErrorKey(form: FlowForm, field: string | undefined): string | undefined {
  if (!field) return undefined;
  const top = /(?:^|\.)(title|description|goal|startingPoint|folder)$/.exec(field);
  if (top) return top[1];
  if (/(?:^|\.)steps$/.test(field)) return "steps";
  const step = /(?:^|\.)steps\.(\d+)\.(action|checks)(?:\.\d+)?$/.exec(field);
  if (step) {
    const target = form.steps[Number(step[1])];
    return target ? `step:${target.id}:${step[2]}` : undefined;
  }
  return undefined;
}
