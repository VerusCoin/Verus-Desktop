module.exports = (api) => {
  /**
   * Updates an identity using the `jsonidentity` and optional parameters.
   * Internal only: callers go through gated routes (/native/update_id,
   * execute_identity_update_request, fund_spendable_key) that check what is updated.
   * 
   * @param {String} coin The chainTicker of the coin to make the call on
   * @param {String} jsonidentity The new definition of the identity
   * @param {Boolean} [returntx] If true, the transaction is signed by this wallet and returned
   * @param {Boolean} [tokenupdate] If true and a tokenized ID control token exists, uses the token to perform the update
   * @param {Number} [feeoffer] The non-standard fee amount to pay for the transaction
   * @param {Number} [sourceoffunds] The transparent or private address to source all funds for fees to preserve privacy of the identity
   * @param {Object} [options] callDaemon options, { redactLogs: true } keeps the call out of the live log
   */
  api.native.update_identity = (
    coin,
    jsonidentity,
    returntx = false,
    tokenupdate = false,
    feeoffer = undefined,
    sourceoffunds = undefined,
    options = undefined
  ) => {

    const params = [
      jsonidentity,
      returntx,
      tokenupdate,
      ...(feeoffer !== undefined ? [feeoffer] : []),
      ...(sourceoffunds !== undefined ? [sourceoffunds] : [])
    ];
  
    return new Promise((resolve, reject) => {
      api.native
        .callDaemon(
          coin,
          "updateidentity",
          params,
          options
        )
      .then(resultObj => {
        resolve(resultObj)
      })
      .catch(err => {
        reject(err);
      });
    });
  };

  return api;
};