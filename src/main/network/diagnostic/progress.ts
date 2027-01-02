import type { DiagnosticProgressSnapshot, DiagnosticTaskType } from "./types";

export const DIAGNOSTIC_TASK_ORDER: readonly DiagnosticTaskType[] = [
  "NetConnect",
  "NetAuth",
  "NetProxy",
  "Domains",
];

/** Number of fixed phase units that precede the per-domain work. */
export const PHASE_UNIT_COUNT = 3;

function emptyTaskProgress(): DiagnosticProgressSnapshot["taskProgress"] {
  return {
    NetConnect: { finished: false, progress: 0 },
    NetAuth: { finished: false, progress: 0 },
    NetProxy: { finished: false, progress: 0 },
    Domains: { finished: false, progress: 0 },
  };
}

/**
 * Progress state machine for a diagnostic run.
 *
 * The native client counts the three startup phases and every domain/speed
 * unit as equal units of work, so with `unitCount` units the total progress is
 * `(3 + completedUnits) / (3 + unitCount)`. The captured run had 16 domains
 * plus 1 speed unit = 17, giving 20 equal units and totals of 0.05, 0.10,
 * 0.15, then 0.20 … 1. `Domains.progress` is simply `completedUnits / unitCount`.
 */
export class DiagnosticProgressTracker {
  private readonly taskProgress = emptyTaskProgress();
  private currentTask: DiagnosticTaskType = "NetConnect";
  private finishedPhaseUnits = 0;
  private completedUnits = 0;

  constructor(private readonly unitCount: number) {}

  /** Snapshot for the current state. Returned objects are fresh copies. */
  snapshot(): DiagnosticProgressSnapshot {
    const totalUnits = PHASE_UNIT_COUNT + this.unitCount;
    const doneUnits = this.finishedPhaseUnits + this.completedUnits;
    const finished =
      this.unitCount === 0 ? doneUnits === PHASE_UNIT_COUNT : doneUnits === totalUnits;
    const totalProgress = finished ? 1 : this.percentDone();
    return {
      currentTask: { taskType: this.currentTask },
      taskProgress: {
        NetConnect: { ...this.taskProgress.NetConnect },
        NetAuth: { ...this.taskProgress.NetAuth },
        NetProxy: { ...this.taskProgress.NetProxy },
        Domains: { ...this.taskProgress.Domains },
      },
      totalProgress: { finished, progress: totalProgress },
    };
  }

  /**
   * Total progress as a percentage over 100. Each startup phase is worth 5%
   * (0.05) and the whole Domains stage is worth 85% (0.85), split evenly over
   * `unitCount` units. Computing in percentage space reproduces the native
   * client's exact floats (0.2, 0.25, … 0.95, 1) for 17 units.
   */
  private percentDone(): number {
    const phasePercent = Math.min(this.finishedPhaseUnits, PHASE_UNIT_COUNT) * 5;
    const domainsPercent = this.unitCount === 0 ? 0 : (85 * this.completedUnits) / this.unitCount;
    return (phasePercent + domainsPercent) / 100;
  }

  /** Emit the start snapshot of a phase (progress 0, not finished). */
  startPhase(task: DiagnosticTaskType): DiagnosticProgressSnapshot {
    this.currentTask = task;
    this.taskProgress[task] = { finished: false, progress: 0 };
    return this.snapshot();
  }

  /** Emit the completion snapshot of a startup phase. */
  finishPhase(task: DiagnosticTaskType): DiagnosticProgressSnapshot {
    this.currentTask = task;
    this.taskProgress[task] = { finished: true, progress: 1 };
    this.finishedPhaseUnits++;
    return this.snapshot();
  }

  /** Emit a completion snapshot for one domain or speed-test unit. */
  completeUnit(): DiagnosticProgressSnapshot {
    this.currentTask = "Domains";
    this.completedUnits++;
    const done = this.unitCount === 0 ? 1 : this.completedUnits / this.unitCount;
    this.taskProgress.Domains = {
      finished: this.unitCount === 0 || this.completedUnits >= this.unitCount,
      progress: done,
    };
    return this.snapshot();
  }

  /** Final snapshot when all units are done, without changing the counters. */
  complete(): DiagnosticProgressSnapshot {
    this.currentTask = "Domains";
    this.taskProgress.Domains = { finished: true, progress: 1 };
    return {
      currentTask: { taskType: "Domains" },
      taskProgress: {
        NetConnect: { ...this.taskProgress.NetConnect },
        NetAuth: { ...this.taskProgress.NetAuth },
        NetProxy: { ...this.taskProgress.NetProxy },
        Domains: { ...this.taskProgress.Domains },
      },
      totalProgress: { finished: true, progress: 1 },
    };
  }
}
