// Every /admin/api/* request: one login gate, then the matching action.
// All logic lives in src/lib/notes-api.mjs (tested by `npm test`).
import { handle } from '../../../src/lib/notes-api.mjs';

export const onRequest = ({ request, env, params }) =>
  handle(request, env, [].concat(params.route ?? []).join('/'));
