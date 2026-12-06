// The throwaway-database guard (tests/helpers/testDb.mjs). Needs no database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { testDbUrl, refusal, parseMongoUrl } from "./helpers/testDb.mjs";

test("unset → null, so the DB suites skip under a plain npm test", () => {
  assert.equal(testDbUrl({}), null);
  assert.equal(testDbUrl({ TEST_DATABASE_URL: "" }), null);
});

test("loopback is a throwaway, whatever the database is called", () => {
  for (const u of ["mongodb://127.0.0.1:41234/gepetel_test", "mongodb://localhost/gepetel", "mongodb://[::1]:27017/x", "mongodb://u:p@127.0.0.1:27017/gepetel?authSource=admin"])
    assert.equal(testDbUrl({ TEST_DATABASE_URL: u }), u, u);
});

test("a remote database whose name ends in _test is allowed", () => {
  const u = "mongodb+srv://user:pass@cluster0.example.mongodb.net/gepetel_test?retryWrites=true";
  assert.equal(testDbUrl({ TEST_DATABASE_URL: u }), u);
});

test("a remote database not named *_test is refused — by throwing, not skipping", () => {
  assert.throws(() => testDbUrl({ TEST_DATABASE_URL: "mongodb+srv://user:pass@cluster0.example.mongodb.net/gepetel" }), /TEST_DATABASE_URL refused/);
  assert.throws(() => testDbUrl({ TEST_DATABASE_URL: "mongodb+srv://user:pass@cluster0.example.mongodb.net/" }), /refused/);
  // A name that merely contains "test" is not the convention.
  assert.throws(() => testDbUrl({ TEST_DATABASE_URL: "mongodb://db.example.com/gepetel_test_backup" }), /refused/);
  // Loopback in one of several hosts isn't loopback.
  assert.throws(() => testDbUrl({ TEST_DATABASE_URL: "mongodb://127.0.0.1:27017,db.example.com:27017/gepetel" }), /refused/);
});

test("the app's own database is refused even when it would otherwise pass", () => {
  const prod = "mongodb://127.0.0.1:27017/gepetel_test";
  assert.throws(() => testDbUrl({ TEST_DATABASE_URL: prod, GEPETEL_DATABASE_URL: prod }), /GEPETEL_DATABASE_URL\b/);
  assert.throws(() => testDbUrl({ TEST_DATABASE_URL: prod, GEPETEL_DATABASE_URL1: prod }), /GEPETEL_DATABASE_URL1/);
  // Same hosts and database, different credentials/options: still the same database.
  assert.throws(() => testDbUrl({
    TEST_DATABASE_URL: "mongodb+srv://other:creds@Cluster0.example.mongodb.net/gepetel_test",
    GEPETEL_DATABASE_URL: "mongodb+srv://user:pass@cluster0.example.mongodb.net/gepetel_test?retryWrites=true",
  }), /same hosts and database/);
  // A different database on the same server is fine.
  assert.equal(testDbUrl({ TEST_DATABASE_URL: "mongodb://localhost/gepetel_test", GEPETEL_DATABASE_URL: "mongodb://localhost/gepetel" }), "mongodb://localhost/gepetel_test");
});

test("not a mongodb URL is refused", () => {
  assert.match(refusal("postgres://localhost/x", {}), /not a mongodb/);
  assert.match(refusal("garbage", {}), /not a mongodb/);
});

test("parseMongoUrl handles credentials, multiple hosts, ports and IPv6", () => {
  assert.deepEqual(parseMongoUrl("mongodb://a:b@H1:1,h2:2/db?x=1"), { scheme: "mongodb", hosts: ["h1", "h2"], db: "db" });
  assert.deepEqual(parseMongoUrl("mongodb://[::1]:27017"), { scheme: "mongodb", hosts: ["[::1]"], db: "" });
  assert.deepEqual(parseMongoUrl("mongodb+srv://u:p%40x@c.example.net/gepetel_test"), { scheme: "mongodb+srv", hosts: ["c.example.net"], db: "gepetel_test" });
});
