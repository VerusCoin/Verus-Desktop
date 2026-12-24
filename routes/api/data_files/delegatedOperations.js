const { DELEGATED_OPERATIONS, DELEGATED_OPERATIONS_DESC } = require('../utils/constants/index')

module.exports = (api) => {
  api.loadDelegatedOperations = () =>
    api.loadJsonFile(DELEGATED_OPERATIONS, DELEGATED_OPERATIONS_DESC);
  api.saveDelegatedOperations = (operations) =>
    api.saveJsonFile(operations, DELEGATED_OPERATIONS, DELEGATED_OPERATIONS_DESC);

  return api;
};
