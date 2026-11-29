export function activeGrantWhere(now: Date) {
  return {
    revokedAt: null,
    // All current writers issue NULL. The dated branch is reserved for finite grants.
    OR: [
      { authorizationExpiresAt: null },
      { authorizationExpiresAt: { gt: now } },
    ],
  };
}

export function retentionCutoff(now: Date) {
  return new Date(now.getTime() - 90 * 86400_000);
}
