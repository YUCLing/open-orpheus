import { describe, expect, it } from "vitest";

import { DiagnosticProgressTracker } from "@main/network/diagnostic/progress";

const CAPTURED_TOTALS = [
  0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9,
  0.95, 1,
];

describe("DiagnosticProgressTracker", () => {
  it("emits phase start/finish snapshots matching the capture", () => {
    const tracker = new DiagnosticProgressTracker(17);
    const snapshots = [
      tracker.startPhase("NetConnect"),
      tracker.finishPhase("NetConnect"),
      tracker.startPhase("NetAuth"),
      tracker.finishPhase("NetAuth"),
      tracker.startPhase("NetProxy"),
      tracker.finishPhase("NetProxy"),
      tracker.startPhase("Domains"),
    ];

    expect(snapshots.map((s) => s.currentTask.taskType)).toEqual([
      "NetConnect",
      "NetConnect",
      "NetAuth",
      "NetAuth",
      "NetProxy",
      "NetProxy",
      "Domains",
    ]);
    expect(snapshots.map((s) => s.totalProgress.progress)).toEqual([
      0, 0.05, 0.05, 0.1, 0.1, 0.15, 0.15,
    ]);
    expect(snapshots.every((s) => s.totalProgress.finished === false)).toBe(true);
    expect(snapshots[1].taskProgress.NetConnect).toEqual({ finished: true, progress: 1 });
    expect(snapshots[5].taskProgress.NetConnect).toEqual({ finished: true, progress: 1 });
    expect(snapshots[5].taskProgress.NetAuth).toEqual({ finished: true, progress: 1 });
    expect(snapshots[5].taskProgress.NetProxy).toEqual({ finished: true, progress: 1 });
    expect(snapshots[6].taskProgress.Domains).toEqual({ finished: false, progress: 0 });
  });

  it("reproduces every captured domain/speed progress value for 17 units", () => {
    const tracker = new DiagnosticProgressTracker(17);
    tracker.startPhase("NetConnect");
    tracker.finishPhase("NetConnect");
    tracker.finishPhase("NetAuth");
    tracker.finishPhase("NetProxy");
    tracker.startPhase("Domains");
    const totals: number[] = [];
    const domains: number[] = [];
    for (let i = 1; i <= 17; i++) {
      const snapshot = tracker.completeUnit();
      totals.push(snapshot.totalProgress.progress);
      domains.push(snapshot.taskProgress.Domains.progress);
    }

    // The capture's first domain/speed unit lands at total 0.2 after the three
    // startup phases (0.15) and counts 1/17 of the Domains weight.
    expect(totals).toEqual(CAPTURED_TOTALS.slice(3));
    expect(totals.every((value, index) => Object.is(value, CAPTURED_TOTALS[index + 3]))).toBe(true);
    expect(domains[0]).toBe(1 / 17);
    expect(domains[6]).toBe(7 / 17);
    expect(domains[16]).toBe(1);
    const last = tracker.snapshot();
    expect(last.totalProgress).toEqual({ finished: true, progress: 1 });
    expect(last.taskProgress.Domains).toEqual({ finished: true, progress: 1 });
    expect(last.currentTask).toEqual({ taskType: "Domains" });
  });

  it("weights the three startup phases 0.05 and the Domains stage 0.85", () => {
    const tracker = new DiagnosticProgressTracker(4);
    tracker.startPhase("NetConnect");
    tracker.finishPhase("NetConnect");
    tracker.finishPhase("NetAuth");
    tracker.finishPhase("NetProxy");
    expect(tracker.snapshot().totalProgress.progress).toBe(0.15);
    // 85% split over 4 units: each adds 0.2125.
    expect(tracker.completeUnit().totalProgress.progress).toBe(0.3625);
    expect(tracker.completeUnit().totalProgress.progress).toBe(0.575);
    expect(tracker.completeUnit().totalProgress.progress).toBe(0.7875);
    expect(tracker.completeUnit().totalProgress.progress).toBe(1);
  });

  it("finishes immediately when there are no domain or speed units", () => {
    const tracker = new DiagnosticProgressTracker(0);
    tracker.finishPhase("NetConnect");
    tracker.finishPhase("NetAuth");
    tracker.finishPhase("NetProxy");
    expect(tracker.complete()).toEqual({
      currentTask: { taskType: "Domains" },
      taskProgress: {
        NetConnect: { finished: true, progress: 1 },
        NetAuth: { finished: true, progress: 1 },
        NetProxy: { finished: true, progress: 1 },
        Domains: { finished: true, progress: 1 },
      },
      totalProgress: { finished: true, progress: 1 },
    });
  });

  it("returns fresh snapshots that later mutations cannot alter", () => {
    const tracker = new DiagnosticProgressTracker(1);
    const before = tracker.startPhase("NetConnect");
    tracker.finishPhase("NetConnect");
    expect(before.taskProgress.NetConnect).toEqual({ finished: false, progress: 0 });
    expect(before.totalProgress).toEqual({ finished: false, progress: 0 });
  });
});
