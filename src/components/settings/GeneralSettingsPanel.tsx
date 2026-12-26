import { LanguageSelect } from "@/components/LanguageSelect";
import { useI18nSnapshot } from "@/lib/i18n";
import { AppearanceSettingsPanel } from "./AppearanceSettingsPanel";
import { CommitWorkflowSettings } from "./CommitWorkflowSettings";
import { NotificationsSettingsPanel } from "./NotificationsSettingsPanel";

interface GeneralSettingsPanelProps {
  settings: Record<string, string>;
  setSetting: (key: string, value: string) => void;
}

export function GeneralSettingsPanel({ settings, setSetting }: GeneralSettingsPanelProps) {
  useI18nSnapshot();

  return (
    <div className="space-y-6">
      <LanguageSelect />
      <AppearanceSettingsPanel />
      <CommitWorkflowSettings settings={settings} setSetting={setSetting} />
      <NotificationsSettingsPanel />
    </div>
  );
}
