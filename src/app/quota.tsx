// A client's plan usage limits (5 hours, week) as rings with the percent used,
// shown in the chat header's context menu.
import { useCallback, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { ChatClient, ChatQuota } from "../shared/contract";
import type { rpcContract } from "../server";
import { errorMessage } from "../shared/text";
import { cn } from "@/lib/utils";

/** The quota, loaded when `load` is called (the menu opens). */
export function useQuota(client: ChatClient) {
  const rpc = useRpc<typeof rpcContract>();
  const [quota, setQuota] = useState<{ state: "idle" } | { state: "loading" } | { state: "ready"; quota: ChatQuota } | { state: "failed"; error: string }>({ state: "idle" });
  const load = useCallback(() => {
    setQuota((current) => (current.state === "ready" ? current : { state: "loading" }));
    rpc.call("chat_quota", { client }).then(
      (loaded) => setQuota({ state: "ready", quota: loaded }),
      (cause: unknown) => setQuota({ state: "failed", error: errorMessage(cause) }),
    );
  }, [rpc, client]);
  return { quota, load };
}

/** "Resets in 2 h 10 min" / "Resets Mon 14:00". */
export function resetLabel(at: number, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((at - now) / 60_000));
  if (minutes < 60) return `Resets in ${minutes} min`;
  if (minutes < 24 * 60) return `Resets in ${Math.floor(minutes / 60)} h${minutes % 60 === 0 ? "" : ` ${minutes % 60} min`}`;
  return `Resets ${new Date(at).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" })}`;
}

const RADIUS = 15;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

/** One window: a ring filled to the percent used, the percent inside, the window's name and reset below. */
export function QuotaRing({ label, usedPercent, resetsAt }: { label: string; usedPercent: number; resetsAt: number | null }) {
  const used = Math.min(100, Math.max(0, usedPercent));
  const reset = resetsAt === null ? null : resetLabel(resetsAt);
  return (
    <div className="flex w-20 flex-col items-center gap-0.5" role="meter" aria-label={`${label}: ${Math.round(used)}% used`} aria-valuenow={used} aria-valuemin={0} aria-valuemax={100} title={reset ?? undefined}>
      <svg viewBox="0 0 40 40" className="size-11" aria-hidden>
        <circle cx="20" cy="20" r={RADIUS} fill="none" strokeWidth="4" className="stroke-muted" />
        <circle
          cx="20"
          cy="20"
          r={RADIUS}
          fill="none"
          strokeWidth="4"
          strokeLinecap="round"
          strokeDasharray={CIRCUMFERENCE}
          strokeDashoffset={CIRCUMFERENCE * (1 - used / 100)}
          // The ring fills clockwise from the top.
          transform="rotate(-90 20 20)"
          className={cn(used >= 90 ? "stroke-destructive" : used >= 75 ? "stroke-amber-500" : "stroke-primary")}
        />
        <text x="20" y="20" textAnchor="middle" dominantBaseline="central" className="fill-foreground text-[10px] font-medium">
          {Math.round(used)}%
        </text>
      </svg>
      <span className="text-xs font-medium">{label}</span>
      {reset === null ? null : <span className="text-center text-[10px] leading-tight text-muted-foreground">{reset}</span>}
    </div>
  );
}

/** The quota section of the header menu. */
export function QuotaRings({ quota, clientLabel }: { quota: ReturnType<typeof useQuota>["quota"]; clientLabel: string }) {
  return (
    <div className="px-2 py-1.5" aria-label={`${clientLabel} usage limits`}>
      <p className="mb-1 text-xs text-muted-foreground">{clientLabel} usage limits</p>
      {quota.state === "loading" || quota.state === "idle" ? <p className="text-xs text-muted-foreground">Loading…</p> : null}
      {quota.state === "failed" ? <p className="text-xs text-destructive">Could not read the limits: {quota.error}</p> : null}
      {quota.state === "ready" ? (
        quota.quota.windows.length === 0 ? (
          <p className="text-xs text-muted-foreground">{quota.quota.note ?? "No limits reported"}</p>
        ) : (
          <div className="flex gap-2">
            {quota.quota.windows.map((window) => (
              <QuotaRing key={window.label} {...window} />
            ))}
          </div>
        )
      ) : null}
    </div>
  );
}
