import assert from "node:assert/strict";
import { test } from "node:test";
import { anonymousClaimError } from "./auth.js";

const body = (code: string, message = "m") => ({ error: { code, message } });

test("a link that does not allow an anonymous claim says to give an email", () => {
  assert.match(anonymousClaimError(body("creator_share_anonymous_unavailable"), 403), /--email <address>/);
});

test("a spent or unknown link says to ask for a new one", () => {
  assert.match(anonymousClaimError(body("creator_share_link_unavailable"), 404), /new one/);
});

test("a busy network says to wait or use an email", () => {
  assert.match(anonymousClaimError(body("rate_limited"), 429), /Wait a while/);
});

test("any other server message is kept and ends as a sentence", () => {
  assert.equal(anonymousClaimError(body("x", "Something broke"), 500), "Something broke.");
  assert.match(anonymousClaimError(null, 502), /HTTP 502/);
});
