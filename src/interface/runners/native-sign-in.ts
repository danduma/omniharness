import type { RunnerCredentialStore } from "./RunnerCredentialStore";
import type { RunnerProfileStore } from "./RunnerProfileStore";
import type { RunnerRegistry } from "./RunnerRegistry";

/** Signs a native app in to a saved server and makes that server the active one. */
export async function signInNatively(
  context: {
    registry: Pick<RunnerRegistry, "switchActive">;
    profileStore: Pick<RunnerProfileStore, "getProfile" | "attachCredential">;
    credentialStore: Pick<RunnerCredentialStore, "authorizeNative" | "clear">;
  },
  input: { profileId: string; password: string; clientLabel: string },
) {
  const profile = context.profileStore.getProfile(input.profileId);
  if (!profile || !context.credentialStore.authorizeNative) {
    throw { code: "runner.error.generic" };
  }
  const handle = await context.credentialStore.authorizeNative({
    profileId: profile.id,
    origin: profile.baseUrl,
    runnerInstanceId: profile.runnerInstanceId,
    password: input.password,
    clientLabel: input.clientLabel,
  });
  if (profile.credentialRef) {
    await context.credentialStore.clear(profile.credentialRef);
  }
  await context.profileStore.attachCredential(profile.id, handle);
  context.registry.switchActive(profile.id);
}
