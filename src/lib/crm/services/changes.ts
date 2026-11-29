export type ObserveChanges = (
  before: Record<string, unknown>,
  updates: Record<string, unknown>,
) => void;
