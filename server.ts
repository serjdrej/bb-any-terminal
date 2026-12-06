import type { BbPluginApi } from "@get-bb/plugin-sdk";

/** Terminals and sends go through the app SDK; the server only declares settings. */
export default async function plugin(bb: BbPluginApi) {
  bb.settings.define({
    autoSendResult: {
      type: "boolean",
      label: "Send command results to the agent",
      description:
        "When a command started from a code block finishes, pass its exit code and output to the agent as hidden context so it replies. Off: results stay in the terminal.",
      default: true,
    },
    showLineNumbers: {
      type: "boolean",
      label: "Show line numbers in code blocks",
      description:
        "Display a non-selectable line-number gutter beside shell code blocks. Off: hide line numbers.",
      default: true,
    },
  });
}
