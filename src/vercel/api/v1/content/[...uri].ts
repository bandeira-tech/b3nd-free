/**
 * Content node function — only handles GET/POST under
 * `/api/v1/content/<urlenc-uri>`. Anything else is 404'd here.
 *
 * Mirrors the cloudflare content worker. Shares the same Neon
 * database as the sibling HTTP function via `DATABASE_URL`. Default
 * Node runtime is used (omitting the `config` export).
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  httpGetContentApi,
  type PayloadResponseMap,
} from "@jsr/bandeira-tech__b3nd-move/http-get-content/service";
import { payloadResponseMap as resmapRaw } from "@jsr/bandeira-tech__b3nd-move/http-get-content/payload-response-map";
import {
  httpPostContentApi,
  type PayloadDecoder,
} from "@jsr/bandeira-tech__b3nd-move/http-post-content/service";
import { payloadDecoder as decoderRaw } from "@jsr/bandeira-tech__b3nd-move/http-post-content/payload-decoder";
import { NotFound } from "@jsr/bandeira-tech__b3nd-move/router/errors";
import { getRig } from "../../../lib/rig.js";
import { handle } from "../../../lib/cors.js";

// JSR .d.ts emits these as `{}` — runtime is correct.
const resmap = resmapRaw as unknown as {
  raw: (contentType: string) => PayloadResponseMap;
};
const decoder = decoderRaw as unknown as {
  raw: () => PayloadDecoder;
};

export default async function handler(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  return handle(req, res, async (fetchReq) => {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      return new Response("500: DATABASE_URL not set\n", { status: 500 });
    }
    const { rig } = await getRig(databaseUrl);

    if (fetchReq.method === "POST") {
      return httpPostContentApi(rig, { payloadDecoder: decoder.raw() })(
        fetchReq,
      );
    }
    const rawEncode = resmap.raw("application/octet-stream");
    return httpGetContentApi(rig, {
      payloadResponseMap: (r, output) => {
        if (output[1] == null) throw new NotFound();
        return rawEncode(r, output);
      },
    })(fetchReq);
  }, "content");
}
