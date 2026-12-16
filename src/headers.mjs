// AgentRouter requires Magpie's Codex CLI client preset for both model
// requests and model-key verification. Account endpoints use their own
// authentication headers and must not inherit this client identity.
export const CLIENT_HEADERS = {
  "User-Agent": "codex_cli_rs/0.167.0 (Mac OS 26.6.0; arm64) Apple_Terminal/455",
  originator: "codex_cli_rs",
  version: "0.167.0",
  Accept: "application/json",
};
