import { cx } from "./cx";

// A grey placeholder block shown while data loads. Size it with className,
// e.g. <Skeleton className="h-3 w-40" />.
export function Skeleton({ className }) {
  return <span aria-hidden className={cx("block animate-pulse rounded bg-white/[0.07]", className)} />;
}

// Placeholder rows for a list that is loading.
export function SkeletonRows({ count = 6 }) {
  return (
    <div className="divide-y divide-white/5" aria-busy="true" aria-label="Loading">
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className="flex items-center gap-3 px-4 py-3">
          <span className="h-2 w-2 rounded-full bg-white/10" />
          <Skeleton className="h-3 w-40" />
          <Skeleton className="ml-auto h-3 w-16 bg-white/[0.05]" />
        </div>
      ))}
    </div>
  );
}

// Placeholder boxes for a list of boxed items: evidence, sources.
export function SkeletonCards({ count = 3 }) {
  return (
    <div aria-busy="true" aria-label="Loading">
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className="mb-2 rounded border border-white/10 bg-black/25 p-3">
          <Skeleton className="h-3 w-3/5" />
          <Skeleton className="mt-2 h-2.5 w-2/5 bg-white/[0.05]" />
        </div>
      ))}
    </div>
  );
}
