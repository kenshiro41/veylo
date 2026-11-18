type FailureCode =
  | "API_REQUEST_FAILED"
  | "SYNC_NOTIFICATION_FAILED"
  | "WS_BROADCAST_FAILED"
  | "WS_SYNC_FAILED"
  | "WS_CONNECTION_FAILED";
export function logFailure(code: FailureCode) {
  const { error } = console;
  error(code);
}
