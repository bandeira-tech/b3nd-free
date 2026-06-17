import { WebSocketClient } from "@jsr/bandeira-tech__b3nd-move/ws/client";
import { HttpClient } from "@jsr/bandeira-tech__b3nd-move/http/client";
const HOST = "cf-demo-b3nd.rafaelbandeira3.workers.dev";
const ws = new WebSocketClient({ url: `wss://${HOST}/api/v1/ws`, reconnect: { enabled: false }});
const http = new HttpClient({ url: `https://${HOST}` });
const ac = new AbortController();
const got = [];
(async () => {
  for await (const b of ws.observe(["bytes://smoke/**"], ac.signal)) {
    got.push(b);
    if (got.length >= 1) ac.abort();
  }
})().catch(()=>{});
await new Promise(r => setTimeout(r, 600));
const uri = `bytes://smoke/${Date.now()}`;
await http.receive([[uri, new TextEncoder().encode("ws-ok")]]);
await new Promise(r => setTimeout(r, 800));
console.log("PUSHES:", JSON.stringify(got));
