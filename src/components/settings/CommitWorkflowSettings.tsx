import React from "react";
import { Switch } from "@/components/ui/switch";
import {
  GIT_AUTO_COMMIT_MILESTONES_SETTING,
  GIT_PUSH_ON_COMMIT_SETTING,
  parseBooleanSetting,
  serializeBooleanSetting,
} from "@/lib/commit-workflow";
import { t, useI18nSnapshot } from "@/lib/i18n";

interface CommitWorkflowSettingsProps {
  settings: Record<string, string>;
  setSetting: (key: string, value: string) => void;
}

/** Defaults for new chats: each chat copies these values when it is created. */
export function CommitWorkflowSettings({ settings, setSetting }: CommitWorkflowSettingsProps) {
  useI18nSnapshot();

  const handleAutoCommitChange = (checked: boolean) => {
    setSetting(GIT_AUTO_COMMIT_MILESTONES_SETTING, serializeBooleanSetting(checked));
    // Turning auto-commit off is the master switch, so auto-push goes with it.
    if (!checked) setSetting(GIT_PUSH_ON_COMMIT_SETTING, serializeBooleanSetting(false));
  };

  return (
    <div className="space-y-3">
      <div className="space-y-1">
        <div className="text-sm font-semibold">{t("settings.commitWorkflow.title")}</div>
        <p className="text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]">
          {t("settings.commitWorkflow.description")}
        </p>
      </div>
      <div className="flex items-center gap-4">
        <Switch
          id={GIT_AUTO_COMMIT_MILESTONES_SETTING}
          aria-describedby="auto-commit-help"
          checked={parseBooleanSetting(settings[GIT_AUTO_COMMIT_MILESTONES_SETTING], false)}
          onCheckedChange={handleAutoCommitChange}
        />
        <div className="min-w-0">
          <label htmlFor={GIT_AUTO_COMMIT_MILESTONES_SETTING} className="text-sm font-medium">{t("settings.commitWorkflow.autoCommit")}</label>
          <p id="auto-commit-help" className="text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]">{t("settings.commitWorkflow.autoCommitHelp")}</p>
        </div>
      </div>
      <div className="flex items-center gap-4">
        <Switch
          id={GIT_PUSH_ON_COMMIT_SETTING}
          aria-describedby="auto-push-help"
          checked={parseBooleanSetting(settings[GIT_PUSH_ON_COMMIT_SETTING], false)}
          onCheckedChange={(checked) => setSetting(GIT_PUSH_ON_COMMIT_SETTING, serializeBooleanSetting(checked))}
        />
        <div className="min-w-0">
          <label htmlFor={GIT_PUSH_ON_COMMIT_SETTING} className="text-sm font-medium">{t("settings.commitWorkflow.autoPush")}</label>
          <p id="auto-push-help" className="text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]">{t("settings.commitWorkflow.autoPushHelp")}</p>
        </div>
      </div>
    </div>
  );
}
