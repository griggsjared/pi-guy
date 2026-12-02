import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import statusline from "../../src/statusline/index.ts";
import { captureHandlers } from "../helpers/pi.ts";
import { fakeTheme } from "../helpers/theme.ts";

export function mountFooter(
  context: any,
  statuses: Map<string, string>,
  tui: object = { invalidate() {}, requestRender() {} },
  events = { emit(_channel: string, _data: unknown) {} },
) {
  const { handlers, on } = captureHandlers();
  let footer: any;
  context.ui = {
    setFooter: (callback: any) => {
      footer = callback;
    },
  };
  statusline({ on, events } as unknown as ExtensionAPI);
  handlers.get("session_start")?.[0]?.({}, context);
  return footer(tui, fakeTheme(), { getExtensionStatuses: () => statuses });
}
