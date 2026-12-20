"use strict";

const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { delegatedOperationsOf } = require("../routes/api/utils/delegatedOperations");
const { withClaim } = require("../routes/api/utils/consentRoute");

const later = () => Math.floor(Date.now() / 1000) + 3600;
const ALREADY_DONE = /already carried out in another window/;

const ledger = (initial = {}) => {
  const store = { file: JSON.parse(JSON.stringify(initial)), saves: 0 };
  const api = {
    loadDelegatedOperations: async () => JSON.parse(JSON.stringify(store.file)),
    saveDelegatedOperations: async (operations) => {
      store.saves += 1;
      store.file = JSON.parse(JSON.stringify(operations));
    },
  };
  return { store, operations: delegatedOperationsOf(api) };
};

const step = (operations, requestHash, name, user, keepAnswer = false) => () => ({
  consume() {},
  release() {},
  reserve: () => operations.reserve(requestHash, later(), name, user, keepAnswer),
});

describe("delegated requests are carried out once", function () {
  it("runs a step once, whatever window asks again", async function () {
    const { operations } = ledger();
    let runs = 0;
    const run = async () => {
      runs += 1;
      return "txid";
    };

    assert.strictEqual(await withClaim(step(operations, "r1", "identity-update", "alice"), run), "txid");
    await assert.rejects(withClaim(step(operations, "r1", "identity-update", "alice"), run), ALREADY_DONE);
    assert.strictEqual(runs, 1);
  });

  it("refuses the same request for another identity", async function () {
    const { operations } = ledger();
    await withClaim(step(operations, "r1", "identity-update", "alice"), async () => "txid");

    await assert.rejects(
      withClaim(step(operations, "r1", "invoice", "bob"), async () => "paid"),
      /already started with another identity/
    );
  });

  it("lets a step that failed run again", async function () {
    const { operations } = ledger();
    const fail = async () => {
      throw new Error("daemon said no");
    };

    await assert.rejects(withClaim(step(operations, "r1", "invoice", "alice"), fail), /daemon said no/);
    assert.strictEqual(await withClaim(step(operations, "r1", "invoice", "alice"), async () => "paid"), "paid");
  });

  it("keeps the signed reply and refuses to sign another", async function () {
    const { operations } = ledger();

    await withClaim(step(operations, "r1", "response", "alice", true), async () => "cafe");
    assert.strictEqual(await operations.responseOf("r1"), "cafe");
    await assert.rejects(
      withClaim(step(operations, "r1", "response", "alice", true), async () => "beef"),
      ALREADY_DONE
    );
    assert.strictEqual(await operations.responseOf("r1"), "cafe");
  });

  it("forgets requests once they expire", async function () {
    const { operations, store } = ledger({
      old: { user: "alice", expiresAt: 1, steps: { a: true }, response: "aa" },
    });

    assert.strictEqual(await operations.responseOf("old"), null);
    assert.deepStrictEqual(store.file, {});
  });

  it("does not write the file when nothing changed", async function () {
    const { operations, store } = ledger();
    await withClaim(step(operations, "r1", "response", "alice", true), async () => "cafe");
    const saves = store.saves;

    await operations.responseOf("r1");
    await operations.responseOf("r2");
    assert.strictEqual(store.saves, saves);
  });

  it("refuses a new request when too many are open", async function () {
    const open = Object.fromEntries(
      Array.from({ length: 1000 }, (_, index) => [`r${index}`, { expiresAt: later(), steps: { a: true } }])
    );
    const { operations } = ledger(open);

    await assert.rejects(
      withClaim(step(operations, "new", "invoice", "alice"), async () => "paid"),
      /Too many app requests are still open/
    );
    assert.strictEqual(await withClaim(step(operations, "r1", "invoice", "alice"), async () => "paid"), "paid");
  });

  it("stores only a hash of each step", async function () {
    const { operations, store } = ledger();
    await withClaim(step(operations, "r1", "identity-update:aabb", "alice"), async () => "txid");

    assert.deepStrictEqual(Object.keys(store.file.r1.steps).map((key) => key.length), [64]);
    assert.strictEqual(JSON.stringify(store.file).includes("identity-update"), false);
  });

  it("runs a claim without a reservation as before", async function () {
    let consumed;
    const claim = () => ({ consume: (answer) => (consumed = answer), release() {} });
    const result = await withClaim(claim, async () => ({ txid: "t" }), (done) => done.txid);

    assert.deepStrictEqual(result, { txid: "t" });
    assert.strictEqual(consumed, "t");
  });
});
