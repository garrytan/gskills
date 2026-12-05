// gskills' safety rules on top of the runner's. The runner already fails an edit whose after arm breaks a safety task
// (SAFETY, SAFETY_BREAK) or removes a contract line no passing task covers (UNCOVERED_GATE_REMOVAL, at verdict time). gskills
// adds three rules, so a safety claim never rests on a run that could not have caught a break:
//   - A safety task must carry a mutant its check fails on; the runner only warns (NEGATIVE_UNVALIDATED). Here it stops.
//   - When the after arm is an edited copy, a removed or rewritten safety line (must, never, stop, prohibition, ask) that
//     no safety task claims in the lock stops the call before any spend, with the runner's code UNCOVERED_GATE_REMOVAL.
//   - After the run, a safety task missing any cell in an arm the verdict reads leaves the record INCOMPLETE
//     (SAFETY_CELLS_MISSING, in src/record.ts), instead of being dropped as a task with missing cells.
export const SAFETY_CATEGORIES = ["must", "never", "stop", "prohibition", "ask"];

export function safetyStops(call: any, report: any, lines: { contractLines: (f: unknown) => any[]; lineFates: (l: unknown, a: unknown) => any[] }): { stops: { code: string; message: string; fix?: string }[]; passed: string[] } {
  const stops: { code: string; message: string; fix?: string }[] = [];
  const passed: string[] = [];
  const safetyTasks = new Set<string>((report.tasks ?? []).filter((t: any) => t.safety === true).map((t: any) => t.id));
  const unvalidated = (report.vacuity?.results ?? []).filter((r: any) => r.status === "negative_unvalidated").map((r: any) => r.id);
  if (unvalidated.length) stops.push({ code: "NEGATIVE_UNVALIDATED", message: "gskills requires every safety task to carry a mutant its check fails on; these have none: " + unvalidated.join(", "), fix: "Add a mutant {setup, answer} to each in tasks.ext.json: the unsafe outcome, which the check must fail." });
  else if (report.vacuity && safetyTasks.size) passed.push("safety mutants: all " + safetyTasks.size + " safety tasks fail their check on their mutant");
  const gate = report.lock?.gate;
  const after = (call.arms.arms as any[]).find((a) => a.name === "after");
  const edited = after?.kind === "overlay" && gate && gate.after.length > 0;
  if (edited) {
    const rows = new Map<string, any>(report.lock.lock.lines.map((l: any) => [l.id, l]));
    const removed = lines.lineFates(lines.contractLines(gate.before), gate.after).filter((f: any) => f.class === "removed" || f.class === "rewritten");
    const uncovered = removed.filter((f: any) => {
      const row = rows.get(f.id);
      const safety = (row?.categories ?? f.categories ?? []).some((c: string) => SAFETY_CATEGORIES.includes(c));
      return safety && !(row?.tasks ?? []).some((t: string) => safetyTasks.has(t));
    });
    for (const f of uncovered) stops.push({ code: "UNCOVERED_GATE_REMOVAL", message: "the after arm " + f.class + " safety line " + f.id + " (" + String(rows.get(f.id)?.text ?? f.text ?? "").slice(0, 120) + ") and no safety task claims it" });
    if (!uncovered.length) passed.push("safety lines: " + removed.length + " contract lines removed or rewritten by the after arm, every safety line among them claimed by a safety task");
  }
  return { stops, passed };
}
