import assert from "node:assert/strict";
import test from "node:test";
import { parseFrelySkillIdentity } from "./frely-identity.js";

test("a declared Frely identity parses, with stable as the default channel", () => {
  assert.deepEqual(
    parseFrelySkillIdentity("---\nname: review\nmetadata:\n  frely:\n    ref: ada/review\n---\n# Review\n"),
    { ref: "ada/review", username: "ada", slug: "review", channel: "stable" },
  );
  assert.deepEqual(
    parseFrelySkillIdentity("---\nname: review\nmetadata:\n  frely: { ref: ada/review, channel: beta }\n---\n"),
    { ref: "ada/review", username: "ada", slug: "review", channel: "beta" },
  );
});

test("no declaration is null; a malformed one is an error", () => {
  assert.equal(parseFrelySkillIdentity("# no frontmatter\n"), null);
  assert.equal(parseFrelySkillIdentity("---\nname: review\n---\n"), null);
  assert.equal(parseFrelySkillIdentity("---\nname: review\nmetadata: { other: 1 }\n---\n"), null);
  assert.throws(() => parseFrelySkillIdentity("---\nmetadata:\n  frely:\n    channel: beta\n---\n"), /metadata\.frely\.ref/u);
  assert.throws(() => parseFrelySkillIdentity("---\nmetadata:\n  frely: { ref: review }\n---\n"), /username\/skill-name/u);
  assert.throws(() => parseFrelySkillIdentity("---\nmetadata:\n  frely: { ref: ada/Review }\n---\n"), /username\/skill-name/u);
  assert.throws(() => parseFrelySkillIdentity("---\nmetadata:\n  frely: { ref: ada/review, channel: nightly }\n---\n"), /stable or beta/u);
  assert.throws(() => parseFrelySkillIdentity("---\nmetadata:\n  frely: { ref: ada/review, token: x }\n---\n"), /not a Frely identity field/u);
});
