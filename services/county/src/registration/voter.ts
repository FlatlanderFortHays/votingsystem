// GET /voter/registration (spec 9.2): a logged-in voter's own registration status.
import type { FastifyInstance } from 'fastify';
import { HttpError } from '@vs/server-core';
import type { VoterRegistrationView } from '@vs/shared';
import type { CountyRegistrationDeps } from './deps.js';
import { loadApplicationByPrincipal, toVoterView } from './store.js';

export function registerVoterRoutes(app: FastifyInstance, deps: CountyRegistrationDeps): void {
  const { ctx, auth } = deps;
  app.get('/voter/registration', async (request): Promise<VoterRegistrationView> => {
    const session = await auth.requireSession(request, ['voter']);
    const row = await loadApplicationByPrincipal(ctx.pool, session.principalId);
    if (row === null) throw new HttpError(404, 'not_found', 'no registration for this voter');
    return toVoterView(row);
  });
}
