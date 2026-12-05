import test from "node:test";
import assert from "node:assert/strict";

process.env.SUPABASE_URL ||= "https://example.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY ||= "test-service-key";

async function loadModules() {
  const [{ parsePagination }, { generateSlug, extFromMime }, { verifyAdmin }, { supabase }] = await Promise.all([
    import("./routes/comics"),
    import("./routes/admin-comics"),
    import("./middleware/verify-admin"),
    import("./lib/supabase-server"),
  ]);
  return { parsePagination, generateSlug, extFromMime, verifyAdmin, supabase };
}

test("parsePagination clamps invalid and oversized values", async () => {
  const { parsePagination } = await loadModules();
  assert.deepEqual(parsePagination(undefined, undefined), { page: 1, limit: 20, skip: 0 });
  assert.deepEqual(parsePagination("0", "-5"), { page: 1, limit: 20, skip: 0 });
  assert.deepEqual(parsePagination("abc", "999999"), { page: 1, limit: 100, skip: 0 });
  assert.deepEqual(parsePagination("3", "10"), { page: 3, limit: 10, skip: 20 });
});

test("generateSlug formats ASCII titles and falls back for non-ASCII", async () => {
  const { generateSlug } = await loadModules();
  assert.equal(generateSlug("Hello, World!"), "hello-world");
  assert.equal(generateSlug("日本語"), "comic");
  assert.equal(generateSlug("!!!"), "comic");
});

test("extFromMime maps allowed types and rejects others", async () => {
  const { extFromMime } = await loadModules();
  assert.equal(extFromMime("application/pdf"), "pdf");
  assert.equal(extFromMime("image/jpeg"), "jpg");
  assert.equal(extFromMime("image/png"), "png");
  assert.equal(extFromMime("image/svg+xml"), null);
});

function mockRes() {
  const res: any = { statusCode: 200, body: null };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (data: unknown) => {
    res.body = data;
    return res;
  };
  return res;
}

test("verifyAdmin rejects missing header, invalid token, and non-admin", async () => {
  const { verifyAdmin, supabase } = await loadModules();
  process.env.ADMIN_EMAILS = "admin@example.com";
  const origGetUser = supabase.auth.getUser;

  try {
    const res1 = mockRes();
    let nextCalled = false;
    await verifyAdmin({ headers: {} } as any, res1, () => { nextCalled = true; });
    assert.equal(res1.statusCode, 401);
    assert.equal(nextCalled, false);

    (supabase.auth as any).getUser = async () => ({ data: { user: null }, error: new Error("bad") });
    const res2 = mockRes();
    await verifyAdmin({ headers: { authorization: "Bearer bad" } } as any, res2, () => { nextCalled = true; });
    assert.equal(res2.statusCode, 401);

    (supabase.auth as any).getUser = async () => ({ data: { user: { email: "user@example.com" } }, error: null });
    const res3 = mockRes();
    await verifyAdmin({ headers: { authorization: "Bearer ok" } } as any, res3, () => { nextCalled = true; });
    assert.equal(res3.statusCode, 403);

    (supabase.auth as any).getUser = async () => ({ data: { user: { email: "Admin@Example.com" } }, error: null });
    const req4: any = { headers: { authorization: "Bearer ok" } };
    const res4 = mockRes();
    await verifyAdmin(req4, res4, () => { nextCalled = true; });
    assert.equal(nextCalled, true);
    assert.equal(req4.adminEmail, "Admin@Example.com");
  } finally {
    supabase.auth.getUser = origGetUser;
  }
});
