// The county's AuthHooks (DESIGN 6): when the auth layer cancels an enrollment code after
// PASSPHRASE_MAX_FAILURES wrong passphrase proofs, the application that owns the code's passphrase
// key gets an `enrollment_code_cancelled` event by the county itself (attributable, no secret), in
// the same transaction as the cancellation (inside the auth layer's savepoint: if this fails, the
// cancellation still commits and an error is logged). For a recovery code that is the fresh
// (rejected) recovery application, whose new passphrase the code needed.
import type { AuthHooks, EnrollmentCodeCancelled, PoolClient, TierContext } from '@vs/server-core';
import type { ApplicationStatus } from '@vs/shared';
import { insertApplicationEvent } from './store.js';

export function countyAuthHooks(ctx: TierContext): AuthHooks {
  return {
    async onEnrollmentCodeCancelled(
      client: PoolClient,
      event: EnrollmentCodeCancelled,
    ): Promise<void | (() => void)> {
      const { rows } = await client.query<{ id: string; status: ApplicationStatus }>(
        'SELECT id, status FROM applications WHERE passphrase_key_id = $1',
        [event.passphraseKeyId],
      );
      const application = rows[0];
      if (application === undefined) {
        // Should be impossible (a key is only ever filed with an application). The cancellation
        // stands either way; nothing is inserted.
        ctx.log('error', 'enrollment code cancelled, but no application holds its passphrase key');
        return;
      }
      await insertApplicationEvent(client, {
        applicationId: application.id,
        action: 'enrollment_code_cancelled',
        status: application.status,
        reason: 'passphrase_failures',
        actor: 'county',
        registrarId: null,
        at: event.at,
      });
      // Logged only once the event committed (the auth layer runs this after its commit).
      return () =>
        ctx.log('warn', 'enrollment code cancelled: 5 wrong passphrases', {
          applicationId: application.id,
        });
    },
  };
}
