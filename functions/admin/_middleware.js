// Every /admin request: on kashishkapoor.com, forward to the Pages address, where the Google login
// (Cloudflare Access) runs. See ADMIN_ORIGIN in src/lib/notes-core.mjs.
import { adminRedirect } from '../../src/lib/notes-core.mjs';

export const onRequest = ({ request, next }) => {
  const to = adminRedirect(request.url);
  return to ? Response.redirect(to, 302) : next();
};
