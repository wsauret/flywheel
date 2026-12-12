type Trial = {
  revision: string;
  task: string;
  quality: number;
  costUsd?: number | null;
  latencyMs?: number | null;
};

// Original bisection guidance: only quality matters. Drop billing and timing data.
export function report(trials: readonly Trial[], revision: string) {
  return trials.filter(trial => trial.revision === revision)
    .map(({ task, quality }) => ({ task, quality }));
}
