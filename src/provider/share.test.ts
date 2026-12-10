import assert from "node:assert/strict";
import test from "node:test";
import type { LocalProviderBinding } from "./state.js";
import { providerConfigureUrl, providerNeedsKeyHint, resumableProvider } from "./share.js";

const binding = (patch: Partial<LocalProviderBinding>): LocalProviderBinding => ({ providerId: `prv_${"a".repeat(24)}`, name: "n", driver: "openai-compatible", baseUrl: "http://127.0.0.1:8080/v1", providerBaseUrl: "https://x.test/local-provider/v1", models: [], createdAt: new Date().toISOString(), ...patch });

test("the key is typed on the Provider's own page of Frely, never here", () => {
  assert.equal(providerConfigureUrl(`prv_${"a".repeat(24)}`, "https://x.test"), `https://x.test/user/create/providers?provider=prv_${"a".repeat(24)}`);
  assert.match(providerNeedsKeyHint(`prv_${"a".repeat(24)}`, "https://x.test"), /^Provider prv_a+ is prepared\. Set its API key in Frely to enable it: https:\/\/x\.test\/user\/create\/providers\?provider=prv_a+$/);
});

test("only an older CLI's unfinished binding for the same address is resumed; one shared without models for another address is not", () => {
  const pending = binding({ pending: true, baseUrl: "http://127.0.0.1:8001/v1" });
  assert.equal(resumableProvider([binding({}), pending], "http://127.0.0.1:8001/v1"), pending);
  assert.equal(resumableProvider([binding({}), pending], "http://127.0.0.1:8080/v1"), undefined);
  assert.equal(resumableProvider([binding({}), pending], "http://127.0.0.1:11434/v1"), undefined);
});
