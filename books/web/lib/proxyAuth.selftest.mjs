import assert from "node:assert/strict";

const { authorizationPresented, isReviewProxyPath, reviewBearerAuthorized } = await import(
  "./proxyAuth.ts"
);

process.env.BOOKS_API_TOKEN = "review-secret-token";

assert.equal(isReviewProxyPath("/api/proxy/transactions"), true);
assert.equal(isReviewProxyPath("/api/proxy/accounts"), true);
assert.equal(isReviewProxyPath("/api/proxy/transactions/12/decide"), true);
assert.equal(isReviewProxyPath("/api/ingest/finance"), false);
assert.equal(authorizationPresented(null), false);
assert.equal(authorizationPresented("Bearer review-secret-token"), true);

assert.deepEqual(reviewBearerAuthorized(null), { ok: false, status: 401, error: "unauthorized" });
assert.deepEqual(reviewBearerAuthorized("Bearer wrong-token-value"), {
  ok: false,
  status: 401,
  error: "unauthorized",
});
assert.deepEqual(reviewBearerAuthorized("Basic review-secret-token"), {
  ok: false,
  status: 401,
  error: "unauthorized",
});
assert.deepEqual(reviewBearerAuthorized("Bearer review-secret-token"), { ok: true });

process.env.BOOKS_API_TOKEN = "";
assert.deepEqual(reviewBearerAuthorized("Bearer review-secret-token"), {
  ok: false,
  status: 403,
  error: "BOOKS_API_TOKEN is not configured",
});

console.log("proxyAuth selftest ok");
