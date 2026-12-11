// GET /api/video-file?k&e&s: a video file on a signed link that runs out after a few hours.
// Instagram fetches the video from here when it builds a Reel. No other file can be reached.
import { fileRequest } from '../../src/lib/video-api.mjs';

export const onRequest = ({ request, env }) => fileRequest(request, env);
