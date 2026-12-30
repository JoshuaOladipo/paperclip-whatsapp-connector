import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, stat, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { EncryptedSessionStore } from "../overlay/server/src/services/chat-channels/whatsapp/session-store.js";
import { directText, parseAllowFrom, WhatsAppSession } from "../overlay/server/src/services/chat-channels/whatsapp/session.js";

const company = "11111111-1111-4111-8111-111111111111";
const endpoint = "22222222-2222-4222-8222-222222222222";
const sender = "15551234567@s.whatsapp.net";
const allowed = parseAllowFrom("+15551234567");
const incoming = (overrides = {}) => ({ key: { id: "one", remoteJid: sender, fromMe: false }, message: { conversation: "hello" }, messageTimestamp: 1700000000, ...overrides });
async function eventually(check: () => boolean) {
  for (let i=0;i<100;i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  assert.ok(check(), "condition did not settle");
}

test("sender policy rejects empty, wildcard and malformed numbers", () => {
  for (const input of ["", "*", "15551234567@g.us", "123", "15551234567@lid"]) assert.throws(() => parseAllowFrom(input));
  assert.deepEqual([...parseAllowFrom("+15551234567, 447700900123")], [sender,"447700900123@s.whatsapp.net"]);
});
test("ingress only accepts allowed direct text and authenticated LID mapping", () => {
  assert.equal(directText(incoming(), allowed)?.text, "hello");
  for (const key of [
    { id: "one", remoteJid: sender, fromMe: true },
    { id: "one", remoteJid: "15550000000@s.whatsapp.net" },
    { id: "one", remoteJid: "123@g.us", remoteJidAlt: sender },
    { id: "one", remoteJid: "status@broadcast" },
    { id: "one", remoteJid: sender, participant: sender },
    { id: "one", remoteJid: "123@lid" },
  ]) assert.equal(directText(incoming({ key }), allowed), null);
  assert.equal(directText(incoming({ key: { id: "lid", remoteJid: "123@lid", remoteJidAlt: sender } }), allowed)?.jid, sender);
  assert.equal(directText(incoming({message:{imageMessage:{caption:"ignore media"}}}), allowed), null);
  assert.equal(directText(incoming({message:{ephemeralMessage:{message:{conversation:"ignore wrapper"}}}}), allowed), null);
});
test("session file is encrypted, scoped, atomic and preserves buffers", async () => {
  const root=await mkdtemp(join(tmpdir(), "wa-store-"));
  try {
    const key=randomBytes(32).toString("hex");
    const store=new EncryptedSessionStore(root,company,endpoint,key);
    assert.equal(await store.load(),null);
    await Promise.all([store.save({secret:"first"}), store.save({secret:"do not leak",bytes:Buffer.from([1,2,3])})]);
    const file=join(root,company,endpoint,"session.enc");
    const data=await readFile(file);
    assert.equal(data.includes(Buffer.from("do not leak")),false);
    assert.equal((await stat(file)).mode & 0o777,0o600);
    assert.deepEqual(await store.load(),{secret:"do not leak",bytes:Buffer.from([1,2,3])});
    await assert.rejects(new EncryptedSessionStore(root,company,endpoint,randomBytes(32).toString("hex")).load());
    const other="33333333-3333-4333-8333-333333333333";
    const otherFile=join(root,other,endpoint,"session.enc");
    await mkdir(dirname(otherFile),{recursive:true}); await writeFile(otherFile,data);
    await assert.rejects(new EncryptedSessionStore(root,other,endpoint,key).load());
    data[data.length-1]^=1; await writeFile(file,data);
    await assert.rejects(store.load());
  } finally { await rm(root,{recursive:true,force:true}); }
});
test("socket admits notify messages, gates sends and stops cleanly", async () => {
  const root=await mkdtemp(join(tmpdir(), "wa-session-"));
  const ev=new EventEmitter(); const received: unknown[]=[]; const sent: unknown[]=[];
  let owned=true, ended=0;
  const socket={ev,user:{id:"15559999999:1@s.whatsapp.net"},end:()=>{ended++},sendMessage:async (...args:unknown[])=>{sent.push(args);return{key:{id:"sent"}}}};
  const session=new WhatsAppSession({store:new EncryptedSessionStore(root,company,endpoint,randomBytes(32).toString("hex")),allowFrom:allowed,assertOwned:async()=>{if(!owned)throw Error("lost")},onMessage:async m=>{received.push(m)},socketFactory:()=>socket as any});
  try {
    await session.start();
    await assert.rejects(session.send(sender,"before open"));
    ev.emit("connection.update",{connection:"open"});
    await eventually(()=>session.status().state==="connected");
    ev.emit("messages.upsert",{type:"append",messages:[incoming()]});
    ev.emit("messages.upsert",{type:"notify",messages:[incoming()]});
    await eventually(()=>received.length===1);
    assert.equal(await session.send(sender,"reply"),"sent");
    await assert.rejects(session.send("15550000000@s.whatsapp.net","no"));
    assert.equal(sent.length,1);
    owned=false; await assert.rejects(session.send(sender,"fenced"));
    await session.stop(); assert.ok(ended>0); assert.equal(session.status().state,"disconnected");
    ev.emit("messages.upsert",{type:"notify",messages:[incoming()]});
    await new Promise(resolve=>setTimeout(resolve,10)); assert.equal(received.length,1);
  } finally { await session.stop(); await rm(root,{recursive:true,force:true}); }
});
test("QR is private transient state and logout requires explicit reconnect", async () => {
  const root=await mkdtemp(join(tmpdir(), "wa-qr-")); const ev=new EventEmitter();
  const store=new EncryptedSessionStore(root,company,endpoint,randomBytes(32).toString("hex"));
  const session=new WhatsAppSession({store,allowFrom:allowed,assertOwned:async()=>{},onMessage:async()=>{},socketFactory:()=>({ev,end:()=>{}} as any)});
  try {
    await session.start(); ev.emit("connection.update",{qr:"test-pairing-data"});
    await eventually(()=>session.status().state==="pairing");
    assert.match(session.status().qrDataUrl!,/^data:image\/png;base64,/);
    assert.equal(await store.load(),null);
    ev.emit("connection.update",{connection:"close",lastDisconnect:{error:{output:{statusCode:401}}}});
    await eventually(()=>session.status().state==="attention");
    assert.equal(session.status().qrDataUrl,undefined);
    assert.ok(await store.load());
  } finally {await session.stop();await rm(root,{recursive:true,force:true});}
});
