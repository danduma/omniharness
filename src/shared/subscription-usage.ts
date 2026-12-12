export const subscriptionProviders = ["codex", "claude", "antigravity"] as const;
export type SubscriptionProvider = typeof subscriptionProviders[number];

export type QuotaWindow = {
  id: string;
  group: string | null;
  minutes: number | null;
  remainingPercent: number | null;
  remainingCount: number | null;
  resetsAt: number | null;
};

export type SubscriptionReading = {
  provider: SubscriptionProvider;
  accountId: string;
  label: string | null;
  identity: string | null;
  plan: string | null;
  windows: QuotaWindow[];
  observedAt: number | null;
  problem: "signIn" | "openAntigravity" | "unavailable" | null;
};

export type SubscriptionResponse = {
  runnerInstanceId: string;
  readings: SubscriptionReading[];
};

export const subscriptionInterval = 5 * 60_000;
