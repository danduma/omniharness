"use client";

import { FormEvent, type ReactNode } from "react";
import { LoaderCircle, Lock, Smartphone } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { loginShellManager } from "@/components/component-state-managers";
import { useManagerSnapshot } from "@/lib/use-manager-snapshot";
import { t, useI18nSnapshot } from "@/lib/i18n";

interface LoginShellProps {
  error?: string | null;
  configurationError?: string | null;
  isSubmitting?: boolean;
  isRedeemingPair?: boolean;
  pairError?: string | null;
  onSubmit: (password: string) => Promise<void> | void;
  accessory?: ReactNode;
  /**
   * A remote server only accepts browser authorization (the popup), never a
   * password posted from this page, so the accessory's own controls are the
   * whole screen.
   */
  remote?: boolean;
}

export function LoginShell({
  error,
  configurationError,
  isSubmitting = false,
  isRedeemingPair = false,
  pairError,
  onSubmit,
  accessory,
  remote = false,
}: LoginShellProps) {
  useI18nSnapshot();
  const { password } = useManagerSnapshot(loginShellManager);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await onSubmit(password);
  }

  if (remote && accessory) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-background px-4 py-8">
        <div className="rounded-xl border border-border/60 bg-background/90 p-1 shadow-sm">
          {accessory}
        </div>
      </main>
    );
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-[radial-gradient(circle_at_top,_rgba(16,185,129,0.12),_transparent_38%),linear-gradient(180deg,_rgba(248,250,252,1),_rgba(241,245,249,1))] px-4 py-8 dark:bg-[radial-gradient(circle_at_top,_rgba(16,185,129,0.14),_transparent_40%),linear-gradient(180deg,_rgba(24,24,27,1),_rgba(10,10,10,1))]">
      {accessory ? (
        <div className="absolute left-4 top-4 z-20 rounded-xl border border-border/60 bg-background/90 p-1 shadow-sm backdrop-blur">
          {accessory}
        </div>
      ) : null}
      <div className="w-full max-w-sm rounded-[28px] border border-border/60 bg-background/95 p-6 shadow-xl shadow-black/5 backdrop-blur">
        <div className="space-y-3">
          <div className="inline-flex h-11 w-11 items-center justify-center rounded-2xl bg-emerald-500/10 text-emerald-700">
            {isRedeemingPair ? <Smartphone className="h-5 w-5" /> : <Lock className="h-5 w-5" />}
          </div>
          <div className="space-y-1">
            <h1 className="text-xl font-semibold tracking-tight text-foreground">{t("product.name")}</h1>
            <p className="text-sm leading-relaxed text-muted-foreground">
              {isRedeemingPair
                ? t("login.pair.description")
                : t("login.password.description")}
            </p>
          </div>
        </div>

        {isRedeemingPair ? (
          <div className="mt-6 rounded-2xl border border-emerald-500/20 bg-emerald-500/5 p-4 text-sm text-foreground">
            <div className="flex items-center gap-3">
              <LoaderCircle className="h-4 w-4 animate-spin text-emerald-700" />
              <span>{t("login.pair.redeemingCode")}</span>
            </div>
            {pairError ? (
              <div className="mt-3 rounded-xl border border-destructive/20 bg-destructive/5 p-3 text-xs text-destructive">
                {pairError}
              </div>
            ) : null}
          </div>
        ) : configurationError ? (
          <div className="mt-6 rounded-2xl border border-destructive/20 bg-destructive/5 p-4 text-sm text-foreground">
            <div className="font-semibold text-destructive">{t("login.configError.title")}</div>
            <div className="mt-2 leading-relaxed text-muted-foreground">
              {configurationError}
            </div>
          </div>
        ) : (
          <form className="mt-6 space-y-4" onSubmit={handleSubmit}>
            <div className="space-y-2">
              <label className="text-xs font-semibold uppercase tracking-[0.16em] text-muted-foreground" htmlFor="omni-password">
                {t("login.password.label")}
              </label>
              <Input
                id="omni-password"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(event) => loginShellManager.setPassword(event.target.value)}
                placeholder={t("login.password.placeholder")}
                className="h-11 rounded-xl"
              />
            </div>

            {error ? (
              <div className="rounded-xl border border-destructive/20 bg-destructive/5 p-3 text-sm text-destructive">
                {error}
              </div>
            ) : null}

            <Button type="submit" className="h-11 w-full rounded-xl" disabled={Boolean(configurationError) || isSubmitting || password.trim().length === 0}>
              {isSubmitting ? <LoaderCircle className="mr-2 h-4 w-4 animate-spin" /> : null}
              {t("login.submit")}
            </Button>
          </form>
        )}
      </div>
    </main>
  );
}
