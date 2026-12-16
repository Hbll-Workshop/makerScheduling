// Cloudflare Pages routes every /api/* request here; the logic lives in src/server/api.ts.
import { handleApi, type Env } from '../../src/server/api'

export const onRequest = (context: { request: Request; env: Env }) => handleApi(context.request, context.env)
