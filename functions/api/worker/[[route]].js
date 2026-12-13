// /api/worker/*: the laptop worker's routes (queue, ideas, script, raw, draft, heartbeat) and the
// calendar feed (calendar.ics). All logic lives in src/lib/worker-api.mjs (tested by `npm test`).
import { workerRequest, icsRequest } from '../../../src/lib/worker-api.mjs';

export const onRequest = ({ request, env, params }) => {
  const route = Array.isArray(params.route) ? params.route.join('/') : String(params.route || '');
  if (route === 'calendar.ics') return icsRequest(request, env);
  return workerRequest(request, env, route);
};
