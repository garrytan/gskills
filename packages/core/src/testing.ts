export { __setPickerTransportForTests, PickerHttpError, type PickerReply, type PickerRequest } from './resolver/router-http.js';
export { __setEmbedTransportForTests, type EmbedRequest } from './resolver/embed-http.js';
export { __setVectorFloorForTests } from './resolver/vectors.js';
export { sessionGcSettled } from './resolver/session.js';
export { __setBudgetLedgerStageHookForTests, type BudgetLedgerWriteStage } from './resolver/budget-ledger.js';
export {
  runCredentialProviderContractTests,
  type ContractTestResult,
  type CredentialProviderScenario,
  type CredentialProviderTestFactory,
} from './credentials-testing.js';
