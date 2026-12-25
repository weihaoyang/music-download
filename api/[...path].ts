import type { IncomingMessage, ServerResponse } from 'node:http';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { createCloudHandler } = require('../src/cloud/handler');

const cloudHandler = createCloudHandler();

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.url && !req.url.startsWith('/api')) {
    req.url = '/api' + (req.url.startsWith('/') ? '' : '/') + req.url;
  }
  await cloudHandler(req, res);
}
