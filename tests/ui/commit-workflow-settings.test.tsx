import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, test, vi } from "vitest";
import { CommitWorkflowSettings } from "@/components/settings/CommitWorkflowSettings";
import { GIT_AUTO_COMMIT_MILESTONES_SETTING, GIT_PUSH_ON_COMMIT_SETTING } from "@/lib/commit-workflow";

type SwitchProps = { id: string; checked: boolean; onCheckedChange: (checked: boolean) => void };
const switches = vi.hoisted(() => new Map<string, SwitchProps>());

vi.mock("@/components/ui/switch", () => ({
  Switch: (props: SwitchProps) => {
    switches.set(props.id, props);
    return null;
  },
}));

beforeEach(() => switches.clear());

function render(commit: string, push: string) {
  const setSetting = vi.fn();
  renderToStaticMarkup(
    <CommitWorkflowSettings
      settings={{ [GIT_AUTO_COMMIT_MILESTONES_SETTING]: commit, [GIT_PUSH_ON_COMMIT_SETTING]: push }}
      setSetting={setSetting}
    />,
  );
  return {
    setSetting,
    commit: switches.get(GIT_AUTO_COMMIT_MILESTONES_SETTING)!,
    push: switches.get(GIT_PUSH_ON_COMMIT_SETTING)!,
  };
}

test("turning auto-commit off also turns auto-push off", () => {
  const { setSetting, commit, push } = render("true", "true");
  expect([commit.checked, push.checked]).toEqual([true, true]);
  commit.onCheckedChange(false);
  expect(setSetting.mock.calls).toEqual([
    [GIT_AUTO_COMMIT_MILESTONES_SETTING, "false"],
    [GIT_PUSH_ON_COMMIT_SETTING, "false"],
  ]);
});

test("turning auto-commit on never enables pushing", () => {
  const { setSetting, commit, push } = render("false", "false");
  expect([commit.checked, push.checked]).toEqual([false, false]);
  commit.onCheckedChange(true);
  expect(setSetting.mock.calls).toEqual([[GIT_AUTO_COMMIT_MILESTONES_SETTING, "true"]]);
});
