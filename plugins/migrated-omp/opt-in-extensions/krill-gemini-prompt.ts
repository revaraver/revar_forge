import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.on("before_provider_request", event => {
    // Rewrite this known provider fingerprint for every transport.
    const payload: unknown = event.payload;
    if (
      !payload ||
      typeof payload !== "object" ||
      !("instructions" in payload) ||
      typeof payload.instructions !== "string"
    ) {
      return;
    }

    // Keep the RFC 2119 meaning while avoiding the provider fingerprint.
    const instructions = payload.instructions.replace(
      /^RFC 2119 keywords:/m,
      "RFC 2119 convention keywords:",
    );
    if (instructions === payload.instructions) return;

    return { ...payload, instructions };
  });
}
