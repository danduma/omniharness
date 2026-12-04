# Agent updates must preserve the active installation

**Symptom:** Conversation `d9badf8c3da4` failed before ACP initialization with exit code 127. Reconnect reported that no resumable session existed.

**Root cause:** The background updater ran npm against the live managed Codex installation. npm moved the existing adapter and CLI into retirement directories while registry requests timed out. New worker launches could no longer find the adapter. The updater's timeout could leave that state behind.

**Fix:** Install each replacement into a separate immutable directory, check the adapter syntax and CLI executable, then publish its path through an atomic file rename. The launcher reads that path once for both the adapter and CLI. Keep the legacy root as the fallback for installations without a pointer and keep prior releases available to running workers.

**Evidence:** Installer regression tests launch the existing adapter during successful, failed, and incomplete updates. They verify that only a complete replacement becomes active, and that the next version check reads the selected release.

**Prevention:** Never update executable dependencies in a directory that live processes or new launches still use. Prepare and validate the replacement before changing the active path.
