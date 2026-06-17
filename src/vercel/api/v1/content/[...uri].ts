/**
 * Content edge function — only handles GET/POST under
 * `/api/v1/content/<urlenc-uri>`. Anything else is 404'd here.
 *
 * Mirrors the cloudflare content worker. Shares the same Neon
 * database as the sibling HTTP function via `DATABASE_URL`.
 */
export const config = { runtime: "edge" };

import {
  httpGetContentApi,
  httpPostContentApi,
  NotFound,
  payloadDecoder as decoderRaw,
  payloadResponseMap as resmapRaw,
  type PayloadDecoder,
  type PayloadResponseMap,
} from "../../../lib/b3nd-bundle.js";
import { getRig } from "../../../lib/rig";
import { handle } from "../../../lib/cors";

// JSR .d.ts emits these as `{}` — runtime is correct.
const resmap = resmapRaw as unknown as {
  raw: (contentType: string) => PayloadResponseMap;
};
const decoder = decoderRaw as unknown as {
  raw: () => PayloadDecoder;
};

export default async function handler(req: Request): Promise<Response> {
  return handle(req, async () => {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      return new Response("500: DATABASE_URL not set\n", { status: 500 });
    }
    const { rig } = await getRig(databaseUrl);

    if (req.method === "POST") {
      return httpPostContentApi(rig, { payloadDecoder: decoder.raw() })(req);
    }
    const rawEncode = resmap.raw("application/octet-stream");
    return httpGetContentApi(rig, {
      payloadResponseMap: (r, output) => {
        if (output[1] == null) throw new NotFound();
        return rawEncode(r, output);
      },
    })(req);
  }, "content");
}
