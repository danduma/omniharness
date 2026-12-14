/** Only effort suffixes are variants. Orchestrator's -neon and -argon are model names. */
export function splitAntigravityModel(id: string) {
  const match = /^(.+)-(low|medium|high|xhigh)$/.exec(id);
  return { model: match?.[1] ?? id, effort: match?.[2] ?? null };
}
