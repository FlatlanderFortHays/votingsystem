// GET /voter/registration (spec 9.2): a logged-in voter's own registration status (Phase 5a: the
// newest year's application; the shape is unchanged). GET /voter/registrations (Phase 5a): every
// application of this voter account, newest year first, with the county's current year.
import type { FastifyInstance } from 'fastify';
import { HttpError, withTransaction } from '@vs/server-core';
import { readCurrentYear } from '@vs/server-core/lifecycle';
import type { VoterRegistrationsView, VoterRegistrationView } from '@vs/shared';
import type { CountyRegistrationDeps } from './deps.js';
import {
  listApplicationsByPrincipal,
  loadApplicationByPrincipal,
  toVoterRegistrationsView,
  toVoterView,
} from './store.js';

export function registerVoterRoutes(app: FastifyInstance, deps: CountyRegistrationDeps): void {
  const { ctx, auth } = deps;
  app.get('/voter/registration', async (request): Promise<VoterRegistrationView> => {
    const session = await auth.requireSession(request, ['voter']);
    const row = await loadApplicationByPrincipal(ctx.pool, session.principalId);
    if (row === null) throw new HttpError(404, 'not_found', 'no registration for this voter');
    return toVoterView(row);
  });

  app.get('/voter/registrations', async (request): Promise<VoterRegistrationsView> => {
    const session = await auth.requireSession(request, ['voter']);
    return withTransaction(
      ctx.pool,
      async (client) => {
        const rows = await listApplicationsByPrincipal(client, session.principalId);
        return toVoterRegistrationsView(ctx.tier.id, await readCurrentYear(client, ctx), rows);
      },
      { isolation: 'repeatable read', readOnly: true },
    );
  });
}
