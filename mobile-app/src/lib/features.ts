// Feature switches baked in at build time (vite.config.ts → define), so the
// phone knows them offline too.

declare const __QR_TRANSFER_ENABLED__: boolean | undefined;

/**
 * Airplane-mode transfer by animated QR (Receive, Pass on, relayed checks).
 * Hidden unless QR_TRANSFER_ENABLED=true; the code stays in place.
 */
export const QR_TRANSFER = typeof __QR_TRANSFER_ENABLED__ !== 'undefined' && __QR_TRANSFER_ENABLED__ === true;
