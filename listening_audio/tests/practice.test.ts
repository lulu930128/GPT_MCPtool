import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/server.js";
import { backend, send, wav } from "./fixtures.js";

test("practice clips use only bounded Trainer routes and keep transcripts in the player", async () => {
  const audioId = "a".repeat(64);
  const args = { language: "en", text: "Hello." };
  const meta = { ok:true, state:"ready", language:"en", audioId, durationMs:1, bytes:wav().length,
    segments:[{ voice:"female", text:"Hello." }], path:"hidden" };
  const calls: string[] = [];
  const fixture = await backend((req,res) => {
    calls.push(req.method + " " + req.url);
    if (req.url?.endsWith("/audio")) {res.writeHead(200,{"content-type":"audio/wav"});res.end(wav());}
    else send(res,meta);
  });
  const client = new Client({name:"practice",version:"1"});
  const server = createMcpServer(fixture.config);
  const [a,b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(a); await client.connect(b);
    const call = (name:string, input:Record<string,unknown>) => client.callTool({name,arguments:input});
    const generate = (input:Record<string,unknown>) => call("listening_generate_audio",input);
    const ready = await generate(args);
    assert.equal(ready.isError,undefined);
    assert.equal((ready.structuredContent as Record<string,unknown>).audioId,audioId);
    assert.doesNotMatch(JSON.stringify(ready),/Hello|hidden/);
    for (const bad of [{}, {...args, text:" "}, {...args,language:"fr"}, {...args,voice:"path"},
        {...args,segments:[{voice:"female",text:"hello"}]}, {...args,text:"x".repeat(2001)},
        {language:"ja",voice:"male",segments:[{voice:"female",text:"hi"}]},
        {language:"en",segments:[{text:"hello",voice:"male",url:"bad"}]}]) {
      assert.equal((await generate(bad)).isError,true);
    }
    assert.equal(calls.length,1);
    const uri = "listening-audio://practice/" + audioId + ".wav";
    const info = await call("listening_get_audio",{audioId});
    assert.equal((info.structuredContent as Record<string,unknown>).resourceUri,uri);
    const render = await call("listening_render_audio",{audioId});
    assert.deepEqual(render._meta?.segments,meta.segments);
    assert.doesNotMatch(JSON.stringify(render.structuredContent),/Hello|hidden/);
    const data = await client.readResource({uri});
    assert.deepEqual(Buffer.from((data.contents[0] as {blob:string}).blob,"base64"),wav());
    assert.deepEqual(calls,["POST /api/listening/v1/practice", ...["","","/audio"].map(s =>
      "GET /api/listening/v1/practice/" + audioId + s)]);
    assert.equal((await call("listening_get_audio",{audioId:"b".repeat(64)})).isError,true);
    assert.equal((await generate({language:"ja",text:"こんにちは"})).isError,true);
    await assert.rejects(client.readResource({uri:uri+"?x=1"}));
  } finally {await client.close();await server.close();await fixture.close();}
});
