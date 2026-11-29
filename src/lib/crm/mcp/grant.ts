export function activeGrantWhere(now: Date) {
  return {
    revokedAt: null,
    OR: [
      { authorizationExpiresAt: null },
      { authorizationExpiresAt: { gt: now } },
    ],
  };
}

export function retentionCutoff(now: Date) {
  return new Date(now.getTime() - 90 * 86400_000);
}
