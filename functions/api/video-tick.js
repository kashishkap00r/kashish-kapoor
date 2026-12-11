// POST /api/video-tick: the video posting job (one step per call).
// Called every few minutes by .github/workflows/video-tick.yml with the shared VIDEO_SECRET.
// All logic lives in src/lib/video-api.mjs (tested by `npm test`).
import { tickRequest } from '../../src/lib/video-api.mjs';

export const onRequest = ({ request, env }) => tickRequest(request, env);
