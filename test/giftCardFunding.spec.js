"use strict";

const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { ROOT_SYSTEM_ID } = require("../routes/api/utils/constants/dev_options");
const {
  broadcastGiftCardFunding,
  getGiftCardFundingTopups,
} = require("../routes/api/native/verusid/generic/fundSpendableKey");
const {
  SPENDABLE_KEY_CLAIM_FEE_SATS,
  SPENDABLE_KEY_CLAIM_NON_NATIVE_FEE_SATS,
  selectUtxosForAmount,
} = require("../routes/api/native/verusid/generic/spendableKeyHelpers");

const TOKEN_ID = "i5f5njYtso65186mo5WHMkRme9YG6hrZE2";
const native = (satoshis) => ({ currencyId: ROOT_SYSTEM_ID, currency: "VRSCTEST", satoshis });
const token = (satoshis) => ({ currencyId: TOKEN_ID, currency: "TOKEN", satoshis });
const ids = (count) => Array.from({ length: count }, (_, i) => ({ identityAddress: `i${i}` }));
const sats = (topups) => topups.map((topup) => topup.satoshis);
const utxo = (satoshis, index) => ({ txid: "ab".repeat(32), outputIndex: index, satoshis });

describe("gift card funding", function () {
  it("adds one claim fee output for each identity", function () {
    for (const count of [1, 2, 10]) {
      const topups = getGiftCardFundingTopups([], ids(count));
      assert.deepEqual(sats(topups), Array(count).fill(SPENDABLE_KEY_CLAIM_FEE_SATS));
      assert.ok(topups.every((topup) => topup.currencyId === ROOT_SYSTEM_ID));
    }
  });

  it("needs no top-up for a native gift above the claim fee", function () {
    assert.deepEqual(getGiftCardFundingTopups([native(100000000n)], []), []);
    assert.equal(getGiftCardFundingTopups([native(100000000n)], ids(3)).length, 3);
  });

  it("refuses a native-only gift that the claim fee would use up", function () {
    for (const gift of [5000n, SPENDABLE_KEY_CLAIM_FEE_SATS]) {
      assert.throws(() => getGiftCardFundingTopups([native(gift)], []), /must be more than 0.0001/);
    }
    assert.equal(getGiftCardFundingTopups([native(15000n)], ids(1)).length, 1);
  });

  it("tops a token gift's native coins up to the token sweep fee", function () {
    assert.deepEqual(sats(getGiftCardFundingTopups([token(500n)], [])), [
      SPENDABLE_KEY_CLAIM_NON_NATIVE_FEE_SATS,
    ]);
    assert.deepEqual(sats(getGiftCardFundingTopups([token(500n), native(5000n)], [])), [
      SPENDABLE_KEY_CLAIM_NON_NATIVE_FEE_SATS - 5000n,
    ]);
    assert.deepEqual(sats(getGiftCardFundingTopups([token(500n), native(30000n)], ids(2))), [
      SPENDABLE_KEY_CLAIM_FEE_SATS,
      SPENDABLE_KEY_CLAIM_FEE_SATS,
    ]);
  });
});

describe("gift card funding broadcast", function () {
  const fund = (operationStatus) =>
    broadcastGiftCardFunding(
      {
        native: {
          sendcurrency: async () => "opid-fund",
          callDaemon: async (chain, method) => {
            assert.equal(method, "z_getoperationstatus");
            return operationStatus();
          },
        },
      },
      { funds: [native(100000000n)], topups: [], identities: [] },
      "RBKBg2ceBN1JS9srLgWpQXEE9ojNBt7dBF"
    );

  it("names the operation to check when the funds may be on their way", async function () {
    await assert.rejects(
      fund(() => {
        throw new Error("daemon not answering");
      }),
      /sent but are not confirmed yet \(operation opid-fund\)/
    );
  });

  it("keeps the daemon's error when the operation failed and sent nothing", async function () {
    await assert.rejects(
      fund(() => [{ status: "failed", error: { message: "insufficient funds" } }]),
      /^Error: insufficient funds$/
    );
  });
});

describe("claim fee UTXOs", function () {
  it("spends the smallest UTXOs first, whatever order they are listed in", function () {
    const utxos = [utxo(500000, 0), utxo(10000, 1), utxo(20000, 2)];
    assert.deepEqual(selectUtxosForAmount(utxos, 10000n), [utxos[1]]);
    assert.deepEqual(selectUtxosForAmount(utxos, 15000n), [utxos[1], utxos[2]]);
  });

  it("adds a small gift to the fee output, so nothing too small to sweep is left", function () {
    const utxos = [utxo(10000, 0), utxo(3000, 1)];
    assert.deepEqual(selectUtxosForAmount(utxos, 10000n), [utxos[1], utxos[0]]);
  });

  it("returns null when the UTXOs cannot cover the fee", function () {
    assert.strictEqual(selectUtxosForAmount([utxo(4000, 0), utxo(5000, 1)], 10000n), null);
  });
});
