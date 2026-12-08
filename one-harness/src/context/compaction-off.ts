// Pi extension: cancels every compaction (manual, threshold and overflow recovery).
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.on("session_before_compact", () => ({ cancel: true }));
}
