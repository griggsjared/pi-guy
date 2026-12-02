import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";

export const CONTEXT_FILES_EVENT = "context:files";

export interface ContextFilesEvent {
  source: string;
  paths: string[];
}

export const SUBAGENT_PROFILE_PICKER_EVENT = "subagents:open-profile-picker";

export interface SubagentProfilePickerRequest {
  ctx: ExtensionContext;
}

export const PROVIDER_USAGE_REQUEST_EVENT = "provider-usage:request";

export interface ProviderUsageRequest {
  provider: string;
  theme: Pick<Theme, "fg">;
  // Receives themed display text, or undefined when the provider is unsupported, no session is active, or usage is unknown.
  reply: (text: string | undefined) => void;
}
