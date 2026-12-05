/** Declare raw text input for Pi providers that support custom tools. */

import type { Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";

export const RECONSTRUCT_TOOL = "reconstruct";

export const freeformInput = {
  // Pi maps raw text to this field and uses the schema on other providers.
  parameters: Type.Object({ input: Type.String() }),
  constrainedSampling: {
    type: "grammar",
    // Accept multiline text; the Edit-Script parser validates the operations.
    variants: { openai_lark: String.raw`start: /[\s\S]+/` },
  },
} satisfies Pick<Tool, "parameters" | "constrainedSampling">;
