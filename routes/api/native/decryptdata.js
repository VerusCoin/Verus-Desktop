module.exports = api => {
  /**
   * Decrypts data given the parameters of a data descriptor, and optionally
   * evk, ivk, txid and/or if to retrieve the data from its reference.
   *
   * @param {String} coin The chainTicker of the coin to make the call on
   * @param {Object} params The parameters to pass to decryptdata
   *
   * Internal only: with no key in params the daemon decrypts with the wallet's own keys, so an
   * HTTP route would let any caller read anything the wallet can.
   */
  api.native.decrypt_data = (coin, params) => {
    return new Promise((resolve, reject) => {
      api.native
        // The parameters carry viewing keys and the result is the decrypted data: never log them.
        .callDaemon(coin, 'decryptdata', [params], {redactLogs: true})
        .then(resultObj => {
          resolve(resultObj);
        })
        .catch(err => {
          reject(err);
        });
    });
  };

  return api;
};
